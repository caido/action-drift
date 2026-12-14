import * as core from "@actions/core";
import * as github from "@actions/github";
import { err, Result, ResultAsync } from "neverthrow";
import {
  collectReports,
  finalizeRun,
  Mode,
  ModeUtil,
  pullRequestTarget,
  recordedTarget,
} from "./core";
import { useR2Client } from "./r2";
import { ParserUtils, toErrorMessage } from "./utils";
import { harnessId } from "./utils/git";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";

type RunResult = Result<string, string>;

const lines = (input: string) =>
  input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

const run = async (): Promise<RunResult> => {
  const mode = ModeUtil.fromString(core.getInput("mode", { required: true }));

  if (mode.isErr()) return err(mode.error);

  const bucket = core.getInput("bucket", { required: true });
  const configPath = core.getInput("config", { required: true });
  const token = core.getInput("github-token");
  if (token) core.setSecret(token);

  const { owner, repo } = github.context.repo;
  const attempt = process.env.GITHUB_RUN_ATTEMPT ?? "1";

  const runId = process.env.GITHUB_RUN_ID;

  if (runId === undefined) return err("GITHUB_RUN_ID is required");

  const content = await readFile(configPath, "utf8");
  const config = ParserUtils.config(content);

  if (config.isErr()) return err(config.error);

  const client = await useR2Client({
    bucket,
    owner,
    repo,
    runId,
    attempt,
    name: config.value.name,
  });

  if (client.isErr()) return err(client.error);

  let result;

  switch (mode.value) {
    case Mode.COLLECT: {
      const reportPaths = lines(core.getInput("reports", { required: true }));

      const command = core.getInput("baseline-command");
      const harness = lines(core.getInput("harness"));
      const cwd = process.cwd();

      const baseline = command
        ? {
            command,
            harness,
            harnessId: await harnessId(command, harness, cwd),
            cwd,
            tempDir: process.env.RUNNER_TEMP ?? tmpdir(),
            token: token || undefined,
            serverUrl: github.context.serverUrl,
          }
        : undefined;

      const target = await pullRequestTarget(github.context, cwd);

      result = await collectReports(client.value, config.value, reportPaths, target, baseline);

      break;
    }

    case Mode.FINALIZE: {
      if (github.context.eventName === "pull_request" && !token) {
        return err("github-token is required when finalizing a pull request");
      }

      const target = await recordedTarget(client.value, github.context);
      if (target.isErr()) {
        result = err(target.error);
        break;
      }
      result = await finalizeRun(client.value, github.context, token, config.value, target.value);
      break;
    }
  }

  if (result.isErr()) {
    const temporaryKeys = await client.value.listTemporaryObject();
    await client.value.deleteTemporaryObjects(temporaryKeys);
  }

  return result;
};

void ResultAsync.fromPromise(run(), toErrorMessage)
  .andThen((result) => result)
  .match(
    (message) => core.info(message),
    (message) => core.setFailed(message),
  );
