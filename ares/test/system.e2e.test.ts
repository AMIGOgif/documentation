/**
 * End-to-end integration tests for the ARES system.
 *
 * These run the REAL pipeline: agents in separate mailboxes, real child
 * processes for tests, real file writes, real validation gates. No mocks of
 * the orchestration layer — only temp directories are substituted.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { TaskSpec } from "../src/core/task.js";
import { AresSystem, type AresConfig } from "../src/system.js";

const cleanup: Array<() => void> = [];
after(() => {
  for (const fn of cleanup.reverse()) {
    try {
      fn();
    } catch { /* best effort */ }
  }
});

function newSystem(config: AresConfig = {}): { system: AresSystem; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "ares-e2e-"));
  const system = AresSystem.create({
    dataDir: join(dir, "data"),
    workspace: join(dir, "ws"),
    logConsole: false,
    approvalTimeoutMs: 5_000,
    ...config,
  });
  cleanup.push(() => {
    void system.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { system, dir };
}

const MATH_TEST = `"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { add, factorial } = require("./math.js");

test("add sums two numbers", () => { assert.equal(add(2, 3), 5); });
test("factorial of 5 is 120", () => { assert.equal(factorial(5), 120); });
`;

function mathTask(): TaskSpec {
  return {
    title: "Build math library",
    description: "Implement a small math library with tests and review.",
    steps: [
      {
        id: "impl",
        title: "Implement math.js",
        kind: "implement",
        payload: {
          spec: {
            module: "math",
            out: "math.js",
            functions: [
              { name: "add", params: ["a", "b"], returns: "a + b" },
              { name: "factorial", params: ["n"], returns: "n <= 1 ? 1 : n * factorial(n - 1)" },
            ],
          },
        },
      },
      {
        id: "tests",
        title: "Write test suite",
        kind: "implement",
        payload: { files: [{ path: "math.test.js", content: MATH_TEST }] },
      },
      {
        id: "test",
        title: "Run tests",
        kind: "test",
        deps: ["impl", "tests"],
        payload: { command: "node --test --test-reporter=tap math.test.js" },
      },
      { id: "report", title: "Assemble report", kind: "report", deps: ["test"] },
      { id: "review", title: "Review & validate", kind: "review", deps: ["report", "test"] },
    ],
    acceptance: [
      { type: "file.exists", path: "math.js" },
      { type: "test.pass" },
      { type: "review.approved" },
    ],
  };
}

describe("ARES end-to-end", () => {
  it("A: happy path — plan-less task executes, validates and produces an approved report", async () => {
    const { system, dir } = newSystem();
    const outcome = await system.submitAndRun(mathTask());

    assert.equal(outcome.status, "completed", outcome.error ?? "");
    assert.equal(outcome.verdict?.approved, true);

    // Real artifacts exist with real content.
    const ws = join(dir, "ws");
    assert.ok(existsSync(join(ws, "math.js")));
    const generated = readFileSync(join(ws, "math.js"), "utf8");
    assert.match(generated, /return \(a \+ b\)/);

    // The report is real, documents the run and carries the final verdict.
    assert.ok(existsSync(join(ws, "ARES_REPORT.md")));
    const report = readFileSync(join(ws, "ARES_REPORT.md"), "utf8");
    assert.match(report, /APPROVED/);
    assert.match(report, /math\.js/);
    assert.match(report, /Validation criteria/);
    assert.match(report, /2\/2 tests passed|2 tests passed|passedCount|2\/2/);

    // Every step completed and was assigned to a real agent.
    const task = system.getTask(outcome.taskId)!;
    for (const step of task.steps.values()) {
      assert.equal(step.status, "completed", `step ${step.id} → ${step.error ?? ""}`);
      assert.ok(step.assignedTo, `step ${step.id} has no agent`);
    }

    // Events prove the pipeline actually ran.
    const types = system.bus.history().map((e) => e.type);
    assert.ok(types.includes("task.started"));
    assert.ok(types.includes("step.completed"));
    assert.ok(types.includes("test.finished"));
    assert.ok(types.includes("validation.passed"));
    assert.ok(types.includes("task.completed"));
    assert.ok(types.includes("task.report"));

    // Memory holds decisions/results/verdicts.
    const mem = system.memory.list({ taskId: outcome.taskId });
    assert.ok(mem.some((m) => m.kind === "decision"));
    assert.ok(mem.some((m) => m.kind === "result"));
    assert.ok(mem.some((m) => m.kind === "verdict"));
  });

  it("B: automatic test→fix→retest loop repairs a real bug and then approves", async () => {
    const { system, dir } = newSystem();
    const ws = join(dir, "ws");

    // The author's library has a real typo: exports `addd` which is undefined.
    const buggyLib = "function add(a, b) { return a + b; }\nmodule.exports = { addd };\n";
    const libTest = `"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { add } = require("./calc.js");
test("add works", () => { assert.equal(add(2, 3), 5); });
`;

    const outcome = await system.submitAndRun({
      title: "Repair calculator",
      description: "Fix the broken calculator module.",
      steps: [
        { id: "impl", title: "Write calc.js", kind: "implement", payload: { files: [{ path: "calc.js", content: buggyLib }] } },
        { id: "tests", title: "Write tests", kind: "implement", payload: { files: [{ path: "calc.test.js", content: libTest }] } },
        { id: "test", title: "Run tests", kind: "test", deps: ["impl", "tests"], payload: { command: "node --test --test-reporter=tap calc.test.js" } },
        { id: "report", title: "Report", kind: "report", deps: ["test"] },
        { id: "review", title: "Review", kind: "review", deps: ["report", "test"] },
      ],
      acceptance: [{ type: "file.exists", path: "calc.js" }, { type: "test.pass" }, { type: "review.approved" }],
      maxFixRounds: 3,
    });

    // The loop must have really happened.
    const task = system.getTask(outcome.taskId)!;
    assert.ok(task.steps.has("fix-r1"), "fix round 1 step was scheduled");
    assert.ok(task.steps.has("retest-r1"), "retest step was scheduled");
    assert.equal(task.steps.get("fix-r1")!.status, "completed");
    assert.equal(task.steps.get("retest-r1")!.status, "completed");

    const types = system.bus.history().map((e) => e.type);
    assert.ok(types.includes("fix.proposed"), "fix.proposed event emitted");
    assert.ok(types.includes("fix.applied"), "fix.applied event emitted");
    assert.ok(types.includes("agent.message"), "QA → debugger bug message exchanged");

    // The bug is genuinely gone from the source.
    const fixed = readFileSync(join(ws, "calc.js"), "utf8");
    assert.match(fixed, /module\.exports = \{ add \}/);
    assert.ok(!/\baddd\b/.test(fixed), "typo removed");

    assert.equal(outcome.status, "completed", outcome.error ?? "");
    assert.equal(outcome.verdict?.approved, true);
  });

  it("C1: sensitive step waits for human approval and proceeds when approved", async () => {
    const { system } = newSystem({ approvalTimeoutMs: 10_000 });

    const spec: TaskSpec = {
      title: "Sensitive operation with approval",
      description: "Run a gated step.",
      steps: [
        {
          id: "gated",
          title: "Write production config",
          kind: "implement",
          sensitive: true,
          payload: { files: [{ path: "config.json", content: '{"env":"production"}' }] },
        },
        { id: "review", title: "Review", kind: "review", deps: ["gated"] },
      ],
      acceptance: [{ type: "file.exists", path: "config.json" }],
    };
    const id = system.submit(spec);

    // Approve as soon as the request appears (simulates the dashboard click).
    const approver = setInterval(() => {
      for (const req of system.approvals.pendingRequests()) {
        system.approvals.decide(req.id, "approved", "test-human", "reviewed by operator");
      }
    }, 20);

    try {
      const outcome = await system.run(id);
      assert.equal(outcome.status, "completed", outcome.error ?? "");
      assert.equal(outcome.verdict?.approved, true);
    } finally {
      clearInterval(approver);
    }

    const records = system.approvals.allRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].status, "approved");
    assert.equal(records[0].decidedBy, "test-human");
    assert.ok(system.bus.history().some((e) => e.type === "approval.requested"));
    assert.ok(system.bus.history().some((e) => e.type === "approval.decided"));
  });

  it("C2: FAIL-CLOSED — an unanswered sensitive step is denied and the task fails", async () => {
    const { system } = newSystem({ approvalTimeoutMs: 80 });
    const outcome = await system.submitAndRun({
      title: "Unattended sensitive operation",
      description: "Nobody will approve this.",
      steps: [
        {
          id: "gated",
          title: "External action",
          kind: "implement",
          sensitive: true,
          payload: { files: [{ path: "x.txt", content: "nope" }] },
        },
        { id: "review", title: "Review", kind: "review", deps: ["gated"] },
      ],
      acceptance: [{ type: "file.exists", path: "x.txt" }],
    });

    assert.equal(outcome.status, "failed");
    assert.equal(outcome.verdict?.approved, false);
    assert.match(outcome.error ?? "", /denied|rejected|failed/i);
    const task = system.getTask(outcome.taskId)!;
    assert.equal(task.steps.get("gated")!.status, "failed");
    assert.match(task.steps.get("gated")!.error ?? "", /denied/);
    assert.ok(!existsSync(join(system.workspace, "x.txt")), "denied step wrote nothing");
  });

  it("D: plan step decomposes a large description into a dynamic DAG that executes", async () => {
    const { system, dir } = newSystem();
    const ws = join(dir, "ws");

    const statsTest = `"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mean } = require("./stats.js");
test("mean of [1,2,3] is 2", () => { assert.equal(mean([1, 2, 3]), 2); });
test("mean of [] is 0", () => { assert.equal(mean([]), 0); });
`;
    const specJson = JSON.stringify({
      module: "stats",
      out: "stats.js",
      functions: [
        {
          name: "mean",
          params: ["xs"],
          returns: "xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length",
        },
      ],
    });
    const filesJson = JSON.stringify({ files: [{ path: "stats.test.js", content: statsTest }] });

    const description = [
      "Build the stats module from the specifications below.",
      "- implement the stats module from the JSON spec below",
      "- write the automated test suite for it",
      "test command: node --test --test-reporter=tap stats.test.js",
      "",
      "```json",
      specJson,
      "```",
      "",
      "```json",
      filesJson,
      "```",
    ].join("\n");

    const outcome = await system.submitAndRun({
      title: "Stats module (decomposed by architect)",
      description,
      steps: [{ id: "plan", title: "Decompose task", kind: "plan" }],
      acceptance: [
        { type: "file.exists", path: "stats.js" },
        { type: "test.pass" },
        { type: "review.approved" },
      ],
    });

    const task = system.getTask(outcome.taskId)!;
    // The architect really extended the DAG.
    assert.ok(task.steps.size > 1, "plan step must add child steps");
    const kinds = [...task.steps.values()].map((s) => s.spec.kind);
    assert.ok(kinds.includes("implement"));
    assert.ok(kinds.includes("test"));
    assert.ok(kinds.includes("review"));
    assert.ok(kinds.includes("report"));
    assert.ok(
      system.bus.history().some((e) => e.type === "task.step.dag" && e.message.includes("extended")),
      "DAG extension event emitted",
    );

    assert.equal(outcome.status, "completed", outcome.error ?? "");
    assert.equal(outcome.verdict?.approved, true);
    assert.ok(existsSync(join(ws, "stats.js")));

    // Root steps waited for the plan phase.
    for (const step of task.steps.values()) {
      if (step.spec.kind === "implement") {
        assert.deepEqual(step.spec.deps, ["plan"]);
      }
    }
  });

  it("E: validation BLOCKS a failing task — no false success, report says NOT APPROVED", async () => {
    const { system, dir } = newSystem();
    const ws = join(dir, "ws");

    // Library is wrong on purpose and no fix rounds are allowed.
    const wrongLib = "function add(a, b) { return a - b; }\nmodule.exports = { add };\n";
    const outcome = await system.submitAndRun({
      title: "Failing task (must not be approved)",
      description: "This task's tests fail.",
      steps: [
        { id: "impl", title: "Wrong impl", kind: "implement", payload: { files: [{ path: "wrong.js", content: wrongLib }] } },
        { id: "tests", title: "Tests", kind: "implement", payload: { files: [{ path: "wrong.test.js", content: MATH_TEST.replace(/math\.js/g, "wrong.js").replace(/add\(2, 3\), 5/, "add(2, 3), 5") }] } },
        { id: "test", title: "Run", kind: "test", deps: ["impl", "tests"], payload: { command: "node --test --test-reporter=tap wrong.test.js" } },
        { id: "report", title: "Report", kind: "report", deps: ["test"] },
        { id: "review", title: "Review", kind: "review", deps: ["report", "test"] },
      ],
      acceptance: [{ type: "test.pass" }, { type: "review.approved" }],
      maxFixRounds: 0,
    });

    assert.equal(outcome.status, "failed", "failing tests must fail the task");
    assert.equal(outcome.verdict?.approved, false);
    assert.match(outcome.verdict?.summary ?? "", /FAIL|failed|rejected/i);

    // The report exists and HONESTLY says not approved.
    const report = readFileSync(join(ws, "ARES_REPORT.md"), "utf8");
    assert.match(report, /NOT APPROVED/);
    assert.match(report, /FAIL/);

    // Reviewer really rejected and discussed it with peers.
    const types = system.bus.history().map((e) => e.type);
    assert.ok(types.includes("review.verdict") || system.memory.list().some((m) => m.kind === "verdict"));
    const messages = system.bus.history().filter((e) => e.type === "agent.message");
    assert.ok(messages.length > 0, "agents exchanged messages");

    // Nothing was silently marked green.
    const task = system.getTask(outcome.taskId)!;
    assert.notEqual(task.steps.get("test")!.status, "completed");
  });

  it("F: stop() halts the pipeline and resume() completes it", async () => {
    const { system } = newSystem();
    const spec = mathTask();
    spec.steps = spec.steps.filter((s) => s.id !== "review" && s.id !== "report");
    spec.acceptance = [{ type: "file.exists", path: "math.js" }];
    const id = system.submit(spec);

    // Stop while the task is queued/running.
    system.stop("operator requested pause");
    const stopped = await system.run(id);
    assert.equal(stopped.status, "stopped");

    // Resume → full completion.
    const resumed = await system.resume(id);
    assert.equal(resumed.status, "completed", resumed.error ?? "");
    assert.equal(resumed.verdict?.approved, true);
    assert.ok(system.bus.history().some((e) => e.type === "system.stopped"));
    assert.ok(system.bus.history().some((e) => e.type === "system.resumed"));
  });
});
