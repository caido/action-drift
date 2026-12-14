# Caido Action Drift Guard

A GitHub Action that collects one or more JSON reports, compares them field by field with a baseline stored in an S3 bucket, and updates one pull request comment. The action does not build or run benchmarks: any tool that writes JSON works.

## How it works

- Each job runs the action in `collect` mode with one or more JSON reports and uploads each report to a unique temporary object.
- In the workflow, `reports` is a multiline string: provide one report path per line.
- A final job waits for all jobs, checks that every report prefix listed under `reports` in the config was collected, then merges the reports.
- On a pull request, the final job compares the merged report with the baseline of the commit the pull request merges into (see [Baseline of a pull request](#baseline-of-a-pull-request)). Without a baseline, `missingBaseline` decides: by default nothing is compared and the comment only lists the collected values.
- On a successful push to a reference branch, the final job publishes one merged baseline for that commit.
- Temporary reports are deleted after successful finalization.
- Baselines are stored at `action-drift-guard/<owner>/<repo>/<name>/<branch>/<commit-sha>/merged.json`, where `name` comes from the config.

## Baseline of a pull request

With GitHub's merge commit checked out (`actions/checkout`'s default ref), the target is its first parent: the target branch commit the change merges into, so only the change differs. Otherwise it is the base commit of the event. For each report, the final job uses, in order:

1. The baseline generated in this run by `baseline-command`, if any.
2. The baseline published for the target commit.
3. The latest baseline published for the target branch. The comment says so, since that branch may have moved on.

`baseline-command` (collect mode) generates a baseline when the published one can't stand in for the target commit: there is none for that commit yet, it lacks one of the job's reports, or it was produced by another command or harness. The command runs in a worktree of the target commit, with the `harness` paths copied from this change and staged (so Nix flakes see them), and writes its JSON reports to `"$DRIFT_GUARD_OUTPUT"`, named as the job's reports. Both runs then execute the same tests the same way. The `github-token` input lets it fetch the target commit from a shallow checkout. If the command fails or writes no report, the job's own reports still count and `missingBaseline` applies. Collected reports record the harness id (a hash of the command and of the harness files as git stages them), and published baselines keep it per report.

Generating a baseline is meant for results that don't depend on the machine or the time of the run, such as test suites. For benchmarks, a generated baseline is only as comparable as two runs of the same job.

## Comparison rules

The baseline is the source of truth: every field it contains is looked up in the current report.

| Type                  | Rule                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Number                | Higher than the threshold is a regression, lower is an improvement, equal (or higher within the threshold) is fine. A purely numeric string (`"118536380.80"`, `"1e3"`) is a number too, so `10` and `"10"` are equal.                                                                                                        |
| Measure               | A string made of a number and a unit (`"1.2 ms"`, `"1444 b"`, `"3 KiB"`) is compared like a number. Time (`ns`, `µs`, `μs`, `us`, `ms`, `s`) and byte (`B`, `KB`, `KiB`, `MB`, `MiB`, `GB`, `GiB`, any case) units are converted, so `"1.2 ms"` → `"900 µs"` is an improvement. Other units are compared only when identical. |
| String, boolean, null | Any difference is a regression.                                                                                                                                                                                                                                                                                               |
| Type change           | Always a regression (including `"3 ms"` → `"3 B"` and `"3"` → `"3 ms"`).                                                                                                                                                                                                                                                      |
| Object                | A key missing from the current report is a regression; a new key is an improvement (reversed under `regressOnAdded`); common keys are compared recursively.                                                                                                                                                                   |
| Array                 | With an `arrayKeys` entry, elements are matched by that key and compared recursively: a missing element is a regression, a new one an improvement. Without one, the array is compared as a set of values. Under `regressOnAdded`, a new element is a regression and a missing one an improvement.                             |
| Report                | A baseline report missing from the run is a regression when `strict` is `true`; a report without a baseline follows `missingBaseline`.                                                                                                                                                                                        |

Any regression fails the action.

## Configuration

Create a `drift-guard.yml` file:

```yaml
name: proxy-bench
referenceBranch: main
strict: true
retention: 5
commentMetrics: true
reportId: meta.criterion.benchmark

defaults:
  thresholds:
    "**": 0
    "functions_timing.data.*.avg": 20
    "functions_alloc.data.*.avg": 10
  arrayKeys:
    functions_timing.data: name
    functions_alloc.data: name
  include:
    - "functions_*.data.*.avg"
  ignore:
    - "functions_*.data.hotpath::*"

reports:
  sum/memory:
    thresholds:
      "functions_timing.data.hotpath_demo::sum_with_allocations.avg": 50
  sum/sqlite: {}
```

- Paths use `.` between segments. `*` matches one segment, `**` any number of segments, and `*` inside a segment matches any characters (`hotpath::*`). An array element matched through `arrayKeys` is named by its key value (`functions_timing.data.<name>.avg`).
- `defaults.thresholds`: maximum increase, in percent, allowed for numbers and measures. The last matching pattern wins; a number with no matching pattern uses `0`.
- `defaults.arrayKeys`: for each array path, the key used to match elements between the baseline and the current report. Elements without that key, or with a duplicate value, fail the comparison.
- `defaults.include`: when set, only values whose path matches one of these patterns are compared and listed in the comment. A missing or new object key, or keyed array element, is still reported when it could contain an included path. When empty (default), every value is tracked.
- `defaults.ignore`: paths that are never compared nor listed, even when they match `include`.
- `defaults.regressOnAdded`: objects and arrays that list failures: an entry the current report adds is a regression, an entry it no longer has (a fix) is an improvement. For example `failures` for a report `{ "failures": ["test a", "test b"] }`.
- `reports`: each key is a report-id prefix: `sum/memory` matches reports `sum/memory` and `sum/memory/...`, but not `sum/memoryx`. Its `thresholds`, `arrayKeys`, `include`, `ignore` and `regressOnAdded` are applied after `defaults`, from the broadest prefix to the most specific.
- `name` (required): identifies this config, so several workflows of the same repository can each use their own config. It separates the stored baselines and gives each config its own pull request comment, titled with this name. Letters, digits, `.`, `_` and `-` only. Changing it starts over without a baseline.
- `reportId`: path of the report id inside each JSON report (`meta.criterion.benchmark`). A report without a string or number at that path fails the collection. When omitted, the file name without its extension is used (`memory.json` → `memory`). Report ids must be unique within a run: collecting the same id twice fails.
- `referenceBranch`: Branch, or list of branch patterns (`*` matches any characters, as in `release/v*`), whose baselines are published on push. Each branch has its own baselines, and a pull request is compared with those of the branch it targets.
- `missingBaseline`: What a report without a baseline does on a pull request. `skip` (default): listed without a comparison; with no baseline at all, the comment only lists the collected values. `fail`: a regression. `empty`: compared with a copy of itself whose `regressOnAdded` entries are emptied, so every failure it lists counts as new and a report without failures passes.
- `retention`: Number of recent baselines to keep per reference branch. Older baselines are deleted when a new baseline is published.
- `strict`: When `true` (default), finalization fails if a prefix listed under `reports` was not collected, and a baseline report missing from the run is a regression. Set it to `false` to allow partial runs.
- `commentMetrics`: When `true` (default), the PR comment lists every number and measure of the collected reports. It is also posted when no baseline is available. Set it to `false` to disable it.

Baselines published by the previous Hotpath-only version are not supported: finalization fails on a pull request until a push to `referenceBranch` publishes a new baseline.

## Usage

The benchmark job can be a matrix. Each matrix run writes its JSON reports and collects them:

```yaml
permissions:
  contents: read
  issues: write
  pull-requests: write

jobs:
  benchmark:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - benchmark_id: sum/memory/with_allocations
            report_name: memory-with-allocations
          - benchmark_id: sum/memory/optimized
            report_name: memory-optimized
          - benchmark_id: sum/sqlite/line_by_line
            report_name: sql-line-by-line
          - benchmark_id: sum/sqlite/agregation_sql
            report_name: sql-agregation
    steps:
      - uses: actions/checkout@v7

      # Build and run this matrix benchmark.
      # Write its JSON reports to $RUNNER_TEMP.

      - name: Collect JSON reports
        uses: caido/action-drift-guard@v1
        with:
          mode: collect
          config: drift-guard.yml
          reports: |
            ${{ runner.temp }}/report1.json
            ${{ runner.temp }}/report2.json
          bucket: caido-benchmarks
        env:
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}

  compare:
    needs: benchmark
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - name: Compare or publish baseline
        uses: caido/action-drift-guard@v1
        with:
          mode: finalize
          config: drift-guard.yml
          bucket: caido-benchmarks
          github-token: ${{ secrets.GITHUB_TOKEN }}
        env:
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

The `compare` job depends on the complete benchmark matrix, so it will not publish a partial baseline if a benchmark job fails. The R2 credentials need permission to list, read, write, and delete objects in the bucket. The `GITHUB_TOKEN` needs `issues: write` (or `pull-requests: write`) to create or update a PR comment. For pull requests from forks, GitHub may restrict this token to read-only access.

### Test suites compared with the target branch

A suite that lists its failed cases, such as `{ "test_count": 120, "failures": [["/a.html", "subtest", "FAIL"]] }`, fails only on new failures, compared with the commit the pull request merges into:

```yaml
name: web-platform-tests
referenceBranch:
  - dev
  - release/v*
missingBaseline: empty
commentMetrics: false

defaults:
  regressOnAdded:
    - failures
  ignore:
    - test_count
```

```yaml
on:
  pull_request:
  push:
    branches: [dev, "release/v*"]

jobs:
  suite:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - run: ./run-suite --output "$RUNNER_TEMP/web-platform-tests.json"

      - uses: caido/action-drift-guard@v1
        with:
          mode: collect
          config: drift-guard.yml
          reports: ${{ runner.temp }}/web-platform-tests.json
          bucket: caido-correctness
          github-token: ${{ secrets.GITHUB_TOKEN }}
          baseline-command: ./run-suite --output "$DRIFT_GUARD_OUTPUT/web-platform-tests.json"
          harness: |
            run-suite
            tests
        env:
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}

  compare:
    needs: suite
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - uses: caido/action-drift-guard@v1
        with:
          mode: finalize
          config: drift-guard.yml
          bucket: caido-correctness
          github-token: ${{ secrets.GITHUB_TOKEN }}
        env:
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

Pushes publish the baseline of each commit, so most pull requests reuse it and run the suite once. The suite runs twice only when the target commit has no baseline yet, or when the pull request changes the harness.
