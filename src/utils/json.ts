import { asMeasure } from "./measure";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Numbers and numeric strings (with or without a unit) share the "measure" kind. */
type Kind = "null" | "boolean" | "measure" | "string" | "array" | "object";

export type JsonObject = { [key: string]: Json };

export const isObject = (value: Json): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const kindOf = (value: Json): Kind => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (asMeasure(value) !== undefined) return "measure";
  if (typeof value === "object") return "object";
  if (typeof value === "boolean") return "boolean";
  return "string";
};

/** Serializes a JSON value with sorted object keys, so equal values give equal strings. */
export const canonical = (value: Json): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;

  if (isObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
};
