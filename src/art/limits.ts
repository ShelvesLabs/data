import { DataError } from "../errors";

const DAY = 86_400_000;
const MIB = 1_048_576;

/** How much an art store holds and for how long. Sizes in bytes, times in milliseconds. */
export interface ArtLimits {
  /** Images held in memory, the least recently shown leaving first. */
  readonly held: number;
  /** Bytes held in memory. */
  readonly heldBytes: number;
  /** Images kept on disk, the oldest leaving first. */
  readonly kept: number;
  /** Bytes kept on disk. */
  readonly keptBytes: number;
  /** The largest image kept; a larger one is shown from its address. */
  readonly imageBytes: number;
  /** Age after which a kept image is still shown but downloaded again. */
  readonly freshFor: number;
  /** Age after which a kept image is removed. */
  readonly keptFor: number;
  /** How long after leaving memory an image keeps its address, so one still on screen stays. */
  readonly revokeAfter: number;
}

/** The limits a store takes when given none. */
export const ART_LIMITS: ArtLimits = {
  held: 320,
  heldBytes: 48 * MIB,
  kept: 1000,
  keptBytes: 128 * MIB,
  imageBytes: 4 * MIB,
  freshFor: 7 * DAY,
  keptFor: 30 * DAY,
  revokeAfter: 30_000,
};

export function artLimits(given: Partial<ArtLimits> = {}): ArtLimits {
  const limits = { ...ART_LIMITS, ...given };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new DataError("bad-value", { limit: name });
  }
  const largest = Math.min(limits.heldBytes, limits.keptBytes);
  if (limits.imageBytes > largest) throw new DataError("bad-value", { limit: "imageBytes" });
  return limits;
}
