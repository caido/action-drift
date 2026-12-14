import { basename, extname } from "node:path";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";
import { parse } from "yaml";
import { isObject, type Json } from "./json";
import { splitPath } from "./path";

const RuleSetSchema = z.object({
  thresholds: z.record(z.string().min(1), z.number().min(0)).default({}),
  arrayKeys: z.record(z.string().min(1), z.string().min(1)).default({}),
  include: z.array(z.string().min(1)).default([]),
  ignore: z.array(z.string().min(1)).default([]),
  regressOnAdded: z.array(z.string().min(1)).default([]),
});

const BranchesSchema = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  .transform((value) => (Array.isArray(value) ? value : [value]));

const ConfigSchema = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z0-9._-]+$/, "name may only contain letters, digits, '.', '_' and '-'"),
  strict: z.boolean().default(true),
  commentMetrics: z.boolean().default(true),
  referenceBranch: BranchesSchema,
  missingBaseline: z.enum(["skip", "fail", "empty"]).default("skip"),
  retention: z.number().int().min(1).default(5),
  reportId: z.string().min(1).optional(),
  defaults: RuleSetSchema.prefault({}),
  reports: z.record(z.string().min(1), RuleSetSchema.prefault({})).default({}),
});

export type RuleSet = z.infer<typeof RuleSetSchema>;
export type Config = z.infer<typeof ConfigSchema>;

export type CollectedReport = { id: string; document: Json; harness?: string };

const config = (content: string): Result<Config, string> => {
  const value = parse(content);
  const result = ConfigSchema.safeParse(value);

  if (!result.success) return err(result.error.message);

  return ok(result.data);
};

const safeParseJson = (content: string, source: string): Result<Json, string> => {
  try {
    return ok(JSON.parse(content) as Json);
  } catch (error) {
    return err(`Invalid JSON in ${source}: ${error instanceof Error ? error.message : error}`);
  }
};

const valueAt = (document: Json, segments: string[]): Json | undefined => {
  let current: Json | undefined = document;

  for (const segment of segments) {
    if (current === undefined || !isObject(current)) return undefined;
    current = current[segment];
  }

  return current;
};

/** Parses one JSON report; its id comes from `reportIdPath` when set, otherwise from the file name. */
const jsonReport = (
  content: string,
  filePath: string,
  reportIdPath?: string,
): Result<CollectedReport, string> => {
  const document = safeParseJson(content, filePath);
  if (document.isErr()) return err(document.error);

  if (reportIdPath === undefined) {
    const id = basename(filePath, extname(filePath));
    return id
      ? ok({ id, document: document.value })
      : err(`Cannot derive a report id from ${filePath}`);
  }

  const id = valueAt(document.value, splitPath(reportIdPath));

  if (typeof id !== "string" && typeof id !== "number") {
    return err(`Report id at "${reportIdPath}" is missing or not a string in ${filePath}`);
  }

  return ok({ id: String(id), document: document.value });
};

export const ParserUtils = {
  config,
  json: safeParseJson,
  jsonReport,
};
