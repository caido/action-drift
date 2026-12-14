export type Measure = { value: number; unit: string };

type BaseMeasure = { family: string; value: number };

const TIME_FACTORS: Record<string, number> = {
  ns: 1e-6,
  µs: 1e-3,
  μs: 1e-3,
  us: 1e-3,
  ms: 1,
  s: 1000,
};

const BYTE_FACTORS: Record<string, number> = {
  b: 1,
  kb: 1_000,
  kib: 1_024,
  mb: 1_000_000,
  mib: 1_048_576,
  gb: 1_000_000_000,
  gib: 1_073_741_824,
};

const NUMBER_PATTERN = String.raw`[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?`;
const UNIT_PATTERN = String.raw`[A-Za-zµμ%][A-Za-zµμ%/]*`;

const MEASURE_PATTERN = new RegExp(`^(${NUMBER_PATTERN})\\s*(${UNIT_PATTERN})?$`);

/**
 * Parses strings such as "1.2 ms", "1444 b", "3 KiB" or a plain number such as "118536380.80"
 * (whose unit is empty); returns undefined for anything else.
 */
export const parseMeasure = (input: string): Measure | undefined => {
  const match = input.trim().match(MEASURE_PATTERN);
  if (!match) return undefined;

  return { value: Number(match[1]), unit: match[2] ?? "" };
};

/** Reads a JSON number or a numeric string as a measure; returns undefined for anything else. */
export const asMeasure = (value: unknown): Measure | undefined => {
  if (typeof value === "number") return { value, unit: "" };
  if (typeof value === "string") return parseMeasure(value);
  return undefined;
};

/** Converts a measure to the base unit of its family (ms for time, B for bytes). Unknown units stay as-is. */
export const toBase = (measure: Measure): BaseMeasure => {
  if (measure.unit === "") return { family: "number", value: measure.value };

  const timeFactor = TIME_FACTORS[measure.unit];
  if (timeFactor !== undefined) return { family: "time", value: measure.value * timeFactor };

  const byteFactor = BYTE_FACTORS[measure.unit.toLowerCase()];
  if (byteFactor !== undefined) return { family: "bytes", value: measure.value * byteFactor };

  return { family: `unit:${measure.unit}`, value: measure.value };
};
