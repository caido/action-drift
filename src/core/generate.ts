import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { err, ok, Result } from "neverthrow";
import { git, runCommand } from "../utils/git";
import { toErrorMessage } from "../utils";

/** A JSON report read from disk; its path gives the report id when `reportId` is not set. */
export type ReportFile = { path: string; contents: string };

export type GenerateOptions = {
  /** Bash command that writes JSON reports to "$DRIFT_GUARD_OUTPUT". */
  command: string;
  /** Paths copied from this change over the target commit before the command runs. */
  harness: string[];
  /** Target branch commit to run the command on. */
  sha: string;
  /** Checkout of this change, a git repository with an `origin` remote. */
  cwd: string;
  /** Where to create the target commit worktree and the output directory. */
  tempDir: string;
  /** Token to fetch the target commit with, when the checkout does not have it. */
  token?: string;
  /** Server of the `origin` remote, for the token's header. */
  serverUrl?: string;
};

export const readReportFile = async (path: string): Promise<ReportFile> => ({
  path,
  contents: await readFile(path, "utf8"),
});

const checkHarnessPath = (path: string): Result<string, string> => {
  const normalized = normalize(path);
  if (isAbsolute(path) || normalized === ".." || normalized.startsWith(`..${sep}`)) {
    return err(`Harness paths must be relative to the repository root: ${path}`);
  }
  return ok(normalized);
};

const hasCommit = async (sha: string, cwd: string) => {
  try {
    await git(["cat-file", "-e", `${sha}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
};

const fetchCommit = async (options: GenerateOptions) => {
  if (await hasCommit(options.sha, options.cwd)) return;

  const auth =
    options.token && options.serverUrl
      ? [
          "-c",
          `http.${options.serverUrl}/.extraheader=AUTHORIZATION: basic ${Buffer.from(
            `x-access-token:${options.token}`,
          ).toString("base64")}`,
        ]
      : [];

  await git([...auth, "fetch", "--no-tags", "--depth=1", "origin", options.sha], options.cwd);
};

/** Replaces each harness path of the worktree with this change's copy, and stages it. */
const copyHarness = async (paths: string[], from: string, to: string) => {
  for (const path of paths) {
    await stat(join(from, path));
    await rm(join(to, path), { recursive: true, force: true });
    await mkdir(dirname(join(to, path)), { recursive: true });
    await cp(join(from, path), join(to, path), { recursive: true });
    // Tools that only see tracked files, such as Nix flakes, then include the copy.
    await git(["add", "--all", "--", path], to);
  }
};

/**
 * Generates a baseline when none was published for the target commit: runs the command on the
 * target commit with this change's harness, so both runs execute the same tests the same way.
 * Returns the JSON reports the command wrote.
 */
export const generateBaseline = async (
  options: GenerateOptions,
): Promise<Result<ReportFile[], string>> => {
  const harness: string[] = [];
  for (const path of options.harness) {
    const checked = checkHarnessPath(path);
    if (checked.isErr()) return err(checked.error);
    harness.push(checked.value);
  }

  const worktree = await mkdtemp(join(options.tempDir, "drift-guard-base-"));
  const output = await mkdtemp(join(options.tempDir, "drift-guard-output-"));
  let added = false;

  try {
    await fetchCommit(options);
    await git(["worktree", "add", "--detach", worktree, options.sha], options.cwd);
    added = true;
    await copyHarness(harness, options.cwd, worktree);

    const code = await runCommand(options.command, worktree, {
      ...process.env,
      DRIFT_GUARD_OUTPUT: output,
    });
    if (code !== 0) return err(`The baseline command exited with ${code}`);

    const paths = (await readdir(output))
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => join(output, file));

    if (paths.length === 0) {
      return err("The baseline command wrote no JSON report to $DRIFT_GUARD_OUTPUT");
    }

    return ok(await Promise.all(paths.map(readReportFile)));
  } catch (error) {
    return err(toErrorMessage(error));
  } finally {
    if (added) {
      await git(["worktree", "remove", "--force", worktree], options.cwd).catch(() => undefined);
    }
    await rm(worktree, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
};
