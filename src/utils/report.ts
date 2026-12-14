import { err, ok, Result } from "neverthrow";
import z from "zod";
import type { Json } from "./json";
import { ParserUtils, type CollectedReport } from "./parse";

const CollectedReportSchema = z.object({
  id: z.string().min(1),
  document: z.json(),
  harness: z.string().min(1).optional(),
});

const MergedReportSchema = z.object({
  type: z.literal("action_drift_guard_merged"),
  schema_version: z.literal(2),
  reports: z.record(z.string(), z.json()),
  harness: z.record(z.string(), z.string()).optional(),
});

export type MergedReport = {
  type: "action_drift_guard_merged";
  schema_version: 2;
  reports: Record<string, Json>;
  /** Per report id, the harness that produced it (see collect's `harness` input). */
  harness?: Record<string, string>;
};

const define = <T>(record: Record<string, T>, key: string, value: T) =>
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });

const reports = (collected: CollectedReport[]): Result<MergedReport, string> => {
  if (collected.length === 0) return err("No JSON reports were collected");

  const ordered = [...collected].sort((left, right) => left.id.localeCompare(right.id));
  const merged: Record<string, Json> = {};
  const harness: Record<string, string> = {};

  for (const report of ordered) {
    if (Object.prototype.hasOwnProperty.call(merged, report.id)) {
      return err(`Duplicate report id: ${report.id}`);
    }
    define(merged, report.id, report.document);
    if (report.harness !== undefined) define(harness, report.id, report.harness);
  }

  return ok({
    type: "action_drift_guard_merged",
    schema_version: 2,
    reports: merged,
    ...(Object.keys(harness).length > 0 ? { harness } : {}),
  });
};

const collected = (content: string): Result<CollectedReport, string> =>
  ParserUtils.json(content, "collected report").andThen((value) => {
    const result = CollectedReportSchema.safeParse(value);
    return result.success ? ok(result.data as CollectedReport) : err(result.error.message);
  });

const fromText = (content: string): Result<MergedReport, string> =>
  ParserUtils.json(content, "baseline").andThen((value): Result<MergedReport, string> => {
    const result = MergedReportSchema.safeParse(value);
    if (result.success) return ok(result.data as MergedReport);

    return err(result.error.message);
  });

export const MergeUtils = {
  reports,
  collected,
  fromText,
};
