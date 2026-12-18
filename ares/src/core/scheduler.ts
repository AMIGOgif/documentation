/**
 * Priority scheduler / DAG executor.
 *
 * Releases steps whose dependencies completed, ordered by (priority desc,
 * release order asc), and runs them through a bounded concurrency pool.
 *
 * Failure policy:
 *   - a step failure is retried up to `maxAttempts` (event `step.retrying`),
 *   - then the step is marked failed and the task fails — unless the step
 *     declares `allowFailure`,
 *   - `stop()` aborts running steps (AbortController) and prevents new ones;
 *     `resume()` re-opens the gate. This backs the Dashboard "stop & review"
 *     requirement.
 *
 * The executor is deliberately agnostic of *what* a step does: the handler
 * (wired by the orchestrator to agents) receives an AbortSignal and returns a
 * StepResult. That keeps this module small and fully unit-testable.
 */
import type { EventBus } from "./events.js";
import type { StepResult, StepState, TaskState } from "./task.js";
import { readySteps } from "./task.js";

export type StepHandler = (
  step: StepState,
  task: TaskState,
  signal: AbortSignal,
) => Promise<StepResult>;

export interface SchedulerOptions {
  bus: EventBus;
  /** Max concurrently running steps. Default 4. */
  concurrency?: number;
}

interface RunningEntry {
  controller: AbortController;
  promise: Promise<void>;
}

export class Scheduler {
  private readonly bus: EventBus;
  private readonly concurrency: number;
  private handler: StepHandler | null = null;
  private readonly running = new Map<string, RunningEntry>();
  private stopped = false;
  private pumpScheduled = false;

  constructor(options: SchedulerOptions) {
    this.bus = options.bus;
    this.concurrency = options.concurrency ?? 4;
  }

  setHandler(handler: StepHandler): void {
    this.handler = handler;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Run a task to completion (all steps terminal). Returns the final task state.
   * Rejects if the handler throws for a non-retryable reason.
   */
  async run(task: TaskState): Promise<TaskState> {
    if (!this.handler) throw new Error("scheduler: no step handler installed");
    task.status = "running";
    task.startedAt = task.startedAt ?? new Date().toISOString();
    this.bus.emit("task.started", `task started: ${task.spec.title}`, {
      taskId: task.id,
      data: { steps: task.steps.size },
    });

    await new Promise<void>((resolve) => {
      this.onSettled = resolve;
      this.pump(task);
    });

    const failed = [...task.steps.values()].filter((s) => s.status === "failed");
    const unfinished = [...task.steps.values()].filter(
      (s) => s.status === "pending" || s.status === "ready" || s.status === "running",
    );

    if (this.stopped && unfinished.length > 0) {
      task.status = "stopped";
      task.error = `stopped with ${unfinished.length} unfinished step(s)`;
      this.bus.emit("system.stopped", task.error, { level: "warn", taskId: task.id });
    } else if (failed.length > 0 && !failed.every((s) => s.spec.allowFailure)) {
      task.status = "failed";
      task.error = failed.map((s) => `${s.id}: ${s.error ?? "failed"}`).join("; ");
    } else {
      task.status = "completed";
    }
    task.finishedAt = new Date().toISOString();
    return task;
  }

  /** Prevent new steps from starting and abort running ones. */
  stop(reason = "operator request"): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const entry of this.running.values()) entry.controller.abort(reason);
    this.bus.emit("system.stopped", `scheduler stopped: ${reason}`, { level: "warn" });
  }

  /** Allow previously stopped tasks to continue. */
  resume(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.bus.emit("system.resumed", "scheduler resumed", { level: "info" });
  }

  /** Re-open a stopped/failed task's unfinished steps (used after approval / resume). */
  reopenPending(task: TaskState): void {
    for (const step of task.steps.values()) {
      if (step.status === "failed" || step.status === "skipped") {
        step.status = "pending";
        step.error = undefined;
        step.attempts = 0;
        step.startedAt = undefined;
        step.finishedAt = undefined;
        this.bus.emit("step.reopened", `step re-opened: ${step.spec.title}`, {
          taskId: task.id,
          stepId: step.id,
        });
      }
    }
  }

  runningStepIds(): string[] {
    return [...this.running.keys()];
  }

  /** Transitively skip steps whose hard dependency failed (keeps the DAG terminal). */
  private skipDependents(task: TaskState, failedId: string): void {
    const stack = [failedId];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const step of task.steps.values()) {
        if (step.status !== "pending" && step.status !== "ready") continue;
        if ((step.spec.deps ?? []).includes(current)) {
          step.status = "skipped";
          step.finishedAt = new Date().toISOString();
          step.error = `skipped: dependency "${current}" failed`;
          this.bus.emit("step.skipped", `step skipped (dependency failed): ${step.spec.title}`, {
            level: "warn",
            taskId: task.id,
            stepId: step.id,
          });
          stack.push(step.id);
        }
      }
    }
  }

  // ---- internals ----------------------------------------------------------

  private onSettled: (() => void) | null = null;

  private pump(task: TaskState): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pumpNow(task);
    });
  }

  private pumpNow(task: TaskState): void {
    if (task.status !== "running") return;

    if (!this.stopped) {
      const ready = readySteps(task)
        .sort(
          (a, b) =>
            (b.spec.priority ?? 0) - (a.spec.priority ?? 0) ||
            a.spec.deps!.length - b.spec.deps!.length,
        )
        .filter((s) => !this.running.has(s.id));

      for (const step of ready) {
        if (this.running.size >= this.concurrency) break;
        this.startStep(task, step);
      }
    }

    const terminal =
      this.running.size === 0 &&
      [...task.steps.values()].every(
        (s) =>
          s.status === "completed" ||
          s.status === "failed" ||
          s.status === "skipped" ||
          // stopped tasks keep pending steps; settle anyway
          (this.stopped && (s.status === "pending" || s.status === "ready")),
      );

    if (terminal && this.onSettled) {
      const done = this.onSettled;
      this.onSettled = null;
      done();
    }
  }

  private startStep(task: TaskState, step: StepState): void {
    const controller = new AbortController();
    step.status = "running";
    step.startedAt = new Date().toISOString();

    this.bus.emit("step.started", `step started: ${step.spec.title}`, {
      taskId: task.id,
      stepId: step.id,
      data: { attempt: step.attempts + 1, maxAttempts: step.spec.maxAttempts },
    });

    // Register BEFORE invoking executeStep: a handler that calls stop()
    // synchronously must still find its own controller in the running map.
    const entry: RunningEntry = { controller, promise: Promise.resolve() };
    this.running.set(step.id, entry);

    entry.promise = this.executeStep(task, step, controller)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        step.status = "failed";
        step.error = message;
        this.bus.emit("step.failed", `step crashed: ${message}`, {
          level: "error",
          taskId: task.id,
          stepId: step.id,
        });
      })
      .finally(() => {
        this.running.delete(step.id);
        this.pump(task);
      });
  }

  private async executeStep(
    task: TaskState,
    step: StepState,
    controller: AbortController,
  ): Promise<void> {
    const handler = this.handler!;
    let lastError = "unknown error";

    while (true) {
      if (this.stopped) {
        step.status = "pending";
        step.startedAt = undefined;
        return;
      }
      step.attempts += 1;

      try {
        const result = await handler(step, task, controller.signal);
        if (controller.signal.aborted) {
          step.status = "pending";
          step.startedAt = undefined;
          return;
        }
        if (result.status === "completed") {
          step.status = "completed";
          step.result = result;
          step.finishedAt = new Date().toISOString();
          step.error = undefined;
          this.bus.emit("step.completed", `step completed: ${step.spec.title} — ${result.summary}`, {
            taskId: task.id,
            stepId: step.id,
            agentId: step.assignedTo,
            data: { artifacts: result.artifacts ?? [] },
          });
          return;
        }
        lastError = result.summary;
        step.result = result;
      } catch (err) {
        if (controller.signal.aborted || this.stopped) {
          step.status = "pending";
          step.startedAt = undefined;
          return;
        }
        lastError = err instanceof Error ? err.message : String(err);
      }

      const maxAttempts = step.spec.maxAttempts ?? 1;
      if (step.attempts < maxAttempts && !this.stopped) {
        this.bus.emit("step.retrying", `retrying step (${step.attempts}/${maxAttempts}): ${lastError}`, {
          level: "warn",
          taskId: task.id,
          stepId: step.id,
        });
        step.status = "pending";
        continue;
      }

      step.status = "failed";
      step.error = lastError;
      step.finishedAt = new Date().toISOString();
      this.bus.emit("step.failed", `step failed: ${step.spec.title} — ${lastError}`, {
        level: "error",
        taskId: task.id,
        stepId: step.id,
        agentId: step.assignedTo,
      });
      if (!step.spec.allowFailure) this.skipDependents(task, step.id);
      return;
    }
  }
}
