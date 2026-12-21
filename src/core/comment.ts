import * as github from "@actions/github";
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
  lookup,
  resolveRules,
  type Rules,
} from "../utils";
import { type Change, type Comparison, hasRegression } from "./compare";

const markerOf = (config: Config): string => `<!-- action-drift-guard:${config.name} -->`;

const MAX_ROWS = 300;

const MAX_VALUE_LENGTH = 60;

const escapeCell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ");

const formatNumber = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));

export const formatValue = (value: Json | undefined): string => {
  if (value === undefined) return "—";
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "string" && asMeasure(value) !== undefined) return value;

  const serialized = typeof value === "string" ? JSON.stringify(value) : canonical(value);
  const truncated =
    serialized.length > MAX_VALUE_LENGTH
      ? `${serialized.slice(0, MAX_VALUE_LENGTH - 1)}…`
      : serialized;

  return `\`${escapeCell(truncated)}\``;
};

const formatField = (path: string[]): string =>
  path.length === 0 ? "_(whole report)_" : `\`${escapeCell(formatPath(path))}\``;

const formatPercent = (deltaPercent: number): string =>
  Number.isFinite(deltaPercent)
    ? `${deltaPercent > 0 ? "+" : ""}${deltaPercent.toFixed(2)}%`
    : deltaPercent > 0
      ? "+∞%"
      : "-∞%";

const formatDifference = (change: Change): string => {
  switch (change.kind) {
    case "number": {
      const delta = change.deltaPercent ?? 0;
      const trend = delta > 0 ? "🔴" : delta < 0 ? "🟢" : "➖";
      const status = change.status === "regression" ? " ⚠️" : "";
      return `${trend} ${formatPercent(delta)}${status}`;
    }
    case "missing": {
      return change.status === "regression" ? "❌ missing" : "✅ removed";
    }
    case "added": {
      return change.status === "regression" ? "❌ added" : "🆕 added";
    }
    case "type": {
      return "⚠️ type changed";
    }
    case "value": {
      return "⚠️ changed";
    }
  }
};

const limitRows = (rows: string[]): string[] =>
  rows.length > MAX_ROWS
    ? [...rows.slice(0, MAX_ROWS), `| _… ${rows.length - MAX_ROWS} more rows_ | | | |`]
    : rows;

const changesTable = (changes: Change[]): string => {
  const rows = changes.map(
    (change) =>
      `| ${formatField(change.path)} | ${formatValue(change.before)} | ${formatValue(change.after)} | ${formatDifference(change)} |`,
  );

  return [
    "| Field | Before | After | Difference |",
    "|---|---:|---:|---:|",
    ...limitRows(rows),
  ].join("\n");
};

const differences = (comparison: Comparison): string[] => {
  if (comparison.changes.length === 0) return ["_No fields changed._"];

  const byReport = new Map<string, Change[]>();

  for (const change of comparison.changes) {
    byReport.set(change.reportId, [...(byReport.get(change.reportId) ?? []), change]);
  }

  return [...byReport.entries()].flatMap(([reportId, changes]) => [
    `### ${reportId}`,
    changesTable(changes),
    "",
  ]);
};

/** Lists every tracked numeric or measure leaf of a document, naming array elements by their configured key. */
const numericLeaves = (value: Json, path: string[], rules: Rules): [string[], Json][] => {
  if (!isReachable(rules, path)) return [];

  if (asMeasure(value) !== undefined) return isTracked(rules, path) ? [[path, value]] : [];

  if (Array.isArray(value)) {
    const key = lookup(rules.arrayKeys, path);

    return value.flatMap((element, index) => {
      const id = key !== undefined && isObject(element) ? element[key] : undefined;
      const segment = typeof id === "string" || typeof id === "number" ? String(id) : String(index);
      return numericLeaves(element, [...path, segment], rules);
    });
  }

  if (isObject(value)) {
    return Object.entries(value).flatMap(([key, child]) =>
      numericLeaves(child, [...path, key], rules),
    );
  }

  return [];
};

const collectedValues = (config: Config, reports: Record<string, Json>): string => {
  const rows = Object.entries(reports).flatMap(([reportId, document]) =>
    numericLeaves(document, [], resolveRules(config, reportId)).map(
      ([path, value]) =>
        `| \`${escapeCell(`${reportId} :: ${formatPath(path)}`)}\` | ${formatValue(value)} |`,
    ),
  );

  if (rows.length === 0) return "_No numeric values were reported._";

  const limited =
    rows.length > MAX_ROWS
      ? [...rows.slice(0, MAX_ROWS), `| _… ${rows.length - MAX_ROWS} more rows_ | |`]
      : rows;

  return ["| Field | Value |", "|---|---:|", ...limited].join("\n");
};

const reportList = (ids: string[]): string => ids.map((id) => `\`${id}\``).join(", ");

const summaryOf = (comparison: Comparison): string => {
  const lines = [
    hasRegression(comparison)
      ? "Some fields regressed."
      : comparison.changes.length === 0
        ? `All good for the ${comparison.trackedCount} tracked fields.`
        : "No field regressed.",
  ];

  if (comparison.newReports.length > 0) {
    lines.push(`New reports without a comparison: ${reportList(comparison.newReports)}.`);
  }

  if (comparison.missingReports.length > 0) {
    lines.push(`Reports missing from this run: ${reportList(comparison.missingReports)}.`);
  }

  if (comparison.emptyBaselineReports.length > 0) {
    lines.push(
      `Reports without a baseline, compared with no entries: ${reportList(comparison.emptyBaselineReports)}.`,
    );
  }

  return lines.join("\n\n");
};

export type PullRequestCommentOptions = {
  comparison?: Comparison;
  includeMetrics: boolean;
  summary?: string;
  /** Where the baseline came from, one line each. */
  baselineNotes?: string[];
};

export const renderBody = (
  config: Config,
  currentReports: Record<string, Json>,
  options: PullRequestCommentOptions,
): string => {
  const { comparison } = options;
  const regression = comparison !== undefined && hasRegression(comparison);

  return [
    markerOf(config),
    `## ${regression ? "❌" : "✅"} ${config.name}`,
    comparison ? summaryOf(comparison) : (options.summary ?? "Values collected."),
    ...(options.baselineNotes?.length
      ? [options.baselineNotes.map((note) => `- ${note}`).join("\n")]
      : []),
    ...(options.includeMetrics
      ? [
          "<details>",
          "<summary>Collected values</summary>",
          "",
          collectedValues(config, currentReports),
          "</details>",
        ]
      : []),
    ...(comparison
      ? [
          "<details>",
          "<summary>Show differences</summary>",
          "",
          ...differences(comparison),
          "</details>",
        ]
      : []),
  ].join("\n");
};

export const updatePullRequestComment = async (
  token: string,
  config: Config,
  currentReports: Record<string, Json>,
  options: PullRequestCommentOptions,
): Promise<Result<string, string>> => {
  const pullRequest = github.context.payload.pull_request;
  if (!pullRequest) return err("not a pull request");

  const { owner, repo } = github.context.repo;
  const octokit = github.getOctokit(token);
  const issueNumber = pullRequest.number;
  const body = renderBody(config, currentReports, options);

  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  });

  const existing = comments.find((comment) => comment.body?.includes(markerOf(config)));

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
  } else {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });
  }

  return ok(`Updated ${config.name} pull request comment`);
};
