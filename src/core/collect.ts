import * as core from "@actions/core";
import { err, ok, Result } from "neverthrow";
import { type Side, type UseR2Client } from "../r2";
import { type Config, isReferenceBranch, MergeUtils, ParserUtils } from "../utils";
import {
  generateBaseline,
  type GenerateOptions,
  readReportFile,
  type ReportFile,
} from "./generate";
import { type Target } from "./target";

export type BaselineOptions = Omit<GenerateOptions, "sha"> & {
  /** Identifies the command and harness, see `harnessId`. */
  harnessId: string;
};

const uploadReports = async (
  client: UseR2Client,
  config: Config,
  side: Side,
  files: ReportFile[],
  harness: string | undefined,
): Promise<Result<string[], string>> => {
  const ids: string[] = [];

  for (const file of files) {
    const result = ParserUtils.jsonReport(file.contents, file.path, config.reportId);

    if (result.isErr()) return err(result.error);

    const report = { ...result.value, ...(harness ? { harness } : {}) };
    const key = await client.uploadTemporaryReport(side, report.id, JSON.stringify(report));
    if (key.isErr()) return err(key.error);

    core.info(
      `Collected ${side === "base" ? "baseline " : ""}JSON report ${report.id} at ${key.value}`,
    );
    ids.push(report.id);
  }

  return ok(ids);
};

/**
 * Whether the baseline published for the target commit has every report of this job, produced by
 * the same harness. Then the job does not need to generate one.
 */
const hasPublishedBaseline = async (
  client: UseR2Client,
  config: Config,
  target: Target,
  ids: string[],
  harnessId: string,
): Promise<boolean> => {
  if (!isReferenceBranch(config.referenceBranch, target.branch)) return false;

  const content = await client.readBaseline(target.branch, target.sha);
  if (content.isErr()) {
    core.warning(`Could not read the baseline of ${target.sha}: ${content.error}`);
    return false;
  }
  if (content.value === undefined) {
    core.info(`No baseline was published for ${target.branch} at ${target.sha}`);
    return false;
  }

  const merged = MergeUtils.fromText(content.value);
  if (merged.isErr()) return false;

  const stale = ids.filter(
    (id) =>
      !Object.prototype.hasOwnProperty.call(merged.value.reports, id) ||
      merged.value.harness?.[id] !== harnessId,
  );

  if (stale.length > 0) {
    core.info(
      `The baseline of ${target.sha} lacks or used another harness for: ${stale.join(", ")}`,
    );
    return false;
  }

  return true;
};

export const collectReports = async (
  client: UseR2Client,
  config: Config,
  reportPaths: string[],
  target?: Target,
  baseline?: BaselineOptions,
): Promise<Result<string, string>> => {
  if (reportPaths.length === 0) {
    return err("At least one report path is required");
  }

  const files = await Promise.all(reportPaths.map(readReportFile));
  const ids = await uploadReports(client, config, "head", files, baseline?.harnessId);
  if (ids.isErr()) return err(ids.error);

  const collected = `Collected ${ids.value.length} JSON report(s)`;

  if (!target) return ok(collected);

  // Finalize may run without a checkout: it compares with the commit recorded here.
  await client.uploadTarget(JSON.stringify(target));

  if (!baseline) return ok(collected);

  if (await hasPublishedBaseline(client, config, target, ids.value, baseline.harnessId)) {
    return ok(`${collected}; the baseline of ${target.sha} is published`);
  }

  core.startGroup(`Generate the baseline on ${target.branch} at ${target.sha}`);
  const generated = await generateBaseline({ ...baseline, sha: target.sha });
  core.endGroup();

  // Like a missing baseline: the head reports stand, finalize applies `missingBaseline`.
  if (generated.isErr()) {
    core.warning(`Could not generate the baseline of ${target.sha}: ${generated.error}`);
    return ok(collected);
  }

  const baseIds = await uploadReports(client, config, "base", generated.value, baseline.harnessId);
  if (baseIds.isErr()) return err(baseIds.error);

  return ok(`${collected}; generated ${baseIds.value.length} baseline report(s) on ${target.sha}`);
};
