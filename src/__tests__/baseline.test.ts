import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { renderBody } from "../core/comment";
import { CompareUtils, type Comparison, withoutAdded } from "../core/compare";
import { generateBaseline } from "../core/generate";
import { parseTarget } from "../core/target";
import {
  type Config,
  type Json,
  isReferenceBranch,
  MergeUtils,
  ParserUtils,
  resolveRules,
} from "../utils";
import { harnessId, parseParents } from "../utils/git";

const makeConfig = (yaml = ""): Config => {
  const config = ParserUtils.config(`name: suite\nreferenceBranch: dev\n${yaml}`);
  if (config.isErr()) throw new Error(config.error);
  return config.value;
};

const compare = (
  baseline: Record<string, Json>,
  current: Record<string, Json>,
  yaml = "",
): Comparison => {
  const result = CompareUtils.compare(makeConfig(yaml), current, baseline);
  if (result.isErr()) throw new Error(result.error);
  return result.value;
};

const summary = (comparison: Comparison) =>
  comparison.changes.map(
    (change) => `${change.reportId}:${change.path.join(".")}:${change.kind}:${change.status}`,
  );

const failures = "defaults:\n  regressOnAdded:\n    - failures\n";

describe("regressOnAdded", () => {
  it("makes a new set entry a regression and a removed one an improvement", () => {
    const result = compare(
      {
        wpt: {
          failures: [
            ["a", "", "FAIL"],
            ["b", "", "FAIL"],
          ],
        },
      },
      {
        wpt: {
          failures: [
            ["b", "", "FAIL"],
            ["c", "", "TIMEOUT"],
          ],
        },
      },
      failures,
    );
    assert.deepEqual(summary(result), [
      "wpt:failures:missing:improvement",
      "wpt:failures:added:regression",
    ]);
    assert.equal(CompareUtils.hasRegression(result), true);
  });

  it("passes when failures are only fixed", () => {
    const result = compare(
      { wpt: { failures: ["a", "b"] } },
      { wpt: { failures: ["b"] } },
      failures,
    );
    assert.equal(CompareUtils.hasRegression(result), false);
  });

  it("applies to object keys and keyed arrays", () => {
    const yaml = [
      "defaults:",
      "  arrayKeys:",
      "    cases: name",
      "  regressOnAdded:",
      "    - broken",
      "    - cases",
    ].join("\n");
    const result = compare(
      { r: { broken: { a: 1 }, cases: [{ name: "x" }] } },
      { r: { broken: { b: 1 }, cases: [{ name: "y" }] } },
      yaml,
    );
    assert.deepEqual(summary(result), [
      "r:broken.a:missing:improvement",
      "r:broken.b:added:regression",
      "r:cases.x:missing:improvement",
      "r:cases.y:added:regression",
    ]);
  });

  it("leaves other paths as they were", () => {
    const result = compare({ r: { passes: ["a"] } }, { r: { passes: ["b"] } }, failures);
    assert.deepEqual(summary(result), [
      "r:passes:missing:regression",
      "r:passes:added:improvement",
    ]);
  });

  it("shows the direction in the comment", () => {
    const config = makeConfig(failures);
    const result = compare({ wpt: { failures: ["a"] } }, { wpt: { failures: ["b"] } }, failures);
    const body = renderBody(
      config,
      { wpt: { failures: ["b"] } },
      {
        comparison: result,
        includeMetrics: false,
        baselineNotes: ["Compared with the baseline of `dev` at abc1234."],
      },
    );
    assert.match(body, /✅ removed/);
    assert.match(body, /❌ added/);
    assert.match(body, /- Compared with the baseline of `dev` at abc1234\./);
  });
});

describe("missingBaseline", () => {
  const current = { wpt: { test_count: 3, failures: ["a"] } };

  it("skip lists the report as new", () => {
    const result = compare({}, current, failures);
    assert.deepEqual(result.newReports, ["wpt"]);
    assert.equal(CompareUtils.hasRegression(result), false);
  });

  it("fail makes the report a regression", () => {
    const result = compare({}, current, `${failures}missingBaseline: fail\n`);
    assert.deepEqual(summary(result), ["wpt::added:regression"]);
  });

  it("empty counts every entry under regressOnAdded as added", () => {
    const result = compare({}, current, `${failures}missingBaseline: empty\n`);
    assert.deepEqual(summary(result), ["wpt:failures:added:regression"]);
    assert.deepEqual(result.emptyBaselineReports, ["wpt"]);
  });

  it("empty passes a report without failures", () => {
    const result = compare(
      {},
      { wpt: { test_count: 3, failures: [] } },
      `${failures}missingBaseline: empty\n`,
    );
    assert.equal(CompareUtils.hasRegression(result), false);
  });

  it("withoutAdded empties nested containers only", () => {
    const rules = resolveRules(
      makeConfig("defaults:\n  regressOnAdded:\n    - stats.failures\n"),
      "r",
    );
    assert.deepEqual(
      withoutAdded({ stats: { failures: { a: 1 }, count: 1 }, failures: [1] }, [], rules),
      {
        stats: { failures: {}, count: 1 },
        failures: [1],
      },
    );
  });

  it("rejects unknown modes", () => {
    assert.equal(
      ParserUtils.config("name: a\nreferenceBranch: dev\nmissingBaseline: maybe\n").isErr(),
      true,
    );
  });
});

describe("referenceBranch", () => {
  it("accepts one branch or a list of patterns", () => {
    assert.deepEqual(makeConfig().referenceBranch, ["dev"]);
    const config = ParserUtils.config(
      "name: a\nreferenceBranch:\n  - dev\n  - release/v*\n",
    )._unsafeUnwrap();
    assert.equal(isReferenceBranch(config.referenceBranch, "dev"), true);
    assert.equal(isReferenceBranch(config.referenceBranch, "release/v1.2"), true);
    assert.equal(isReferenceBranch(config.referenceBranch, "devx"), false);
    assert.equal(isReferenceBranch(config.referenceBranch, "feature/release/v1"), false);
  });
});

describe("merged harness", () => {
  it("keeps the harness of each report", () => {
    const merged = MergeUtils.reports([
      { id: "b", document: 1, harness: "h2" },
      { id: "a", document: 2 },
    ])._unsafeUnwrap();
    assert.deepEqual(merged.harness, { b: "h2" });
    assert.deepEqual(MergeUtils.fromText(JSON.stringify(merged))._unsafeUnwrap(), merged);
  });

  it("reads baselines without harness", () => {
    const text = JSON.stringify({
      type: "action_drift_guard_merged",
      schema_version: 2,
      reports: {},
    });
    assert.equal(MergeUtils.fromText(text)._unsafeUnwrap().harness, undefined);
  });
});

describe("git", () => {
  it("reads the parents of a raw commit object", () => {
    const object = "tree t\nparent p1\nparent p2\nauthor a\n\nmessage\nparent nope\n";
    assert.deepEqual(parseParents(object), ["p1", "p2"]);
  });

  const repository = () => {
    const dir = mkdtempSync(join(tmpdir(), "drift-guard-test-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      }).trim();
    git("init", "-q");
    return { dir, git };
  };

  it("runs the command on the target commit with this change's harness", async () => {
    const { dir, git } = repository();
    mkdirSync(join(dir, "harness"));
    writeFileSync(join(dir, "code.txt"), "base");
    writeFileSync(join(dir, "harness/run.sh"), "echo old");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    writeFileSync(join(dir, "code.txt"), "change");
    writeFileSync(join(dir, "harness/run.sh"), 'printf \'{"code":"%s"}\' "$(cat code.txt)"');
    git("add", ".");
    git("commit", "-qm", "change");

    const command = 'bash harness/run.sh > "$DRIFT_GUARD_OUTPUT/suite.json"';
    const tempDir = mkdtempSync(join(tmpdir(), "drift-guard-temp-"));
    const reports = (
      await generateBaseline({ command, harness: ["harness"], sha: base, cwd: dir, tempDir })
    )._unsafeUnwrap();

    assert.equal(reports.length, 1);
    assert.match(reports[0].path, /suite\.json$/);
    assert.deepEqual(JSON.parse(reports[0].contents), { code: "base" });
    assert.equal(git("worktree", "list").split("\n").length, 1);
    assert.deepEqual(readdirSync(tempDir), []);

    const id = await harnessId(command, ["harness"], dir);
    assert.equal(id, await harnessId(command, ["harness"], dir));
    assert.notEqual(id, await harnessId(`${command} `, ["harness"], dir));
  });

  it("fails when the command fails or writes nothing", async () => {
    const { dir, git } = repository();
    writeFileSync(join(dir, "a"), "a");
    git("add", ".");
    git("commit", "-qm", "base");
    const options = {
      harness: [],
      sha: git("rev-parse", "HEAD"),
      cwd: dir,
      tempDir: mkdtempSync(join(tmpdir(), "drift-guard-temp-")),
    };

    const failed = await generateBaseline({ ...options, command: "exit 3" });
    assert.equal(failed._unsafeUnwrapErr(), "The baseline command exited with 3");

    const empty = await generateBaseline({ ...options, command: "true" });
    assert.match(empty._unsafeUnwrapErr(), /wrote no JSON report/);

    const escape = await generateBaseline({ ...options, command: "true", harness: ["../x"] });
    assert.match(escape._unsafeUnwrapErr(), /relative to the repository root/);
  });
});

describe("target", () => {
  it("reads the target collect recorded", () => {
    const target = { branch: "dev", sha: "abc" };
    assert.deepEqual(parseTarget(JSON.stringify(target))._unsafeUnwrap(), target);
    assert.ok(parseTarget('{"branch":"dev"}').isErr());
    assert.ok(parseTarget("not json").isErr());
  });
});
