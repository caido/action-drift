import assert from "node:assert/strict";
import { it } from "node:test";
import { renderBody } from "../core/comment";
import { CompareUtils } from "../core/compare";
import { ParserUtils } from "../utils";

const config = ParserUtils.config(
  [
    "name: proxy-bench",
    "referenceBranch: main",
    "defaults:",
    "  arrayKeys:",
    "    functions: name",
    "  thresholds:",
    '    "**": 10',
  ].join("\n"),
)._unsafeUnwrap();

const baseline = {
  "sum/memory": {
    functions: [
      { name: "fast", avg: "1 ms", allocs: 100 },
      { name: "gone", avg: "1 ms", allocs: 10 },
    ],
    status: "ok",
  },
};

const current = {
  "sum/memory": {
    functions: [
      { name: "fast", avg: "1.5 ms", allocs: 90 },
      { name: "new", avg: "2 ms", allocs: 5 },
    ],
    status: "ok",
  },
};

it("renders the comparison comment", () => {
  const comparison = CompareUtils.compare(config, current, baseline)._unsafeUnwrap();
  const body = renderBody(config, current, {
    comparison,
    includeMetrics: true,
  });

  assert.equal(
    body,
    [
      "<!-- action-drift-guard:proxy-bench -->",
      "## ❌ proxy-bench",
      "Some fields regressed.",
      "<details>",
      "<summary>Collected values</summary>",
      "",
      "| Field | Value |",
      "|---|---:|",
      "| `sum/memory :: functions.fast.avg` | 1.5 ms |",
      "| `sum/memory :: functions.fast.allocs` | 90 |",
      "| `sum/memory :: functions.new.avg` | 2 ms |",
      "| `sum/memory :: functions.new.allocs` | 5 |",
      "</details>",
      "<details>",
      "<summary>Show differences</summary>",
      "",
      "### sum/memory",
      "| Field | Before | After | Difference |",
      "|---|---:|---:|---:|",
      "| `functions.fast.avg` | 1 ms | 1.5 ms | 🔴 +50.00% ⚠️ |",
      "| `functions.fast.allocs` | 100 | 90 | 🟢 -10.00% |",
      '| `functions.gone` | `{"allocs":10,"avg":"1 ms","name":"gone"}` | — | ❌ missing |',
      '| `functions.new` | — | `{"allocs":5,"avg":"2 ms","name":"new"}` | 🆕 added |',
      "",
      "</details>",
    ].join("\n"),
  );
});

it("renders the no-baseline comment", () => {
  const body = renderBody(config, current, {
    includeMetrics: false,
    summary: "No baseline; comparison skipped.",
  });
  assert.equal(
    body,
    [
      "<!-- action-drift-guard:proxy-bench -->",
      "## ✅ proxy-bench",
      "No baseline; comparison skipped.",
    ].join("\n"),
  );
});
