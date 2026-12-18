import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addSteps,
  buildTask,
  depsSatisfied,
  progress,
  readySteps,
  TaskSpecError,
  type TaskSpec,
} from "../src/core/task.js";

const baseSpec = (steps: TaskSpec["steps"]): TaskSpec => ({
  title: "t",
  description: "d",
  steps,
});

describe("buildTask", () => {
  it("builds a valid DAG with topological order", () => {
    const task = buildTask(
      baseSpec([
        { id: "a", title: "A", kind: "implement" },
        { id: "b", title: "B", kind: "test", deps: ["a"] },
        { id: "c", title: "C", kind: "review", deps: ["a", "b"] },
      ]),
      "t1",
    );
    assert.equal(task.steps.size, 3);
    assert.deepEqual([...task.order].sort(), ["a", "b", "c"]);
    assert.ok(task.order.indexOf("a") < task.order.indexOf("b"));
    assert.ok(task.order.indexOf("b") < task.order.indexOf("c"));
  });

  it("rejects unknown dependencies", () => {
    assert.throws(
      () => buildTask(baseSpec([{ id: "a", title: "A", kind: "implement", deps: ["ghost"] }]), "t"),
      TaskSpecError,
    );
  });

  it("rejects duplicate step ids", () => {
    assert.throws(
      () =>
        buildTask(
          baseSpec([
            { id: "a", title: "A", kind: "implement" },
            { id: "a", title: "A2", kind: "test" },
          ]),
          "t",
        ),
      /duplicate step id/,
    );
  });

  it("rejects self-dependency and cycles", () => {
    assert.throws(
      () => buildTask(baseSpec([{ id: "a", title: "A", kind: "implement", deps: ["a"] }]), "t"),
      /depends on itself/,
    );
    assert.throws(
      () =>
        buildTask(
          baseSpec([
            { id: "a", title: "A", kind: "implement", deps: ["b"] },
            { id: "b", title: "B", kind: "test", deps: ["a"] },
          ]),
          "t",
        ),
      /cycle/,
    );
  });

  it("rejects empty steps and bad ids", () => {
    assert.throws(() => buildTask(baseSpec([]), "t"), /non-empty/);
    assert.throws(
      () => buildTask(baseSpec([{ id: "bad id!", title: "x", kind: "plan" }]), "t"),
      /invalid step id/,
    );
  });
});

describe("readySteps / depsSatisfied", () => {
  const task = buildTask(
    baseSpec([
      { id: "a", title: "A", kind: "implement" },
      { id: "b", title: "B", kind: "implement" },
      { id: "c", title: "C", kind: "test", deps: ["a"] },
      { id: "d", title: "D", kind: "review", deps: ["a", "b", "c"] },
    ]),
    "t",
  );

  it("releases roots first", () => {
    assert.deepEqual(
      readySteps(task).map((s) => s.id),
      ["a", "b"],
    );
  });

  it("unblocks dependents as dependencies complete", () => {
    task.steps.get("a")!.status = "completed";
    assert.deepEqual(
      readySteps(task).map((s) => s.id),
      ["b", "c"],
    );
    assert.ok(depsSatisfied(task, "c"));
    assert.ok(!depsSatisfied(task, "d"));
    task.steps.get("b")!.status = "completed";
    task.steps.get("c")!.status = "completed";
    assert.deepEqual(
      readySteps(task).map((s) => s.id),
      ["d"],
    );
  });

  it("treats allowFailure failures as satisfied dependencies", () => {
    const t2 = buildTask(
      baseSpec([
        { id: "x", title: "X", kind: "test", allowFailure: true },
        { id: "y", title: "Y", kind: "review", deps: ["x"] },
      ]),
      "t2",
    );
    t2.steps.get("x")!.status = "failed";
    assert.ok(depsSatisfied(t2, "y"));
    assert.deepEqual(
      readySteps(t2).map((s) => s.id),
      ["y"],
    );
  });
});

describe("addSteps (dynamic DAG extension)", () => {
  it("appends steps and recomputes a valid topological order", () => {
    const task = buildTask(
      baseSpec([
        { id: "a", title: "A", kind: "implement" },
        { id: "t", title: "T", kind: "test", deps: ["a"], allowFailure: true },
      ]),
      "t",
    );
    task.steps.get("a")!.status = "completed";
    task.steps.get("t")!.status = "failed";

    addSteps(task, [
      { id: "fix-1", title: "fix", kind: "fix", deps: ["t"] },
      { id: "retest-1", title: "retest", kind: "test", deps: ["fix-1"] },
    ]);

    assert.equal(task.steps.size, 4);
    assert.ok(task.order.indexOf("fix-1") < task.order.indexOf("retest-1"));
    assert.deepEqual(
      readySteps(task).map((s) => s.id),
      ["fix-1"],
    );
  });

  it("rejects duplicate ids and unknown deps", () => {
    const task = buildTask(baseSpec([{ id: "a", title: "A", kind: "implement" }]), "t");
    assert.throws(() => addSteps(task, [{ id: "a", title: "dup", kind: "test" }]), /duplicate/);
    assert.throws(
      () => addSteps(task, [{ id: "z", title: "Z", kind: "test", deps: ["nope"] }]),
      /unknown step/,
    );
  });

  it("rejects cycles introduced by batch deps", () => {
    const task = buildTask(baseSpec([{ id: "a", title: "A", kind: "implement" }]), "t");
    assert.throws(
      () =>
        addSteps(task, [
          { id: "b", title: "B", kind: "test", deps: ["c"] },
          { id: "c", title: "C", kind: "fix", deps: ["b"] },
        ]),
      /cycle/,
    );
  });
});

describe("progress", () => {
  it("counts completed and running steps", () => {
    const task = buildTask(
      baseSpec([
        { id: "a", title: "A", kind: "implement" },
        { id: "b", title: "B", kind: "test" },
      ]),
      "t",
    );
    task.steps.get("a")!.status = "completed";
    task.steps.get("b")!.status = "running";
    assert.deepEqual(progress(task), { done: 1, total: 2, running: 1 });
  });
});
