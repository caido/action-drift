import { err, ok, Result } from "neverthrow";
import {
  asMeasure,
  canonical,
  type Config,
  formatPath,
  isReachable,
  isTracked,
  isObject,
  type Json,
  type JsonObject,
  kindOf,
  lookup,
  regressesOnAdded,
  resolveRules,
  type Rules,
  toBase,
} from "../utils";

export type Status = "regression" | "improvement" | "unchanged";

export type ChangeKind = "number" | "value" | "type" | "missing" | "added";

export type Change = {
  reportId: string;
  path: string[];
  kind: ChangeKind;
  before?: Json;
  after?: Json;
  deltaPercent?: number;
  threshold?: number;
  status: Status;
};

export type Comparison = {
  changes: Change[];
  trackedCount: number;
  newReports: string[];
  missingReports: string[];
  /** Reports without a baseline, compared with an emptied copy of themselves (`missingBaseline: empty`). */
  emptyBaselineReports: string[];
};

type Context = {
  reportId: string;
  rules: Rules;
  result: Comparison;
};

const push = (context: Context, change: Omit<Change, "reportId">) => {
  context.result.changes.push({ reportId: context.reportId, ...change });
};

const deltaPercentOf = (before: number, after: number): number =>
  before === 0
    ? after === 0
      ? 0
      : after > 0
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY
    : ((after - before) / Math.abs(before)) * 100;

const compareNumbers = (
  context: Context,
  path: string[],
  before: Json,
  after: Json,
  beforeValue: number,
  afterValue: number,
) => {
  context.result.trackedCount += 1;

  const deltaPercent = deltaPercentOf(beforeValue, afterValue);
  if (deltaPercent === 0) return;

  const threshold = lookup(context.rules.thresholds, path) ?? 0;
  const status: Status =
    deltaPercent > threshold ? "regression" : deltaPercent < 0 ? "improvement" : "unchanged";

  push(context, {
    path,
    kind: "number",
    before,
    after,
    deltaPercent,
    threshold,
    status,
  });
};

const elementKey = (
  element: Json,
  key: string,
  path: string[],
  side: string,
): Result<string, string> => {
  const value = isObject(element) ? element[key] : undefined;

  if (typeof value !== "string" && typeof value !== "number") {
    return err(`Array element in ${side} at "${formatPath(path)}" has no "${key}" key`);
  }

  return ok(String(value));
};

const indexBy = (
  elements: Json[],
  key: string,
  path: string[],
  side: string,
): Result<Map<string, Json>, string> => {
  const indexed = new Map<string, Json>();

  for (const element of elements) {
    const id = elementKey(element, key, path, side);
    if (id.isErr()) return err(id.error);

    if (indexed.has(id.value)) {
      return err(
        `Duplicate "${key}" value "${id.value}" in ${side} array at "${formatPath(path)}"`,
      );
    }

    indexed.set(id.value, element);
  }

  return ok(indexed);
};

const compareEntries = (
  context: Context,
  path: string[],
  before: Map<string, Json>,
  after: Map<string, Json>,
): Result<void, string> => {
  const inverted = regressesOnAdded(context.rules, path);

  for (const [key, beforeValue] of before) {
    const childPath = [...path, key];
    const afterValue = after.get(key);

    if (!isReachable(context.rules, childPath)) continue;

    if (afterValue === undefined) {
      context.result.trackedCount += 1;
      push(context, {
        path: childPath,
        kind: "missing",
        before: beforeValue,
        status: inverted ? "improvement" : "regression",
      });
      continue;
    }

    const result = compareValue(context, childPath, beforeValue, afterValue);
    if (result.isErr()) return result;
  }

  for (const [key, afterValue] of after) {
    const childPath = [...path, key];

    if (before.has(key) || !isReachable(context.rules, childPath)) continue;

    if (inverted) context.result.trackedCount += 1;
    push(context, {
      path: childPath,
      kind: "added",
      after: afterValue,
      status: inverted ? "regression" : "improvement",
    });
  }

  return ok(undefined);
};

const compareSets = (context: Context, path: string[], before: Json[], after: Json[]) => {
  const beforeKeys = new Map(before.map((value) => [canonical(value), value]));
  const afterKeys = new Map(after.map((value) => [canonical(value), value]));
  const inverted = regressesOnAdded(context.rules, path);

  for (const [key, value] of beforeKeys) {
    context.result.trackedCount += 1;

    if (!afterKeys.has(key)) {
      push(context, {
        path,
        kind: "missing",
        before: value,
        status: inverted ? "improvement" : "regression",
      });
    }
  }

  for (const [key, value] of afterKeys) {
    if (!beforeKeys.has(key)) {
      if (inverted) context.result.trackedCount += 1;
      push(context, {
        path,
        kind: "added",
        after: value,
        status: inverted ? "regression" : "improvement",
      });
    }
  }
};

const compareArrays = (
  context: Context,
  path: string[],
  before: Json[],
  after: Json[],
): Result<void, string> => {
  const key = lookup(context.rules.arrayKeys, path);

  if (key === undefined) {
    compareSets(context, path, before, after);
    return ok(undefined);
  }

  const beforeIndex = indexBy(before, key, path, "baseline");
  if (beforeIndex.isErr()) return err(beforeIndex.error);

  const afterIndex = indexBy(after, key, path, "current report");
  if (afterIndex.isErr()) return err(afterIndex.error);

  return compareEntries(context, path, beforeIndex.value, afterIndex.value);
};

const compareValue = (
  context: Context,
  path: string[],
  before: Json,
  after: Json,
): Result<void, string> => {
  if (!isReachable(context.rules, path)) return ok(undefined);

  const beforeKind = kindOf(before);
  const afterKind = kindOf(after);

  if (beforeKind !== afterKind) {
    context.result.trackedCount += 1;
    push(context, { path, kind: "type", before, after, status: "regression" });
    return ok(undefined);
  }

  switch (beforeKind) {
    case "measure": {
      if (!isTracked(context.rules, path)) return ok(undefined);

      const beforeBase = toBase(asMeasure(before)!);
      const afterBase = toBase(asMeasure(after)!);

      if (beforeBase.family !== afterBase.family) {
        context.result.trackedCount += 1;
        push(context, {
          path,
          kind: "type",
          before,
          after,
          status: "regression",
        });
        return ok(undefined);
      }

      compareNumbers(context, path, before, after, beforeBase.value, afterBase.value);
      return ok(undefined);
    }

    case "array": {
      return compareArrays(context, path, before as Json[], after as Json[]);
    }

    case "object": {
      return compareEntries(
        context,
        path,
        new Map(Object.entries(before as JsonObject)),
        new Map(Object.entries(after as JsonObject)),
      );
    }

    default: {
      if (!isTracked(context.rules, path)) return ok(undefined);

      context.result.trackedCount += 1;

      if (before !== after) {
        push(context, {
          path,
          kind: "value",
          before,
          after,
          status: "regression",
        });
      }

      return ok(undefined);
    }
  }
};

/** Compares every report of the baseline, which is the source of truth, with the current reports. */
const compare = (
  config: Config,
  currentReports: Record<string, Json>,
  baselineReports: Record<string, Json>,
): Result<Comparison, string> => {
  const result: Comparison = {
    changes: [],
    trackedCount: 0,
    newReports: [],
    missingReports: [],
    emptyBaselineReports: [],
  };

  for (const [reportId, baseline] of Object.entries(baselineReports)) {
    const context: Context = {
      reportId,
      rules: resolveRules(config, reportId),
      result,
    };

    if (!Object.prototype.hasOwnProperty.call(currentReports, reportId)) {
      if (config.strict) {
        result.trackedCount += 1;
        push(context, {
          path: [],
          kind: "missing",
          before: baseline,
          status: "regression",
        });
      } else {
        result.missingReports.push(reportId);
      }
      continue;
    }

    const compared = compareValue(context, [], baseline, currentReports[reportId]);
    if (compared.isErr()) return err(`${reportId}: ${compared.error}`);
  }

  for (const [reportId, current] of Object.entries(currentReports)) {
    if (Object.prototype.hasOwnProperty.call(baselineReports, reportId)) continue;

    const context: Context = {
      reportId,
      rules: resolveRules(config, reportId),
      result,
    };

    switch (config.missingBaseline) {
      case "skip": {
        result.newReports.push(reportId);
        break;
      }
      case "fail": {
        result.trackedCount += 1;
        push(context, { path: [], kind: "added", after: current, status: "regression" });
        break;
      }
      case "empty": {
        result.emptyBaselineReports.push(reportId);
        const compared = compareValue(
          context,
          [],
          withoutAdded(current, [], context.rules),
          current,
        );
        if (compared.isErr()) return err(`${reportId}: ${compared.error}`);
        break;
      }
    }
  }

  return ok(result);
};

/**
 * A copy of the report with every object or array matched by `regressOnAdded` emptied, so that each
 * of their entries counts as added. Used as the baseline of a report that has none.
 */
export const withoutAdded = (value: Json, path: string[], rules: Rules): Json => {
  if (regressesOnAdded(rules, path)) {
    if (Array.isArray(value)) return [];
    if (isObject(value)) return {};
  }

  if (!isObject(value)) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, withoutAdded(child, [...path, key], rules)]),
  );
};

export const hasRegression = (comparison: Comparison): boolean =>
  comparison.changes.some((change) => change.status === "regression");

export const CompareUtils = {
  compare,
  hasRegression,
};
