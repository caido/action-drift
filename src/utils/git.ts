import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Runs git and returns its standard output; rejects when it exits with an error. */
export const git = async (args: string[], cwd?: string): Promise<string> => {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
};

/** Reads the parents from the raw commit object, which a shallow clone still lists. */
export const parseParents = (commitObject: string): string[] =>
  commitObject
    .split("\n\n", 1)[0]
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice("parent ".length).trim());

/** The parents of HEAD, or undefined outside a git checkout. */
export const headParents = async (cwd?: string): Promise<string[] | undefined> => {
  try {
    return parseParents(await git(["cat-file", "-p", "HEAD"], cwd));
  } catch {
    return undefined;
  }
};

export const headSha = async (cwd?: string): Promise<string | undefined> => {
  try {
    return (await git(["rev-parse", "HEAD"], cwd)).trim();
  } catch {
    return undefined;
  }
};

/**
 * Identifies the harness: the command and the content of the harness paths, as git stages them.
 * Two runs with the same id run the same tests the same way, so their results can stand in for
 * each other.
 */
export const harnessId = async (
  command: string,
  paths: string[],
  cwd?: string,
): Promise<string> => {
  const files = paths.length > 0 ? await git(["ls-files", "--stage", "--", ...paths], cwd) : "";
  return createHash("sha256").update(`${command}\n${files}`).digest("hex").slice(0, 16);
};

/** Runs a bash command, streaming its output to the log; resolves with its exit code. */
export const runCommand = (command: string, cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<number>((resolve, reject) => {
    const child = spawn("bash", ["-euo", "pipefail", "-c", command], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
