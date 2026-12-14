import { type Context } from "@actions/github/lib/context";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";
import { type UseR2Client } from "../r2";
import { ParserUtils } from "../utils";
import { headParents, headSha } from "../utils/git";

const TargetSchema = z.object({ branch: z.string().min(1), sha: z.string().min(1) });

/** The commit a pull request merges into, and its branch. */
export type Target = z.infer<typeof TargetSchema>;

export const parseTarget = (content: string): Result<Target, string> => {
  const json = ParserUtils.json(content, "the recorded target");
  if (json.isErr()) return err(json.error);

  const target = TargetSchema.safeParse(json.value);
  return target.success ? ok(target.data) : err(`Invalid recorded target: ${target.error.message}`);
};

/**
 * On a pull request, the target branch commit to compare with. With GitHub's merge commit checked
 * out (actions/checkout's default ref), that is its first parent, so only the change differs.
 * Otherwise it is the base commit of the event payload.
 */
export const pullRequestTarget = async (
  context: Context,
  cwd?: string,
): Promise<Target | undefined> => {
  const pullRequest = context.payload.pull_request;
  if (!pullRequest) return undefined;

  const branch: string = pullRequest.base.ref;
  const parents = (await headSha(cwd)) === context.sha ? await headParents(cwd) : undefined;

  if (parents?.length === 2) return { branch, sha: parents[0] };

  return { branch, sha: pullRequest.base.sha };
};

/**
 * The target finalize compares with: the one collect recorded for this run, so both use the same
 * commit even when finalize has no checkout; else the one finalize works out itself.
 */
export const recordedTarget = async (
  client: UseR2Client,
  context: Context,
): Promise<Result<Target | undefined, string>> => {
  if (!context.payload.pull_request) return ok(undefined);

  const recorded = await client.readTarget();
  if (recorded.isErr()) return err(recorded.error);
  if (recorded.value === undefined) return ok(await pullRequestTarget(context));

  return parseTarget(recorded.value);
};
