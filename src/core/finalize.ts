import { Context } from "@actions/github/lib/context";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { UseR2Client } from "../r2";
import {
  type Config,
  isInGroup,
  isReferenceBranch,
  Json,
  type MergedReport,
  MergeUtils,
  toErrorMessage,
} from "../utils";
import { updatePullRequestComment } from "./comment";
import { CompareUtils } from "./compare";
import { type Target } from "./target";

const short = (sha: string) => sha.slice(0, 7);

const mergeTemporary = async (
  client: UseR2Client,
  keys: string[],
): Promise<Result<MergedReport, string>> => {
  const reportResults = await Promise.all(
    keys.map((key) =>
      ResultAsync.fromPromise(client.readObject(key), toErrorMessage)
        .andThen((result) => result)
        .andThen((content) => MergeUtils.collected(content)),
    ),
  );

  const firstError = reportResults.find((result) => result.isErr());
  if (firstError?.isErr()) return err(firstError.error);

  return MergeUtils.reports(
    reportResults.flatMap((result) => (result.isOk() ? [result.value] : [])),
  );
};

type Baseline = { reports: Record<string, Json>; notes: string[] };

/**
 * The baseline of each report: one generated in this run, else the one published for the target
 * commit, else the latest one published for the target branch.
 */
const resolveBaseline = async (
  client: UseR2Client,
  config: Config,
  target: Target,
  baseKeys: string[],
): Promise<Result<Baseline, string>> => {
  const notes: string[] = [];
  let published: Record<string, Json> = {};

  if (!isReferenceBranch(config.referenceBranch, target.branch)) {
    notes.push(`\`${target.branch}\` is not a reference branch, no baseline is published for it.`);
  } else {
    const exact = await client.readBaseline(target.branch, target.sha);
    if (exact.isErr()) return err(exact.error);

    let content = exact.value;
    if (content !== undefined) {
      notes.push(`Compared with the baseline of \`${target.branch}\` at ${short(target.sha)}.`);
    } else {
      const latest = await client.latestBaseline(target.branch);
      if (latest !== undefined) {
        const read = await client.readObject(latest.key);
        if (read.isErr()) return err(read.error);
        content = read.value;
        notes.push(
          `No baseline was published for \`${target.branch}\` at ${short(target.sha)}: compared with the latest one, from ${latest.modified.toISOString()}.`,
        );
      }
    }

    if (content !== undefined) {
      const merged = MergeUtils.fromText(content);
      if (merged.isErr()) return err(merged.error);
      published = merged.value.reports;
    }
  }

  if (baseKeys.length === 0) return ok({ reports: published, notes });

  const generated = await mergeTemporary(client, baseKeys);
  if (generated.isErr()) return err(generated.error);

  const ids = Object.keys(generated.value.reports);
  notes.push(
    `Generated in this run on ${short(target.sha)} with this change's harness: ${ids.map((id) => `\`${id}\``).join(", ")}.`,
  );

  return ok({ reports: { ...published, ...generated.value.reports }, notes });
};

export const finalizeRun = async (
  client: UseR2Client,
  context: Context,
  token: string,
  config: Config,
  target?: Target,
): Promise<Result<string, string>> => {
  const headKeys = await client.listTemporaryObject("head");
  const baseKeys = await client.listTemporaryObject("base");
  // Every object of the run, the recorded target included, is deleted once finalized.
  const temporaryKeys = await client.listTemporaryObject();

  if (headKeys.length === 0)
    return err(`No reports were collected for this run (${client.temporaryPrefix})`);

  const merged = await mergeTemporary(client, headKeys);
  if (merged.isErr()) return err(merged.error);

  const currentReports = merged.value.reports;
  const currentReportIds = Object.keys(currentReports);

  const missingReportGroups = Object.keys(config.reports).filter(
    (group) => !currentReportIds.some((id) => isInGroup(id, group)),
  );

  if (config.strict && missingReportGroups.length > 0) {
    return err(`Missing configured report(s): ${missingReportGroups.join(", ")}`);
  }

  const eventName = context.eventName;

  if (eventName === "push") return onPush(client, context, config, temporaryKeys, merged.value);

  if (eventName !== "pull_request" || target === undefined) {
    return onOtherEvent(client, eventName, temporaryKeys);
  }

  const baseline = await resolveBaseline(client, config, target, baseKeys);
  if (baseline.isErr()) return err(baseline.error);

  if (Object.keys(baseline.value.reports).length === 0 && config.missingBaseline === "skip")
    return skip(
      `No baseline exists for ${target.branch}`,
      client,
      token,
      config,
      currentReports,
      temporaryKeys,
      baseline.value.notes,
    );

  const comparison = CompareUtils.compare(config, currentReports, baseline.value.reports);

  if (comparison.isErr()) return err(comparison.error);

  const hasRegressionDetected = CompareUtils.hasRegression(comparison.value);

  const comment = await updatePullRequestComment(token, config, currentReports, {
    comparison: comparison.value,
    includeMetrics: config.commentMetrics,
    baselineNotes: baseline.value.notes,
  });
  if (comment.isErr()) return err(comment.error);

  await client.deleteTemporaryObjects(temporaryKeys);

  if (hasRegressionDetected) {
    return err("One or more fields regressed compared to the baseline");
  }

  return ok("Every field matches or improves on the baseline");
};

const skip = async (
  reason: string,
  client: UseR2Client,
  token: string,
  config: Config,
  currentReports: Record<string, Json>,
  temporaryKeys: string[],
  baselineNotes: string[],
) => {
  if (config.commentMetrics) {
    const comment = await updatePullRequestComment(token, config, currentReports, {
      includeMetrics: true,
      summary: `${reason}; comparison skipped.`,
      baselineNotes,
    });
    if (comment.isErr()) return err(comment.error);
  }

  await client.deleteTemporaryObjects(temporaryKeys);
  return ok(`${reason}; comparison skipped`);
};

const onPush = async (
  client: UseR2Client,
  context: Context,
  config: Config,
  temporaryKeys: string[],
  merged: MergedReport,
) => {
  const branch = context.ref.replace(/^refs\/heads\//, "");
  await client.deleteTemporaryObjects(temporaryKeys);

  if (!isReferenceBranch(config.referenceBranch, branch)) {
    return ok(`Not publishing baseline: ${branch} is not a reference branch`);
  }

  const key = await client.uploadBaseline(branch, context.sha, JSON.stringify(merged));
  await client.pruneBaselines(branch, config.retention);
  return ok(`Published baseline ${key}`);
};

const onOtherEvent = async (client: UseR2Client, eventName: string, temporaryKeys: string[]) => {
  await client.deleteTemporaryObjects(temporaryKeys);
  return ok(`Ignoring event ${eventName}`);
};
