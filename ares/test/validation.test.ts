import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { EventBus } from "../src/core/events.js";
import { buildTask, type TaskSpec } from "../src/core/task.js";
import type { TestReport } from "../src/core/testing.js";
import { ValidationPipeline } from "../src/core/validation.js";

const bus = new EventBus();
const pipeline = new ValidationPipeline(bus);

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "ares-val-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function task(steps: TaskSpec["steps"], acceptance: TaskSpec["acceptance"] = []) {
  return buildTask({ title: "t", description: "d", steps, acceptance }, "t1");
}

const passingReport: TestReport = {
  command: "node --test x",
  cwd: "/tmp",
  exitCode: 0,
  signal: null,
  timedOut: false,
  passed: true,
  total: 3,
  passedCount: 3,
  failedCount: 0,
  skippedCount: 0,
  failures: [],
  durationMs: 12,
  stdout: "",
  stderr: "",
  format: "tap",
};

describe("ValidationPipeline criteria (all evaluated for real)", () => {
  it("file.exists", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "artifact.txt"), "real", "utf8");
    const t = task([{ id: "a", title: "A", kind: "implement" }], [
      { type: "file.exists", path: "artifact.txt" },
      { type: "file.exists", path: "missing.txt" },
    ]);
    t.steps.get("a")!.status = "completed";
    const v = await pipeline.run(t, { workspace: dir });
    const byType = v.results.filter((r) => r.criterion.type === "file.exists");
    assert.equal(byType[0].passed, true);
    assert.equal(byType[1].passed, false);
    assert.equal(v.approved, false);
    assert.match(v.summary, /missing\.txt/);
  });

  it("regex.inFile", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "code.js"), "function ok() { return 42; }\n", "utf8");
    const t = task([{ id: "a", title: "A", kind: "implement" }], [
      { type: "regex.inFile", path: "code.js", pattern: "function ok" },
      { type: "regex.inFile", path: "code.js", pattern: "doesNotExist\\d+" },
    ]);
    t.steps.get("a")!.status = "completed";
    const v = await pipeline.run(t, { workspace: dir });
    const crits = v.results.filter((r) => r.criterion.type === "regex.inFile");
    assert.equal(crits[0].passed, true);
    assert.equal(crits[1].passed, false);
  });

  it("command.exit0 runs a real command", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "implement" }], [
      { type: "command.exit0", command: `node -e "process.exit(0)"` },
      { type: "command.exit0", command: `node -e "process.exit(7)"` },
    ]);
    t.steps.get("a")!.status = "completed";
    const v = await pipeline.run(t, { workspace: dir, timeoutMs: 10_000 });
    const crits = v.results.filter((r) => r.criterion.type === "command.exit0");
    assert.equal(crits[0].passed, true);
    assert.equal(crits[1].passed, false);
    assert.match(crits[1].detail, /code 7/);
  });

  it("test.pass consumes the latest real report", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "test" }], [{ type: "test.pass" }]);
    t.steps.get("a")!.status = "completed";
    const ok = await pipeline.run(t, { workspace: dir, testReport: passingReport });
    assert.equal(ok.approved, true);

    const bad = await pipeline.run(t, {
      workspace: dir,
      testReport: { ...passingReport, passed: false, passedCount: 1, failedCount: 2 },
    });
    assert.equal(bad.approved, false);
  });

  it("auto-adds a test.pass gate whenever a test report exists", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "test" }]); // no acceptance criteria
    t.steps.get("a")!.status = "completed";
    const withReport = await pipeline.run(t, { workspace: dir, testReport: passingReport });
    assert.ok(withReport.results.some((r) => r.criterion.type === "test.pass"));
    assert.equal(withReport.approved, true);

    const failing = await pipeline.run(t, {
      workspace: dir,
      testReport: { ...passingReport, passed: false, failedCount: 1, passedCount: 2 },
    });
    assert.equal(failing.approved, false, "a failing test report must block approval");
  });

  it("review.approved fails closed without a verdict", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "review" }], [{ type: "review.approved" }]);
    t.steps.get("a")!.status = "completed";
    const pending = await pipeline.run(t, { workspace: dir });
    assert.equal(pending.approved, false);
    assert.match(pending.summary, /has not issued a verdict/);

    const approved = await pipeline.run(t, { workspace: dir, reviewApproved: true });
    assert.equal(approved.approved, true);

    const rejected = await pipeline.run(t, {
      workspace: dir,
      reviewApproved: false,
      reviewNotes: "tests flaky",
    });
    assert.equal(rejected.approved, false);
  });

  it("structural check requires all hard steps completed", async () => {
    const dir = scratch();
    const t = task([
      { id: "a", title: "A", kind: "implement" },
      { id: "b", title: "B", kind: "test", allowFailure: true },
    ]);
    t.steps.get("a")!.status = "completed";
    t.steps.get("b")!.status = "failed";
    // allowFailure steps are excluded from the structural requirement.
    const v = await pipeline.run(t, { workspace: dir });
    const structural = v.results[0];
    assert.equal(structural.passed, true);

    t.steps.get("a")!.status = "pending";
    const v2 = await pipeline.run(t, { workspace: dir });
    assert.equal(v2.results[0].passed, false);
    assert.match(v2.results[0].detail, /a\(pending\)/);
  });

  it("minStepsCompleted counts real completions", async () => {
    const dir = scratch();
    const t = task(
      [
        { id: "a", title: "A", kind: "implement" },
        { id: "b", title: "B", kind: "implement" },
      ],
      [{ type: "minStepsCompleted", min: 2 }],
    );
    t.steps.get("a")!.status = "completed";
    const v1 = await pipeline.run(t, { workspace: dir });
    assert.equal(v1.results.at(-1)!.passed, false);
    t.steps.get("b")!.status = "completed";
    const v2 = await pipeline.run(t, { workspace: dir });
    assert.equal(v2.results.at(-1)!.passed, true);
    assert.equal(v2.approved, true);
  });

  it("fails closed on an unknown criterion type", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "implement" }]);
    t.steps.get("a")!.status = "completed";
    t.spec.acceptance = [{ type: "made.up.criterion" } as never];
    const v = await pipeline.run(t, { workspace: dir });
    assert.equal(v.approved, false);
    assert.match(v.summary, /unknown criterion type/);
  });

  it("emits criterion-level events for the live log", async () => {
    const dir = scratch();
    const t = task([{ id: "a", title: "A", kind: "implement" }], [
      { type: "file.exists", path: "nope" },
    ]);
    t.steps.get("a")!.status = "completed";
    bus.history(); // snapshot marker
    await pipeline.run(t, { workspace: dir });
    const events = bus.history().filter((e) => e.type === "validation.criterion");
    assert.ok(events.length >= 1);
    assert.ok(events.some((e) => e.message.startsWith("FAIL")));
    assert.ok(bus.history().some((e) => e.type === "validation.failed"));
  });
});
