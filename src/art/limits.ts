import { DataError } from "../errors";

const DAY = 86_400_000;
const MIB = 1_048_576;

/** `held` is in memory and `kept` is on disk. Sizes in bytes, times in milliseconds. */
export interface ArtLimits {
  readonly held: number;
  readonly heldBytes: number;
  readonly kept: number;
  readonly keptBytes: number;
  readonly imageBytes: number;
  readonly freshFor: number;
  readonly keptFor: number;
  readonly revokeAfter: number;
}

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

export function checkLimits(given: Partial<ArtLimits> = {}): ArtLimits {
  const limits = { ...ART_LIMITS, ...given };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new DataError("bad-value", { limit: name });
  }
  const largest = Math.min(limits.heldBytes, limits.keptBytes);
  if (limits.imageBytes > largest) throw new DataError("bad-value", { limit: "imageBytes" });
  return limits;
}
