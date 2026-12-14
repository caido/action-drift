import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompareUtils, type Comparison } from "../core/compare";
import { type Config, type Json, MergeUtils, ParserUtils } from "../utils";

const makeConfig = (yaml = ""): Config => {
  const config = ParserUtils.config(`name: bench\nreferenceBranch: main\n${yaml}`);
  if (config.isErr()) throw new Error(config.error);
  return config.value;
};

const run = (baseline: Json, current: Json, yaml = ""): Comparison => {
  const result = CompareUtils.compare(makeConfig(yaml), { report: current }, { report: baseline });
  if (result.isErr()) throw new Error(result.error);
  return result.value;
};

const summary = (comparison: Comparison) =>
  comparison.changes.map((change) => `${change.path.join(".")}:${change.kind}:${change.status}`);

describe("numbers", () => {
  it("equal is correct", () => {
    const result = run({ a: 10 }, { a: 10 });
    assert.deepEqual(result.changes, []);
    assert.equal(result.trackedCount, 1);
  });

  it("higher is a regression without threshold", () => {
    assert.deepEqual(summary(run({ a: 10 }, { a: 11 })), ["a:number:regression"]);
  });

  it("lower is an improvement", () => {
    assert.deepEqual(summary(run({ a: 10 }, { a: 9 })), ["a:number:improvement"]);
  });

  it("increase under the threshold is correct", () => {
    const yaml = "defaults:\n  thresholds:\n    a: 20\n";
    assert.deepEqual(summary(run({ a: 10 }, { a: 11 }, yaml)), ["a:number:unchanged"]);
    assert.deepEqual(summary(run({ a: 10 }, { a: 13 }, yaml)), ["a:number:regression"]);
  });

  it("last matching pattern wins and report prefixes override defaults", () => {
    const yaml = [
      "defaults:",
      "  thresholds:",
      '    "**": 0',
      '    "timing.*": 20',
      "reports:",
      "  report:",
      "    thresholds:",
      '      "timing.slow": 50',
    ].join("\n");
    const result = run(
      { timing: { fast: 10, slow: 10 } },
      { timing: { fast: 13, slow: 13 } },
      yaml,
    );
    assert.deepEqual(summary(result), [
      "timing.fast:number:regression",
      "timing.slow:number:unchanged",
    ]);
  });
});

describe("measures", () => {
  it("compares time across units", () => {
    assert.deepEqual(summary(run({ t: "1.2 ms" }, { t: "900 µs" })), ["t:number:improvement"]);
    assert.deepEqual(summary(run({ t: "1 ms" }, { t: "1000 us" })), []);
  });

  it("compares bytes case-insensitively", () => {
    assert.deepEqual(summary(run({ m: "1444 b" }, { m: "2 KiB" })), ["m:number:regression"]);
  });

  it("different families are a type change", () => {
    assert.deepEqual(summary(run({ m: "3 ms" }, { m: "3 B" })), ["m:type:regression"]);
  });

  it("a measure turned into a plain string is a type change", () => {
    assert.deepEqual(summary(run({ m: "3 ms" }, { m: "fast" })), ["m:type:regression"]);
  });
});

describe("numeric strings", () => {
  it("are compared as numbers", () => {
    assert.deepEqual(summary(run({ i: "118536380.80" }, { i: "118536381.80" })), [
      "i:number:regression",
    ]);
    assert.deepEqual(summary(run({ i: "100" }, { i: "90.5" })), ["i:number:improvement"]);
    assert.deepEqual(summary(run({ i: "1e3" }, { i: "1000" })), []);
  });

  it("respect thresholds", () => {
    const yaml = "defaults:\n  thresholds:\n    i: 5\n";
    assert.deepEqual(summary(run({ i: "100" }, { i: "104" }, yaml)), ["i:number:unchanged"]);
  });

  it("are interchangeable with JSON numbers", () => {
    assert.deepEqual(summary(run({ i: 10 }, { i: "10" })), []);
    assert.deepEqual(summary(run({ i: "10" }, { i: 12 })), ["i:number:regression"]);
  });

  it("are a different type than a measure with a unit", () => {
    assert.deepEqual(summary(run({ i: "3" }, { i: "3 ms" })), ["i:type:regression"]);
  });

  it("do not include versions or dates", () => {
    assert.deepEqual(summary(run({ v: "1.2.3" }, { v: "1.2.4" })), ["v:value:regression"]);
    assert.deepEqual(summary(run({ d: "2026-01-01" }, { d: "2026-01-02" })), [
      "d:value:regression",
    ]);
  });
});

describe("scalars", () => {
  it("different string is a regression", () => {
    assert.deepEqual(summary(run({ s: "a" }, { s: "b" })), ["s:value:regression"]);
  });

  it("different boolean is a regression", () => {
    assert.deepEqual(summary(run({ b: true }, { b: false })), ["b:value:regression"]);
  });

  it("type change is a regression", () => {
    assert.deepEqual(summary(run({ a: 1 }, { a: true })), ["a:type:regression"]);
  });
});

describe("objects", () => {
  it("missing key is a regression, extra key is an improvement", () => {
    assert.deepEqual(summary(run({ a: 1, b: 2 }, { a: 1, c: 3 })), [
      "b:missing:regression",
      "c:added:improvement",
    ]);
  });

  it("ignored paths are skipped", () => {
    const yaml = 'defaults:\n  ignore: ["meta.**"]\n';
    assert.deepEqual(
      summary(run({ meta: { sha: "a" }, a: 1 }, { meta: { sha: "b" }, a: 1 }, yaml)),
      [],
    );
  });
});

describe("arrays", () => {
  const yaml = "defaults:\n  arrayKeys:\n    functions: name\n";

  it("matches elements by their configured key", () => {
    const baseline = {
      functions: [
        { name: "a", avg: "2 ms" },
        { name: "b", avg: "1 ms" },
      ],
    };
    const current = {
      functions: [
        { name: "c", avg: "1 ms" },
        { name: "a", avg: "3 ms" },
      ],
    };
    assert.deepEqual(summary(run(baseline, current, yaml)), [
      "functions.a.avg:number:regression",
      "functions.b:missing:regression",
      "functions.c:added:improvement",
    ]);
  });

  it("same elements in another order are correct", () => {
    const baseline = { functions: [{ name: "a" }, { name: "b" }] };
    const current = { functions: [{ name: "b" }, { name: "a" }] };
    assert.deepEqual(summary(run(baseline, current, yaml)), []);
  });

  it("fails on elements without the key", () => {
    const result = CompareUtils.compare(
      makeConfig(yaml),
      { report: { functions: [{ id: 1 }] } },
      { report: { functions: [{ name: "a" }] } },
    );
    assert.ok(result.isErr());
  });

  it("compares unkeyed arrays as sets", () => {
    assert.deepEqual(summary(run({ tags: ["a", "b"] }, { tags: ["b", "a", "c"] })), [
      "tags:added:improvement",
    ]);
    assert.deepEqual(summary(run({ tags: ["a", "b"] }, { tags: ["b"] })), [
      "tags:missing:regression",
    ]);
    assert.deepEqual(summary(run({ xs: [{ a: 1, b: 2 }] }, { xs: [{ b: 2, a: 1 }] })), []);
  });
});

describe("reports", () => {
  it("missing report is a regression when strict, info otherwise", () => {
    const strict = CompareUtils.compare(makeConfig(), { other: 1 }, { report: 1 });
    assert.ok(strict.isOk());
    assert.deepEqual(summary(strict.value), [":missing:regression"]);
    assert.deepEqual(strict.value.newReports, ["other"]);

    const loose = CompareUtils.compare(makeConfig("strict: false\n"), {}, { report: 1 });
    assert.ok(loose.isOk());
    assert.deepEqual(loose.value.missingReports, ["report"]);
    assert.ok(!CompareUtils.hasRegression(loose.value));
  });
});

describe("storage", () => {
  it("rejects a baseline in another format", () => {
    const result = MergeUtils.fromText(
      JSON.stringify({ type: "hotpath_merged_report", schema_version: 1, reports: [] }),
    );
    assert.ok(result.isErr());
  });

  it("round-trips a merged report", () => {
    const merged = MergeUtils.reports([
      { id: "b", document: { x: 1 } },
      { id: "a", document: [1, "2 ms"] },
    ]);
    assert.ok(merged.isOk());
    const parsed = MergeUtils.fromText(JSON.stringify(merged.value));
    assert.ok(parsed.isOk());
    assert.deepEqual(parsed.value, merged.value);
    assert.deepEqual(Object.keys(merged.value.reports), ["a", "b"]);
  });

  it("rejects duplicate report ids", () => {
    const merged = MergeUtils.reports([
      { id: "a", document: 1 },
      { id: "a", document: 2 },
    ]);
    assert.ok(merged.isErr());
  });

  it("derives the report id from the file name or a configured path", () => {
    const fromName = ParserUtils.jsonReport('{"a":1}', "/tmp/run/memory.json");
    assert.ok(fromName.isOk());
    assert.equal(fromName.value.id, "memory");

    const fromPath = ParserUtils.jsonReport(
      '{"meta":{"criterion":{"benchmark":"migration/project"}}}',
      "/tmp/x.json",
      "meta.criterion.benchmark",
    );
    assert.ok(fromPath.isOk());
    assert.equal(fromPath.value.id, "migration/project");

    const missing = ParserUtils.jsonReport('{"a":1}', "/tmp/x.json", "meta.criterion.benchmark");
    assert.ok(missing.isErr());
  });
});

describe("config", () => {
  it("requires a name usable in storage keys and comment markers", () => {
    assert.ok(ParserUtils.config("referenceBranch: main\n").isErr());
    assert.ok(ParserUtils.config("name: proxy bench\nreferenceBranch: main\n").isErr());
    assert.ok(ParserUtils.config("name: proxy-bench\nreferenceBranch: main\n").isOk());
  });
});

describe("include", () => {
  const yaml = [
    "defaults:",
    '  include: ["functions_*.data.*.avg"]',
    '  ignore: ["functions_*.data.hotpath::*"]',
    "  arrayKeys:",
    "    functions_timing.data: name",
  ].join("\n");

  const report = (avg: string, calls: number, runId: number, extra: Json[] = []): Json => ({
    meta: { ci: { run_id: runId } },
    functions_timing: {
      time_elapsed: `${calls} s`,
      data: [
        { name: "bench::migrate", calls, avg, location: { line: calls } },
        { name: "hotpath::inner", calls, avg },
        ...extra,
      ],
    },
    sql: { data: [{ count: calls, avg }] },
  });

  it("only compares the included paths", () => {
    const result = run(report("1 ms", 5, 1), report("2 ms", 6, 2), yaml);
    assert.deepEqual(summary(result), [
      "functions_timing.data.bench::migrate.avg:number:regression",
    ]);
    assert.equal(result.trackedCount, 1);
  });

  it("reports elements that may contain included paths", () => {
    const extra = [{ name: "bench::new", avg: "1 ms" }];
    assert.deepEqual(summary(run(report("1 ms", 5, 1), report("1 ms", 5, 1, extra), yaml)), [
      "functions_timing.data.bench::new:added:improvement",
    ]);
    assert.deepEqual(summary(run(report("1 ms", 5, 1, extra), report("1 ms", 5, 1), yaml)), [
      "functions_timing.data.bench::new:missing:regression",
    ]);
  });
});

describe("paths", () => {
  it("supports wildcards inside a segment", () => {
    const yaml = 'defaults:\n  ignore: ["functions_*.hotpath::*"]\n';
    const result = run(
      { functions_timing: { "hotpath::x": 1, "demo::y": 1 } },
      { functions_timing: { "hotpath::x": 2, "demo::y": 2 } },
      yaml,
    );
    assert.deepEqual(summary(result), ["functions_timing.demo::y:number:regression"]);
  });
});
