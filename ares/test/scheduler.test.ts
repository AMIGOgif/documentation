import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventBus } from "../src/core/events.js";
import { Scheduler, type StepHandler } from "../src/core/scheduler.js";
import { buildTask, TaskSpecError, type TaskSpec } from "../src/core/task.js";

const spec = (steps: TaskSpec["steps"], extra: Partial<TaskSpec> = {}): TaskSpec => ({
  title: "sched",
  description: "d",
  steps,
  ...extra,
});

function newScheduler(concurrency = 4) {
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, concurrency });
  return { bus, scheduler };
}

describe("Scheduler", () => {
  it("executes a dependency chain in order", async () => {
    const { bus, scheduler } = newScheduler();
    const order: string[] = [];
    scheduler.setHandler(async (step) => {
      order.push(step.id);
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec([
        { id: "a", title: "A", kind: "implement" },
        { id: "b", title: "B", kind: "test", deps: ["a"] },
        { id: "c", title: "C", kind: "review", deps: ["b"] },
      ]),
      "t",
    );
    const done = await scheduler.run(task);
    assert.equal(done.status, "completed");
    assert.deepEqual(order, ["a", "b", "c"]);
  });

  it("respects priority among ready steps", async () => {
    const { scheduler } = newScheduler(1);
    const order: string[] = [];
    scheduler.setHandler(async (step) => {
      order.push(step.id);
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec([
        { id: "low", title: "low", kind: "implement", priority: 1 },
        { id: "high", title: "high", kind: "implement", priority: 100 },
        { id: "mid", title: "mid", kind: "implement", priority: 50 },
      ]),
      "t",
    );
    await scheduler.run(task);
    assert.deepEqual(order, ["high", "mid", "low"]);
  });

  it("runs independent steps concurrently (bounded by concurrency)", async () => {
    const { scheduler } = newScheduler(2);
    let maxParallel = 0;
    let active = 0;
    scheduler.setHandler(async () => {
      active += 1;
      maxParallel = Math.max(maxParallel, active);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec(
        Array.from({ length: 6 }, (_, i) => ({
          id: `s${i}`,
          title: `S${i}`,
          kind: "implement" as const,
        })),
      ),
      "t",
    );
    const done = await scheduler.run(task);
    assert.equal(done.status, "completed");
    assert.ok(maxParallel <= 2, `expected <=2 parallel, saw ${maxParallel}`);
    assert.ok(maxParallel >= 2, `expected actual concurrency, saw ${maxParallel}`);
  });

  it("retries failed steps up to maxAttempts then fails", async () => {
    const { bus, scheduler } = newScheduler();
    let calls = 0;
    scheduler.setHandler(async () => {
      calls += 1;
      if (calls < 3) return { status: "failed", summary: `attempt ${calls} failed` };
      return { status: "completed", summary: "third time lucky" };
    });
    const task = buildTask(
      spec([{ id: "flaky", title: "flaky", kind: "test", maxAttempts: 3 }]),
      "t",
    );
    const done = await scheduler.run(task);
    assert.equal(done.status, "completed");
    assert.equal(calls, 3);
    const retries = bus.history().filter((e) => e.type === "step.retrying");
    assert.equal(retries.length, 2);
  });

  it("fails permanently after exhausting attempts and skips dependents", async () => {
    const { bus, scheduler } = newScheduler();
    let calls = 0;
    scheduler.setHandler(async (step) => {
      if (step.id === "bad") {
        calls += 1;
        return { status: "failed", summary: "always broken" };
      }
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec([
        { id: "bad", title: "bad", kind: "implement", maxAttempts: 2 },
        { id: "after", title: "after", kind: "test", deps: ["bad"] },
      ]),
      "t",
    );
    const done = await scheduler.run(task);
    assert.equal(done.status, "failed");
    assert.equal(calls, 2);
    assert.equal(task.steps.get("after")!.status, "skipped");
    assert.ok(bus.history().some((e) => e.type === "step.skipped"));
  });

  it("continues past allowFailure failures (dependents still run)", async () => {
    const { scheduler } = newScheduler();
    const ran: string[] = [];
    scheduler.setHandler(async (step) => {
      ran.push(step.id);
      if (step.id === "soft") return { status: "failed", summary: "soft fail" };
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec([
        { id: "soft", title: "soft", kind: "test", allowFailure: true },
        { id: "next", title: "next", kind: "review", deps: ["soft"] },
      ]),
      "t",
    );
    const done = await scheduler.run(task);
    assert.deepEqual(ran, ["soft", "next"]);
    // A soft failure alone does not fail the task (validation decides later).
    assert.equal(done.status, "completed");
    assert.equal(task.steps.get("soft")!.status, "failed");
  });

  it("stop() prevents new steps and resume() continues the task", async () => {
    const { scheduler } = newScheduler(1);
    const ran: string[] = [];
    let stoppedOnce = false;
    scheduler.setHandler(async (step) => {
      ran.push(step.id);
      if (step.id === "s1" && !stoppedOnce) {
        stoppedOnce = true;
        scheduler.stop("test stop");
      }
      await new Promise((r) => setTimeout(r, 5));
      return { status: "completed", summary: "ok" };
    });
    const task = buildTask(
      spec([
        { id: "s1", title: "one", kind: "implement" },
        { id: "s2", title: "two", kind: "implement" },
        { id: "s3", title: "three", kind: "implement" },
      ]),
      "t",
    );
    const stopped = await scheduler.run(task);
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(ran, ["s1"]);
    assert.equal(task.steps.get("s2")!.status, "pending");

    // Resume: the interrupted step runs again, then the rest complete.
    scheduler.resume();
    const done = await scheduler.run(task);
    assert.equal(done.status, "completed");
    assert.deepEqual(ran, ["s1", "s1", "s2", "s3"]);
    assert.equal(task.steps.get("s1")!.status, "completed");
  });

  it("aborts a running step when stopped mid-flight", async () => {
    const { scheduler } = newScheduler(1);
    let sawAbort = false;
    scheduler.setHandler(
      async (_step, _task, signal) =>
        await new Promise((resolve) => {
          const t = setTimeout(() => resolve({ status: "completed" as const, summary: "done" }), 200);
          signal.addEventListener("abort", () => {
            sawAbort = true;
            clearTimeout(t);
            resolve({ status: "failed" as const, summary: "aborted" });
          });
        }),
    );
    const task = buildTask(spec([{ id: "slow", title: "slow", kind: "implement" }]), "t");
    setTimeout(() => scheduler.stop("now"), 20);
    const done = await scheduler.run(task);
    assert.ok(sawAbort, "abort signal must reach the handler");
    assert.equal(done.status, "stopped");
    assert.equal(task.steps.get("slow")!.status, "pending");
  });
});

describe("buildTask error type", () => {
  it("exports TaskSpecError", () => {
    assert.ok(TaskSpecError.prototype instanceof Error);
    const err = new TaskSpecError("x");
    assert.equal(err.name, "TaskSpecError");
  });
});
