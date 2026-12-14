import type { Config, RuleSet } from "./parse";

export type Rules = {
  thresholds: [string[], number][];
  arrayKeys: [string[], string][];
  include: string[][];
  ignore: string[][];
  regressOnAdded: string[][];
};

export const splitPath = (path: string): string[] => path.split(".").filter(Boolean);

export const formatPath = (segments: string[]): string => segments.join(".");

/** Matches a whole string against a pattern in which `*` matches any characters. */
export const matchGlob = (pattern: string, value: string): boolean => {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === value;

  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");

  return new RegExp(`^${source}$`, "s").test(value);
};

/**
 * Matches path segments against a pattern: `*` matches one segment, `**` any number of segments,
 * and `*` inside a segment matches any characters (`hotpath::*`).
 */
export const matchPath = (pattern: string[], segments: string[]): boolean => {
  if (pattern.length === 0) return segments.length === 0;

  const [head, ...rest] = pattern;

  if (head === "**") {
    for (let index = 0; index <= segments.length; index += 1) {
      if (matchPath(rest, segments.slice(index))) return true;
    }
    return false;
  }

  if (segments.length === 0) return false;
  if (!matchGlob(head, segments[0])) return false;

  return matchPath(rest, segments.slice(1));
};

/** Tells whether the path can still be extended into a path that matches the pattern. */
const matchPrefix = (pattern: string[], segments: string[]): boolean => {
  if (segments.length === 0) return true;
  if (pattern.length === 0) return false;

  const [head, ...rest] = pattern;

  if (head === "**") return true;
  if (!matchGlob(head, segments[0])) return false;

  return matchPrefix(rest, segments.slice(1));
};

export const normalizeGroup = (group: string): string => group.replace(/\/+$/, "");

/** `sum/memory` matches report ids `sum/memory` and `sum/memory/...`, but not `sum/memoryx`. */
export const isInGroup = (reportId: string, group: string): boolean => {
  const normalized = normalizeGroup(group);
  return reportId === normalized || reportId.startsWith(`${normalized}/`);
};

/** Collects the defaults, then every matching report prefix from the broadest to the most specific. */
export const resolveRules = (config: Config, reportId: string): Rules => {
  const ruleSets: RuleSet[] = [
    config.defaults,
    ...Object.entries(config.reports)
      .filter(([group]) => isInGroup(reportId, group))
      .sort(([left], [right]) => normalizeGroup(left).length - normalizeGroup(right).length)
      .map(([, ruleSet]) => ruleSet),
  ];

  return {
    thresholds: ruleSets.flatMap((ruleSet) =>
      Object.entries(ruleSet.thresholds).map(([path, value]): [string[], number] => [
        splitPath(path),
        value,
      ]),
    ),
    arrayKeys: ruleSets.flatMap((ruleSet) =>
      Object.entries(ruleSet.arrayKeys).map(([path, key]): [string[], string] => [
        splitPath(path),
        key,
      ]),
    ),
    include: ruleSets.flatMap((ruleSet) => ruleSet.include.map(splitPath)),
    ignore: ruleSets.flatMap((ruleSet) => ruleSet.ignore.map(splitPath)),
    regressOnAdded: ruleSets.flatMap((ruleSet) => ruleSet.regressOnAdded.map(splitPath)),
  };
};

/** Returns the value of the last pattern that matches the path. */
export const lookup = <T>(entries: [string[], T][], segments: string[]) => {
  let found: T | undefined;

  for (const [pattern, value] of entries) {
    if (matchPath(pattern, segments)) found = value;
  }

  return found;
};

const isIgnored = (rules: Rules, segments: string[]) =>
  rules.ignore.some((pattern) => matchPath(pattern, segments));

/** A value is tracked when it is not ignored and, if `include` is set, matches one of its patterns. */
export const isTracked = (rules: Rules, segments: string[]) =>
  !isIgnored(rules, segments) &&
  (rules.include.length === 0 || rules.include.some((pattern) => matchPath(pattern, segments)));

/** A path is reachable when it is not ignored and may still lead to a path matched by `include`. */
export const isReachable = (rules: Rules, segments: string[]) =>
  !isIgnored(rules, segments) &&
  (rules.include.length === 0 || rules.include.some((pattern) => matchPrefix(pattern, segments)));

/** Whether an entry added to the object or array at this path is a regression, and a removed one an improvement. */
export const regressesOnAdded = (rules: Rules, segments: string[]) =>
  rules.regressOnAdded.some((pattern) => matchPath(pattern, segments));

/** Whether baselines of this branch are published and used, per `referenceBranch`. */
export const isReferenceBranch = (patterns: string[], branch: string) =>
  patterns.some((pattern) => matchGlob(pattern, branch));
