import { Context } from "@actions/github/lib/context";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { UseR2Client } from "../r2";
import {
  type Config,
  isInGroup,
  Json,
  type MergedReport,
  MergeUtils,
  toErrorMessage,
} from "../utils";
import { updatePullRequestComment } from "./comment";
import { CompareUtils } from "./compare";

export const finalizeRun = async (
  client: UseR2Client,
  context: Context,
  token: string,
  config: Config,
): Promise<Result<string, string>> => {
  const temporaryKeys = await client.listTemporaryObject();
  if (temporaryKeys.length === 0)
    return err(`No reports were collected for this run (${client.temporaryPrefix})`);

  const reportResults = await Promise.all(
    temporaryKeys.map((key) =>
      ResultAsync.fromPromise(client.readObject(key), toErrorMessage)
        .andThen((result) => result)
        .andThen((content) => MergeUtils.collected(content)),
    ),
  );

  const firstError = reportResults.find((result) => result.isErr());

  if (firstError?.isErr()) return err(firstError.error);

  const collected = reportResults.flatMap((result) => (result.isOk() ? [result.value] : []));

  const merged = MergeUtils.reports(collected);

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

  if (eventName !== "pull_request") return onOtherEvent(client, eventName, temporaryKeys);

  const baseline = await client.latestBaseline();

  if (baseline === undefined)
    return skip(
      `No baseline exists for ${config.referenceBranch}`,
      client,
      token,
      config,
      currentReports,
      temporaryKeys,
    );

  const baselineContent = await client.readObject(baseline.key);
  if (baselineContent.isErr()) return err(baselineContent.error);

  const baselineMerged = MergeUtils.fromText(baselineContent.value);
  if (baselineMerged.isErr()) return err(baselineMerged.error);

  const comparison = CompareUtils.compare(config, currentReports, baselineMerged.value.reports);

  if (comparison.isErr()) return err(comparison.error);

  const hasRegressionDetected = CompareUtils.hasRegression(comparison.value);

  const comment = await updatePullRequestComment(token, config, currentReports, {
    comparison: comparison.value,
    includeMetrics: config.commentMetrics,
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
) => {
  if (config.commentMetrics) {
    const comment = await updatePullRequestComment(token, config, currentReports, {
      includeMetrics: true,
      summary: `${reason}; comparison skipped.`,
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

  if (branch !== config.referenceBranch) {
    return ok(`Not publishing baseline: ${branch} is not the reference branch`);
  }

  await client.uploadBaseline(JSON.stringify(merged));
  await client.pruneBaselines(config.retention);
  return ok(`Published baseline ${client.baselineKey}`);
};

const onOtherEvent = async (client: UseR2Client, eventName: string, temporaryKeys: string[]) => {
  await client.deleteTemporaryObjects(temporaryKeys);
  return ok(`Ignoring event ${eventName}`);
};
