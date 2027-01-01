import { DataError, done, fail, type Outcome, succeed } from "../errors";
import type { Clock } from "../ports";
import { systemClock } from "../system";
import { buildKeptResponse, findSurplus, listKept, readKept, sumBytes } from "./box";
import { createHeldImages, type Held } from "./held";
import { type ArtLimits, checkLimits } from "./limits";
import type { ArtBlob, ArtBox, ArtPorts } from "./ports";

export interface ArtMeasure {
  readonly held: number;
  readonly heldBytes: number;
  readonly kept: number;
  readonly keptBytes: number;
}

export interface ArtOptions<B extends ArtBlob = ArtBlob> {
  readonly origins: readonly string[];
  readonly ports: ArtPorts<B> | undefined;
  readonly name?: string;
  readonly limits?: Partial<ArtLimits>;
  readonly clock?: Pick<Clock, "now">;
}

export interface ArtStore {
  readonly name: string;
  peek(address: string): string | undefined;
  /** Never rejects: gives the address itself when the image cannot be kept. */
  ask(address: string): Promise<string>;
  keep(address: string): void;
  warm(count?: number): Promise<number>;
  expire(): Promise<Outcome<number>>;
  clear(): Promise<Outcome>;
  measure(): Promise<Outcome<ArtMeasure>>;
  end(): void;
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const ORIGIN = /^https?:\/\/[^/?#\s]+$/;
const MAX_ADDRESS_LENGTH = 2048;
const EMPTY_MEASURE: ArtMeasure = { held: 0, heldBytes: 0, kept: 0, keptBytes: 0 };
const unavailable = fail("unavailable");

function checkName(name = "data-art-1"): string {
  if (!NAME.test(name)) throw new DataError("invalid-key", { name });
  return name;
}

function createAcceptor(origins: readonly string[]): (address: string) => boolean {
  const bad = origins.find((origin) => !ORIGIN.test(origin));
  if (bad !== undefined) throw new DataError("bad-value", { origin: bad });
  const starts = origins.map((origin) => `${origin}/`);
  return (address) =>
    address.length <= MAX_ADDRESS_LENGTH && starts.some((start) => address.startsWith(start));
}

const createPassThrough = (name: string): ArtStore => ({
  name,
  peek: () => undefined,
  ask: (address) => Promise.resolve(address),
  keep: () => undefined,
  warm: () => Promise.resolve(0),
  expire: () => Promise.resolve(succeed(0)),
  clear: () => Promise.resolve(done),
  measure: () => Promise.resolve(succeed(EMPTY_MEASURE)),
  end: () => undefined,
});

export function openArt<B extends ArtBlob>(options: ArtOptions<B>): ArtStore {
  const name = checkName(options.name);
  const accepts = createAcceptor(options.origins);
  const limits = checkLimits(options.limits);
  if (!options.ports) return createPassThrough(name);
  return new ArtKeeper(name, accepts, limits, options.ports, options.clock ?? systemClock());
}

interface Tally {
  count: number;
  bytes: number;
}

class ArtKeeper<B extends ArtBlob> implements ArtStore {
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
    this.held = createHeldImages(ports, limits);
  }

  peek(address: string): string | undefined {
    return this.ended ? undefined : this.held.get(address);
  }

  ask(address: string): Promise<string> {
    if (this.ended || !this.accepts(address)) return Promise.resolve(address);
    const url = this.held.get(address);
    return url ? Promise.resolve(url) : this.loadOnce(address);
  }

  keep(address: string): void {
    void this.ask(address);
  }

  async warm(count = this.limits.held): Promise<number> {
    const box = await this.open();
    if (!box || this.ended) return 0;
    const keys = await box.keys().catch(() => []);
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
    if (!box) return succeed({ ...EMPTY_MEASURE, ...memory });
    try {
      const list = await listKept(box);
      return succeed({ ...memory, kept: list.length, keptBytes: sumBytes(list) });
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

  private loadOnce(address: string): Promise<string> {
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
    const kept = await this.readBox(address);
    if (kept) return this.show(address, kept);
    const blob = await this.download(address);
    if (!blob) return address;
    void this.storeBlob(address, blob, generation, false);
    return this.show(address, blob);
  }

  private show(address: string, blob: B): string {
    return this.ended ? address : this.held.hold(address, blob);
  }

  private async readBox(address: string): Promise<B | undefined> {
    const box = await this.open();
    const response = await box?.match(address).catch(() => undefined);
    if (!box || !response) return undefined;
    const age = this.clock.now() - readKept(address, response).at;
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

  // A clear since the download began leaves its image out.
  private async storeBlob(
    address: string,
    blob: B,
    generation: number,
    replaces: boolean,
  ): Promise<void> {
    const box = await this.open();
    if (!box || generation !== this.generation || this.ended) return;
    try {
      await box.put(address, buildKeptResponse(this.ports, blob, this.clock.now()));
      if (!replaces) this.countStored(blob.size);
    } catch {
      // A full disk leaves the image in memory only.
    }
  }

  private async refresh(address: string): Promise<void> {
    if (this.refreshing.has(address)) return;
    this.refreshing.add(address);
    const generation = this.generation;
    try {
      const blob = await this.download(address);
      if (blob) await this.storeBlob(address, blob, generation, true);
    } catch {
      // The kept copy stays until the next try.
    } finally {
      this.refreshing.delete(address);
    }
  }

  private countStored(bytes: number): void {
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
      response && this.clock.now() - readKept(address, response).at <= this.limits.keptFor;
    if (!fresh || this.ended) return false;
    this.held.hold(address, await response.blob());
    return true;
  }

  private async prune(): Promise<Outcome<number>> {
    const box = await this.open();
    if (!box) return succeed(0);
    try {
      const list = await listKept(box);
      const gone = findSurplus(list, this.limits, this.clock.now());
      await Promise.all(gone.map((kept) => box.delete(kept.address)));
      this.tally = { count: list.length - gone.length, bytes: sumBytes(list) - sumBytes(gone) };
      return succeed(gone.length);
    } catch {
      return unavailable;
    }
  }
}
