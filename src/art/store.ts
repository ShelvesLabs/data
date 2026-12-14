import { DataError, done, fail, type Outcome, succeed } from "../errors";
import type { Clock } from "../ports";
import { systemClock } from "../system";
import { keptList, keptOf, keptResponse, surplus, total } from "./box";
import { type Held, heldImages } from "./held";
import { type ArtLimits, artLimits } from "./limits";
import type { ArtBlob, ArtBox, ArtPorts } from "./ports";

/** What an art store holds now. */
export interface ArtMeasure {
  /** Images held in memory. */
  readonly held: number;
  /** Bytes held in memory. */
  readonly heldBytes: number;
  /** Images kept on disk. */
  readonly kept: number;
  /** Bytes kept on disk. */
  readonly keptBytes: number;
}

/** Where an art store keeps images, which ones and within what. */
export interface ArtOptions<B extends ArtBlob = ArtBlob> {
  /** The origins whose images are kept, such as `https://images.example.com`; others pass through. */
  readonly origins: readonly string[];
  /** The platform's objects; without them, nothing is kept and every address passes through. */
  readonly ports: ArtPorts<B> | undefined;
  /** The box on disk, 1 to 64 letters, digits, `.`, `-` and `_`; stores of one name share it. */
  readonly name?: string;
  /** Any limit to change from {@link ART_LIMITS}. */
  readonly limits?: Partial<ArtLimits>;
  /** Wall time, for the age of kept images; the system's when left out. */
  readonly clock?: Pick<Clock, "now">;
}

/** Remote images kept in memory and on disk, each shown through an address of its own. */
export interface ArtStore {
  /** The box's name. */
  readonly name: string;
  /**
   * The address that shows an image held in memory, at once; none when it is not held. A held
   * image counts as shown and moves to the most recent end of memory.
   */
  peek(address: string): string | undefined;
  /**
   * The address to show for an image: one in memory when the image is held or kept, or once it is
   * downloaded and kept; the address itself when its origin is not kept or the image cannot be.
   * Never rejects.
   */
  ask(address: string): Promise<string>;
  /** Keeps an image in the background, as {@link ArtStore.ask} would. */
  keep(address: string): void;
  /** Holds the newest kept images in memory, up to `count` and the memory limits; answers how many. */
  warm(count?: number): Promise<number>;
  /** Removes kept images that are too old or past the limits; answers how many went. */
  expire(): Promise<Outcome<number>>;
  /** Lets go of every image, in memory and on disk. */
  clear(): Promise<Outcome>;
  /** Counts what is held and kept. */
  measure(): Promise<Outcome<ArtMeasure>>;
  /**
   * Lets go of the memory and stops: every later call gives addresses back and touches nothing on
   * disk.
   */
  end(): void;
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const ORIGIN = /^https?:\/\/[^/?#\s]+$/;
const LONGEST = 2048;
const NONE: ArtMeasure = { held: 0, heldBytes: 0, kept: 0, keptBytes: 0 };
const unavailable = fail("unavailable");

function boxName(name = "data-art-1"): string {
  if (!NAME.test(name)) throw new DataError("invalid-key", { name });
  return name;
}

function acceptor(origins: readonly string[]): (address: string) => boolean {
  const bad = origins.find((origin) => !ORIGIN.test(origin));
  if (bad !== undefined) throw new DataError("bad-value", { origin: bad });
  const starts = origins.map((origin) => `${origin}/`);
  return (address) =>
    address.length <= LONGEST && starts.some((start) => address.startsWith(start));
}

const passing = (name: string): ArtStore => ({
  name,
  peek: () => undefined,
  ask: (address) => Promise.resolve(address),
  keep: () => undefined,
  warm: () => Promise.resolve(0),
  expire: () => Promise.resolve(succeed(0)),
  clear: () => Promise.resolve(done),
  measure: () => Promise.resolve(succeed(NONE)),
  end: () => undefined,
});

/**
 * Opens a store for remote images: each one asked for is downloaded once, without credentials,
 * held in memory behind an address of its own and kept on disk for the next start. Kept images
 * are downloaded again after a week and removed after a month, and every count and size has a
 * limit ({@link ART_LIMITS}). Only addresses under the given origins are kept.
 *
 * @throws {DataError} `invalid-key` for a bad name, `bad-value` for a bad origin or limit.
 *
 * @example
 * ```ts
 * import { openArt, systemArtPorts } from "@shelveslabs/data/art";
 *
 * const art = openArt({ origins: ["https://images.example.com"], ports: systemArtPorts() });
 * const address = "https://images.example.com/covers/12.jpg";
 * image.src = art.peek(address) ?? address;
 * image.src = await art.ask(address);
 * ```
 */
export function openArt<B extends ArtBlob>(options: ArtOptions<B>): ArtStore {
  const name = boxName(options.name);
  const accepts = acceptor(options.origins);
  const limits = artLimits(options.limits);
  if (!options.ports) return passing(name);
  return new Keeper(name, accepts, limits, options.ports, options.clock ?? systemClock());
}

interface Tally {
  count: number;
  bytes: number;
}

class Keeper<B extends ArtBlob> implements ArtStore {
  private readonly held: Held<B>;
  private readonly asking = new Map<string, Promise<string>>();
  private readonly refreshing = new Set<string>();
  private box: Promise<ArtBox<B> | undefined> | undefined;
  private tally: Tally | undefined;
  private expiring: Promise<Outcome<number>> | undefined;
  private generation = 0;
  private ended = false;

  constructor(
    readonly name: string,
    private readonly accepts: (address: string) => boolean,
    private readonly limits: ArtLimits,
    private readonly ports: ArtPorts<B>,
    private readonly clock: Pick<Clock, "now">,
  ) {
    this.held = heldImages(ports, limits);
  }

  peek(address: string): string | undefined {
    return this.ended ? undefined : this.held.get(address);
  }

  ask(address: string): Promise<string> {
    if (this.ended || !this.accepts(address)) return Promise.resolve(address);
    const url = this.held.get(address);
    return url ? Promise.resolve(url) : this.once(address);
  }

  keep(address: string): void {
    void this.ask(address);
  }

  async warm(count = this.limits.held): Promise<number> {
    const box = await this.open();
    if (!box || this.ended) return 0;
    const keys = await box.keys().catch(() => []);
    // Oldest of the chosen first, so the newest are the last to leave memory.
    const from = keys.length - Math.max(0, Math.min(count, this.limits.held));
    let warmed = 0;
    for (const { url } of keys.slice(from)) {
      if (await this.warmOne(box, url).catch(() => false)) warmed += 1;
    }
    return warmed;
  }

  expire(): Promise<Outcome<number>> {
    if (this.ended) return Promise.resolve(succeed(0));
    this.expiring ??= this.prune().finally(() => {
      this.expiring = undefined;
    });
    return this.expiring;
  }

  async clear(): Promise<Outcome> {
    if (this.ended) return done;
    this.generation += 1;
    this.held.release(false);
    this.box = undefined;
    this.tally = { count: 0, bytes: 0 };
    try {
      await this.ports.boxes?.delete(this.name);
      return done;
    } catch {
      return unavailable;
    }
  }

  async measure(): Promise<Outcome<ArtMeasure>> {
    const memory = { held: this.held.count, heldBytes: this.held.bytes };
    const box = this.ended ? undefined : await this.open();
    if (!box) return succeed({ ...NONE, ...memory });
    try {
      const list = await keptList(box);
      return succeed({ ...memory, kept: list.length, keptBytes: total(list) });
    } catch {
      return unavailable;
    }
  }

  end(): void {
    this.ended = true;
    this.held.release(true);
  }

  private open(): Promise<ArtBox<B> | undefined> {
    const { boxes } = this.ports;
    this.box ??= boxes ? boxes.open(this.name).catch(() => undefined) : Promise.resolve(undefined);
    return this.box;
  }

  private once(address: string): Promise<string> {
    let asked = this.asking.get(address);
    if (!asked) {
      asked = this.load(address)
        .catch(() => address)
        .finally(() => this.asking.delete(address));
      this.asking.set(address, asked);
    }
    return asked;
  }

  private async load(address: string): Promise<string> {
    const generation = this.generation;
    const kept = await this.fromBox(address);
    if (kept) return this.show(address, kept);
    const blob = await this.download(address);
    if (!blob) return address;
    void this.store(address, blob, generation, false);
    return this.show(address, blob);
  }

  private show(address: string, blob: B): string {
    return this.ended ? address : this.held.hold(address, blob);
  }

  private async fromBox(address: string): Promise<B | undefined> {
    const box = await this.open();
    const response = await box?.match(address).catch(() => undefined);
    if (!box || !response) return undefined;
    const age = this.clock.now() - keptOf(address, response).at;
    if (age > this.limits.keptFor) {
      await box.delete(address).catch(() => false);
      return undefined;
    }
    if (age > this.limits.freshFor) void this.refresh(address);
    return response.blob();
  }

  private async download(address: string): Promise<B | undefined> {
    const response = await this.ports.fetch(address, { credentials: "omit" });
    if (!response.ok) return undefined;
    const blob = await response.blob();
    return blob.size > 0 && blob.size <= this.limits.imageBytes ? blob : undefined;
  }

  // A clear since the download began leaves its image out of the box. A copy that replaces one
  // already there leaves the count as it was.
  private async store(
    address: string,
    blob: B,
    generation: number,
    replaces: boolean,
  ): Promise<void> {
    const box = await this.open();
    if (!box || generation !== this.generation || this.ended) return;
    try {
      await box.put(address, keptResponse(this.ports, blob, this.clock.now()));
      if (!replaces) this.counted(blob.size);
    } catch {
      // A full disk or a box that went away leaves the image in memory only.
    }
  }

  private async refresh(address: string): Promise<void> {
    if (this.refreshing.has(address)) return;
    this.refreshing.add(address);
    const generation = this.generation;
    try {
      const blob = await this.download(address);
      if (blob) await this.store(address, blob, generation, true);
    } catch {
      // The kept copy stays until the next try.
    } finally {
      this.refreshing.delete(address);
    }
  }

  private counted(bytes: number): void {
    const tally = this.tally;
    if (tally) {
      tally.count += 1;
      tally.bytes += bytes;
    }
    const over = !tally || tally.count > this.limits.kept || tally.bytes > this.limits.keptBytes;
    if (over) void this.expire();
  }

  private async warmOne(box: ArtBox<B>, address: string): Promise<boolean> {
    if (this.held.has(address)) return false;
    const response = await box.match(address).catch(() => undefined);
    const fresh =
      response && this.clock.now() - keptOf(address, response).at <= this.limits.keptFor;
    if (!fresh || this.ended) return false;
    this.held.hold(address, await response.blob());
    return true;
  }

  private async prune(): Promise<Outcome<number>> {
    const box = await this.open();
    if (!box) return succeed(0);
    try {
      const list = await keptList(box);
      const gone = surplus(list, this.limits, this.clock.now());
      await Promise.all(gone.map((kept) => box.delete(kept.address)));
      this.tally = { count: list.length - gone.length, bytes: total(list) - total(gone) };
      return succeed(gone.length);
    } catch {
      return unavailable;
    }
  }
}
