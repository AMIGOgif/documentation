/**
 * Validation pipeline — the gate every result passes before it is "approved".
 *
 * Runs three layers of checks and returns a structured verdict:
 *   1. Structural invariants (all required steps terminal & successful).
 *   2. Acceptance criteria from the TaskSpec (file exists, regex in file,
 *      command exit 0, test report passed, review verdict, min steps).
 *   3. Reviewer verdict (when the review step ran).
 *
 * A verdict of `approved` is only produced when every criterion passed —
 * the orchestrator refuses to complete a task otherwise.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EventBus } from "./events.js";
import type { AcceptanceCriterion, TaskState } from "./task.js";
import { runTests, type TestReport } from "./testing.js";

export interface CriterionResult {
  criterion: AcceptanceCriterion;
  passed: boolean;
  detail: string;
}

export interface ValidationVerdict {
  approved: boolean;
  results: CriterionResult[];
  /** The test report from a `test.pass` criterion, if evaluated. */
  testReport?: TestReport;
  summary: string;
}

export interface ValidationContext {
  bus: EventBus;
  /** Workspace root used for file/regex criteria. */
  workspace: string;
  taskId: string;
  /** Latest test report produced by the QA agent (if any). */
  testReport?: TestReport;
  /** Verdict from the reviewer agent, if it ran. */
  reviewApproved?: boolean;
  reviewNotes?: string;
  /** Evaluate `command.exit0` criteria with the real test runner. */
  timeoutMs?: number;
}

/** Structural check: every non-allowFailure step must be completed. */
export function structuralCheck(task: TaskState): CriterionResult[] {
  const results: CriterionResult[] = [];
  const hard = [...task.steps.values()].filter((s) => !s.spec.allowFailure);
  const unfinished = hard.filter((s) => s.status !== "completed");
  results.push({
    criterion: { type: "minStepsCompleted", min: hard.length - unfinished.length, description: "all required steps completed" },
    passed: unfinished.length === 0,
    detail:
      unfinished.length === 0
        ? `all ${hard.length} required steps completed`
        : `unfinished: ${unfinished.map((s) => `${s.id}(${s.status})`).join(", ")}`,
  });
  return results;
}

async function evaluateCriterion(
  criterion: AcceptanceCriterion,
  ctx: ValidationContext,
  task: TaskState,
): Promise<CriterionResult> {
  switch (criterion.type) {
    case "file.exists": {
      const abs = join(ctx.workspace, criterion.path);
      const passed = existsSync(abs);
      return {
        criterion,
        passed,
        detail: passed ? `found ${criterion.path}` : `missing file: ${criterion.path}`,
      };
    }
    case "regex.inFile": {
      const abs = join(ctx.workspace, criterion.path);
      if (!existsSync(abs)) {
        return { criterion, passed: false, detail: `missing file: ${criterion.path}` };
      }
      const content = readFileSync(abs, "utf8");
      let passed = false;
      let detail: string;
      try {
        passed = new RegExp(criterion.pattern, "m").test(content);
        detail = passed
          ? `pattern matched in ${criterion.path}`
          : `pattern /${criterion.pattern}/ not found in ${criterion.path}`;
      } catch (err) {
        detail = `invalid pattern: ${(err as Error).message}`;
      }
      return { criterion, passed, detail };
    }
    case "command.exit0": {
      const report = await runTests({
        command: criterion.command,
        cwd: criterion.cwd ? join(ctx.workspace, criterion.cwd) : ctx.workspace,
        timeoutMs: ctx.timeoutMs ?? 60_000,
        bus: ctx.bus,
        taskId: ctx.taskId,
      });
      return {
        criterion,
        passed: report.passed,
        detail: report.passed
          ? `command ok (${report.durationMs}ms)`
          : `command failed (exit ${report.exitCode}): ${report.failures[0]?.message ?? "unknown"}`,
      };
    }
    case "test.pass": {
      if (!ctx.testReport) {
        return { criterion, passed: false, detail: "no test report available" };
      }
      return {
        criterion,
        passed: ctx.testReport.passed,
        detail: ctx.testReport.passed
          ? `${ctx.testReport.passedCount}/${ctx.testReport.total} tests passed`
          : `${ctx.testReport.failedCount}/${ctx.testReport.total} tests failed`,
      };
    }
    case "review.approved": {
      if (ctx.reviewApproved === undefined) {
        return { criterion, passed: false, detail: "reviewer has not issued a verdict" };
      }
      return {
        criterion,
        passed: ctx.reviewApproved,
        detail: ctx.reviewApproved
          ? `reviewer approved${ctx.reviewNotes ? `: ${ctx.reviewNotes}` : ""}`
          : `reviewer rejected${ctx.reviewNotes ? `: ${ctx.reviewNotes}` : ""}`,
      };
    }
    case "minStepsCompleted": {
      const done = [...task.steps.values()].filter((s) => s.status === "completed").length;
      const passed = done >= criterion.min;
      return {
        criterion,
        passed,
        detail: `${done} steps completed (required >= ${criterion.min})`,
      };
    }
    default: {
      // Exhaustiveness guard: unknown criterion types fail closed.
      const never: never = criterion;
      return { criterion: never as unknown as AcceptanceCriterion, passed: false, detail: "unknown criterion type" };
    }
  }
}

export interface ValidationRunOptions extends Omit<ValidationContext, "bus" | "taskId"> {
  /** Skip the structural (all-steps-completed) check — used mid-run by the reviewer. */
  skipStructural?: boolean;
  /** Criterion types to skip (e.g. ["review.approved"] while determining that verdict). */
  exclude?: AcceptanceCriterion["type"][];
}

export class ValidationPipeline {
  constructor(private readonly bus: EventBus) {}

  async run(task: TaskState, ctx: ValidationRunOptions): Promise<ValidationVerdict> {
    const { skipStructural, exclude, ...rest } = ctx;
    const full: ValidationContext = { ...rest, bus: this.bus, taskId: task.id };
    this.bus.emit("validation.started", `validating task ${task.id}`, {
      taskId: task.id,
      data: { criteria: task.spec.acceptance?.length ?? 0 },
    });

    const results: CriterionResult[] = skipStructural ? [] : [...structuralCheck(task)];

    // Invariant: whenever a test report exists, its outcome must gate approval
    // even if the task author forgot a `test.pass` criterion.
    const acceptance = [...(task.spec.acceptance ?? [])];
    if (ctx.testReport && !acceptance.some((c) => c.type === "test.pass")) {
      acceptance.push({ type: "test.pass", description: "auto-added: latest test report must pass" });
    }
    const filtered = acceptance.filter((c) => !exclude?.includes(c.type));
    for (const criterion of filtered) {
      const result = await evaluateCriterion(criterion, full, task);
      results.push(result);
      this.bus.emit(
        "validation.criterion",
        `${result.passed ? "PASS" : "FAIL"} — ${result.detail}`,
        {
          level: result.passed ? "info" : "error",
          taskId: task.id,
          data: { type: result.criterion.type, passed: result.passed },
        },
      );
    }

    const approved = results.every((r) => r.passed);
    const failed = results.filter((r) => !r.passed);
    const summary = approved
      ? `approved (${results.length} checks passed)`
      : `rejected (${failed.length}/${results.length} checks failed: ${failed.map((f) => f.detail).join("; ")})`;

    this.bus.emit(approved ? "validation.passed" : "validation.failed", summary, {
      level: approved ? "info" : "error",
      taskId: task.id,
      data: { approved, failed: failed.length, total: results.length },
    });

    return { approved, results, summary, testReport: ctx.testReport };
  }
}
