/**
 * AresSystem — the central orchestrator.
 *
 * Wires together: event bus, logger, project memory, permissions, approval
 * gate, scheduler, the five agents and the validation pipeline. Owns the task
 * lifecycle:
 *
 *   submit() → validate DAG → [sensitive gate] → schedule steps →
 *   agents execute (with automatic test→fix→retest rounds) →
 *   final validation gate → report rewrite → completed | failed
 *
 * Nothing completes without passing the validation gate; every transition is
 * emitted on the bus (live log).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createAgents } from "./agents/roles.js";
import type { Agent, StepContext } from "./agents/base.js";
import { Agent as AgentBase } from "./agents/base.js";
import { ApprovalManager } from "./core/approvals.js";
import type { AresEvent } from "./core/events.js";
import { EventBus } from "./core/events.js";
import { Logger } from "./core/logger.js";
import { ProjectMemory } from "./core/memory.js";
import { Permissions } from "./core/permissions.js";
import { createProvider, type ProviderConfig, type ReasoningProvider } from "./core/provider.js";
import { buildReport, writeReport, type ReportInput } from "./core/report.js";
import { Scheduler } from "./core/scheduler.js";
import {
  addSteps,
  buildTask,
  TaskSpecError,
  type AgentRole,
  type StepResult,
  type StepSpec,
  type StepState,
  type TaskState,
  type TaskSpec,
} from "./core/task.js";
import type { TestReport } from "./core/testing.js";
import { ValidationPipeline, type ValidationVerdict } from "./core/validation.js";

export interface AresConfig {
  /** Working directory for task artifacts. Default: <dataDir>/workspace */
  workspace?: string;
  /** Where memory/logs persist. Default: ./.ares */
  dataDir?: string;
  /** Max parallel steps inside a task. Default 4. */
  concurrency?: number;
  /** Approval timeout (fail-closed). Default 120000 ms. */
  approvalTimeoutMs?: number;
  /** Agent-initiated exec allow-list (prefix match). */
  execAllowlist?: string[];
  /** Default test command timeout. Default 60000 ms. */
  testTimeoutMs?: number;
  /** Reasoning provider selection. Default rule-based. */
  provider?: ProviderConfig;
  /** Default max automatic fix rounds per task. Default 3. */
  maxFixRounds?: number;
  /** Mirror log events to console. Default true. */
  logConsole?: boolean;
}

export interface TaskOutcome {
  taskId: string;
  status: TaskState["status"];
  verdict?: ValidationVerdict;
  reportPath?: string;
  error?: string;
}

const KIND_ROLE: Record<string, AgentRole> = {
  plan: "architect",
  report: "architect",
  implement: "engineer",
  test: "qa",
  fix: "debugger",
  review: "reviewer",
};

export class AresSystem {
  readonly bus: EventBus;
  readonly logger: Logger;
  readonly memory: ProjectMemory;
  readonly permissions: Permissions;
  readonly approvals: ApprovalManager;
  readonly scheduler: Scheduler;
  readonly provider: ReasoningProvider;
  readonly validation: ValidationPipeline;
  readonly agents: Map<AgentRole, Agent>;
  readonly workspace: string;
  readonly dataDir: string;
  readonly config: AresConfig;

  private readonly tasks = new Map<string, TaskState>();
  private readonly testReports = new Map<string, TestReport>();
  private readonly finalVerdicts = new Map<string, ValidationVerdict>();
  private taskSeq = 1;
  private runChain: Promise<unknown> = Promise.resolve();
  private stopped = false;

  private constructor(config: AresConfig) {
    this.config = config;
    this.dataDir = resolve(config.dataDir ?? "./.ares");
    this.workspace = config.workspace
      ? isAbsolute(config.workspace)
        ? config.workspace
        : resolve(config.workspace)
      : join(this.dataDir, "workspace");
    mkdirSync(this.workspace, { recursive: true });
    mkdirSync(this.dataDir, { recursive: true });

    // Generated modules are CommonJS; pin the workspace module system so it
    // never inherits a parent package.json's "type": "module".
    const wsPkg = join(this.workspace, "package.json");
    if (!existsSync(wsPkg)) {
      writeFileSync(wsPkg, '{\n  "type": "commonjs"\n}\n', "utf8");
    }

    this.bus = new EventBus();
    this.logger = new Logger({ bus: this.bus, console: config.logConsole ?? true });
    this.memory = new ProjectMemory({
      bus: this.bus,
      file: join(this.dataDir, "memory.json"),
    });
    this.permissions = new Permissions();
    this.approvals = new ApprovalManager({
      bus: this.bus,
      timeoutMs: config.approvalTimeoutMs ?? 120_000,
    });
    this.provider = createProvider(config.provider);
    this.scheduler = new Scheduler({
      bus: this.bus,
      concurrency: config.concurrency ?? 4,
    });
    this.validation = new ValidationPipeline(this.bus);
    this.scheduler.setHandler(this.handleStep);

    const agentDeps = {
      bus: this.bus,
      logger: this.logger,
      permissions: this.permissions,
      approvals: this.approvals,
      memory: this.memory,
      provider: this.provider,
      workspace: this.workspace,
      execAllowlist: config.execAllowlist,
    };
    const roster = createAgents(agentDeps);
    this.agents = new Map(roster.map((a) => [a.role, a]));
    // Wire peer references for inter-agent discussion.
    for (const agent of roster) agent.peers = Object.fromEntries(roster.map((a) => [a.role, a]));

    this.logger.info(
      `ARES system ready — provider=${this.provider.name}, workspace=${this.workspace}, agents=${roster.length}`,
    );
  }

  static create(config: AresConfig = {}): AresSystem {
    return new AresSystem(config);
  }

  // -------------------------------------------------------------------------
  // Task submission
  // -------------------------------------------------------------------------

  /**
   * Validate and register a task. Returns its id; call `run(taskId)` to start.
   *
   * Pre-processing (documented, deterministic):
   *  - test steps are always soft (allowFailure) — see normalizeStepSpec;
   *  - when a `plan` step exists, every root step (no deps) waits for it.
   */
  submit(spec: TaskSpec): string {
    const id = spec.id ?? `task-${this.taskSeq++}`;
    if (this.tasks.has(id)) throw new TaskSpecError(`task already exists: ${id}`);
    if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
      throw new TaskSpecError("task.steps must be a non-empty array");
    }

    const planStep = spec.steps.find((s) => s.kind === "plan");
    const processed: TaskSpec = {
      ...spec,
      steps: spec.steps.map((s) => {
        const step: StepSpec = { ...s };
        if (planStep && s.id !== planStep.id && (!s.deps || s.deps.length === 0)) {
          step.deps = [planStep.id];
        }
        return step;
      }),
    };

    const task = buildTask(processed, id);
    this.tasks.set(id, task);
    this.bus.emit("task.created", `task created: ${spec.title}`, {
      taskId: id,
      data: { steps: task.steps.size, acceptance: spec.acceptance?.length ?? 0 },
    });
    this.bus.emit("task.step.dag", `DAG validated: ${task.order.length} steps, no cycles`, {
      level: "debug",
      taskId: id,
      data: { order: task.order },
    });
    this.memory.recordDecision(
      `task accepted: ${spec.title}`,
      `${task.steps.size} step(s), ${spec.acceptance?.length ?? 0} acceptance criterion(s)`,
      { taskId: id },
    );
    return id;
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  /**
   * Run a submitted task to completion (serialized queue — one active task at
   * a time keeps agent resources predictable; queued tasks show as pending).
   */
  run(taskId: string): Promise<TaskOutcome> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`unknown task: ${taskId}`));
    if (task.status === "running") return Promise.reject(new Error(`task already running: ${taskId}`));

    const outcome = this.runChain.then(() => this.runOne(task));
    this.runChain = outcome.catch(() => undefined);
    return outcome;
  }

  /** Submit + run in one call. */
  async submitAndRun(spec: TaskSpec): Promise<TaskOutcome> {
    const id = this.submit(spec);
    return this.run(id);
  }

  private async runOne(task: TaskState): Promise<TaskOutcome> {
    if (this.stopped) {
      // Operator stopped the system: queued tasks do not start until resume().
      task.status = "stopped";
      task.error = "system stopped before start";
      task.finishedAt = new Date().toISOString();
      this.bus.emit("system.stopped", `task ${task.id} not started (system stopped)`, {
        level: "warn",
        taskId: task.id,
      });
      return { taskId: task.id, status: "stopped", error: task.error };
    }
    this.logger.info(`executing task ${task.id}: ${task.spec.title}`, { taskId: task.id });

    await this.scheduler.run(task);

    // Always attempt a final report + validation gate (even after stop/fail)
    // so the operator gets documented evidence for review.
    return this.finalize(task);
  }

  /**
   * Final gate: structural + acceptance validation, report rewrite with the
   * real verdict, memory record. A task only completes when approved.
   */
  private async finalize(task: TaskState): Promise<TaskOutcome> {
    const reviewStep = [...task.steps.values()].find((s) => s.spec.kind === "review");
    const reviewApproved = reviewStep?.result?.data?.approved as boolean | undefined;
    const reviewNotes = reviewStep?.result?.data?.notes as string | undefined;
    const testReport = this.testReports.get(task.id);

    // Ensure a report exists before criteria that reference it are evaluated.
    const reportStep = [...task.steps.values()].find((s) => s.spec.kind === "report");
    if (!reportStep || reportStep.status !== "completed") {
      try {
        const preliminary = this.buildReportInput(task, testReport, {
          approved: false,
          results: [],
          summary: "pending — final validation gate",
        });
        await writeReport(this.workspace, buildReport(preliminary));
      } catch (err) {
        this.logger.warn(`preliminary report could not be written: ${(err as Error).message}`, {
          taskId: task.id,
        });
      }
    }

    const verdict = await this.validation.run(task, {
      workspace: this.workspace,
      testReport,
      reviewApproved,
      reviewNotes,
      timeoutMs: this.config.testTimeoutMs,
    });
    this.finalVerdicts.set(task.id, verdict);

    const schedulerStatus = task.status;
    const approved = verdict.approved && schedulerStatus !== "stopped";
    task.status = approved ? "completed" : schedulerStatus === "stopped" ? "stopped" : "failed";
    if (!approved) task.error = verdict.summary;
    task.finishedAt = new Date().toISOString();

    // Rewrite the report with the REAL final verdict (v2 — the report step's
    // v1 said "pending").
    try {
      const input = this.buildReportInput(task, testReport, verdict);
      task.reportPath = await writeReport(this.workspace, buildReport(input));
      this.bus.emit("task.report", `report written: ${task.reportPath}`, {
        level: "info",
        taskId: task.id,
        data: { path: task.reportPath },
      });
    } catch (err) {
      this.logger.error(`report write failed: ${(err as Error).message}`, { taskId: task.id });
    }

    this.memory.recordVerdict(
      `task ${task.id} final: ${task.status.toUpperCase()}`,
      verdict.summary,
      { taskId: task.id },
    );

    if (approved) {
      this.bus.emit("task.completed", `task completed & approved: ${task.spec.title}`, {
        level: "info",
        taskId: task.id,
        data: { report: task.reportPath },
      });
    } else if (task.status !== "stopped") {
      this.bus.emit("task.failed", `task NOT approved: ${verdict.summary}`, {
        level: "error",
        taskId: task.id,
      });
    }

    return {
      taskId: task.id,
      status: task.status,
      verdict,
      reportPath: task.reportPath,
      error: task.error,
    };
  }

  private buildReportInput(
    task: TaskState,
    testReport: TestReport | undefined,
    verdict: ValidationVerdict,
  ): ReportInput {
    return {
      task,
      verdict,
      testReport,
      memory: this.memory.list({ taskId: task.id }),
      events: this.bus.history(10_000).filter((e) => e.taskId === task.id || !e.taskId),
      providerName: this.provider.name,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
    };
  }

  // -------------------------------------------------------------------------
  // Step handler (scheduler → agents)
  // -------------------------------------------------------------------------

  private handleStep = async (
    step: StepState,
    task: TaskState,
    signal: AbortSignal,
  ): Promise<StepResult> => {
    if (signal.aborted) throw new Error("step aborted");

    // Sensitive steps pause here until a human decides (fail-closed).
    if (step.spec.sensitive) {
      this.bus.emit("log", `sensitive step requires approval: ${step.spec.title}`, {
        level: "warn",
        taskId: task.id,
        stepId: step.id,
      });
      const decision = await this.approvals.request({
        action: `step: ${step.spec.title}`,
        detail: `step marked sensitive (kind=${step.spec.kind})`,
        requestedBy: "orchestrator",
        taskId: task.id,
        stepId: step.id,
        risk: "high",
      });
      if (decision !== "approved") {
        return { status: "failed", summary: `sensitive step denied (${decision})` };
      }
    }

    const role = step.spec.agent ?? KIND_ROLE[step.spec.kind];
    if (!role || !this.agents.has(role)) {
      return { status: "failed", summary: `no agent registered for kind "${step.spec.kind}"` };
    }
    step.assignedTo = role;
    const agent = this.agents.get(role)!;

    const context = this.buildStepContext(task);
    const payload: Record<string, unknown> = {
      ...(step.spec.payload ?? {}),
      kind: step.spec.kind,
      goal: (step.spec.payload?.goal as string) ?? step.spec.title,
      step: step.spec,
      context,
      task,
      taskTitle: task.spec.title,
      description: task.spec.description,
      existingSteps: task.order.map((id) => task.steps.get(id)!.spec),
      existingIds: [...task.steps.keys()],
      // Step-specific report (fix rounds) wins over the task-level latest.
      testReport: (step.spec.payload?.testReport as TestReport | undefined) ?? this.testReports.get(task.id),
    };

    if (step.spec.kind === "report") {
      payload.report = this.buildReportInput(
        task,
        this.testReports.get(task.id),
        { approved: false, results: [], summary: "pending — final validation gate" },
      );
    }

    const reply = await agent.deliver(
      AgentBase.assignMessage("orchestrator", role, step, task, payload),
    );
    const result = (reply.payload as { result?: StepResult } | undefined)?.result;
    if (!result || (result.status !== "completed" && result.status !== "failed")) {
      return { status: "failed", summary: `agent ${role} returned no valid result` };
    }

    // Record real test outcomes and drive the automatic fix loop.
    if (step.spec.kind === "test") {
      const report = result.data?.report as TestReport | undefined;
      if (report) {
        this.testReports.set(task.id, report);
        if (!report.passed) {
          this.onTestStepFinished(task, step, report);
        } else {
          this.closeFixLoops(task, step.id);
        }
      }
    }

    if (signal.aborted) throw new Error("step aborted");
    return result;
  };

  private buildStepContext(task: TaskState): StepContext {
    return {
      workspace: this.workspace,
      memory: this.memory,
      provider: this.provider,
      lastTestReport: this.testReports.get(task.id),
      dispatchSteps: (steps) => this.dispatchSteps(task, steps),
    };
  }

  /** Permission-checked dynamic DAG extension (architect / fix loop). */
  private dispatchSteps(task: TaskState, steps: StepSpec[]): void {
    try {
      addSteps(task, steps);
      this.bus.emit("task.step.dag", `DAG extended with ${steps.length} step(s): ${steps.map((s) => s.id).join(", ")}`, {
        level: "info",
        taskId: task.id,
        data: { added: steps.map((s) => ({ id: s.id, kind: s.kind, deps: s.deps })) },
      });
    } catch (err) {
      this.bus.emit("step.failed", `DAG extension rejected: ${(err as Error).message}`, {
        level: "error",
        taskId: task.id,
      });
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Automatic test → fix → retest loop
  // -------------------------------------------------------------------------

  /**
   * Called after every executed test step. When tests failed and rounds
   * remain, appends `fix-rN` + `retest-rN` to the DAG (real dynamic
   * extension). The QA step itself stays `failed` (honest status, allowFailure
   * keeps the DAG alive); the retest's outcome is authoritative.
   */
  onTestStepFinished(task: TaskState, step: StepState, report: TestReport): void {
    if (report.passed) return;

    const maxRounds = task.spec.maxFixRounds ?? this.config.maxFixRounds ?? 3;
    if (task.fixRounds >= maxRounds) {
      this.bus.emit("fix.exhausted", `fix rounds exhausted (${task.fixRounds}/${maxRounds})`, {
        level: "error",
        taskId: task.id,
        stepId: step.id,
      });
      // No fix will address this failure — release dependents so validation
      // (which will reject) and the report can proceed.
      this.closeFixLoops(task, step.id);
      return;
    }

    // Hold back report/review dependents until the loop resolves.
    task.openFixLoops.add(step.id);
    task.fixLoopRoots.set(step.id, task.fixLoopRoots.get(step.id) ?? step.id);

    task.fixRounds += 1;
    const round = task.fixRounds;

    // Locate the implementation artifacts + behavior spec this test targets.
    const implSteps = [...task.steps.values()].filter(
      (s) => s.spec.kind === "implement" && s.status === "completed",
    );
    const sourcePaths = [...new Set(implSteps.flatMap((s) => s.result?.artifacts ?? []))];
    const spec = implSteps.length > 0 ? implSteps[implSteps.length - 1].spec.payload?.spec : undefined;

    const fixId = `fix-r${round}`;
    const retestId = `retest-r${round}`;
    const testPayload = (step.spec.payload ?? {}) as Record<string, unknown>;

    this.bus.emit("fix.proposed", `round ${round}: scheduling ${fixId} → ${retestId}`, {
      level: "warn",
      taskId: task.id,
      stepId: step.id,
      data: { round, sourcePaths },
    });

    this.dispatchSteps(task, [
      {
        id: fixId,
        title: `Auto-fix round ${round}: ${report.failures[0]?.message ?? "test failure"}`.slice(0, 120),
        kind: "fix",
        deps: [step.id],
        priority: 15,
        payload: {
          testReport: report,
          sourcePaths,
          spec,
          error: report.failures.map((f) => `${f.name}: ${f.message}`).join("\n"),
        },
      },
      {
        id: retestId,
        title: `Retest round ${round}`,
        kind: "test",
        deps: [fixId],
        priority: 14,
        allowFailure: true,
        payload: { ...testPayload, sourcePaths, spec },
      },
    ]);
    task.fixLoopRoots.set(retestId, task.fixLoopRoots.get(step.id) ?? step.id);
  }

  /** Close every open fix-loop entry belonging to the same root test step. */
  private closeFixLoops(task: TaskState, testStepId: string): void {
    const root = task.fixLoopRoots.get(testStepId) ?? testStepId;
    for (const id of [...task.openFixLoops]) {
      const idRoot = task.fixLoopRoots.get(id) ?? id;
      if (id === root || idRoot === root) task.openFixLoops.delete(id);
    }
    task.openFixLoops.delete(testStepId);
    task.openFixLoops.delete(root);
  }

  // -------------------------------------------------------------------------
  // Stop / resume (operator control)
  // -------------------------------------------------------------------------

  /** Stop all operations: abort running steps, reject pending approvals. */
  stop(reason = "operator request"): void {
    this.stopped = true;
    this.scheduler.stop(reason);
    this.approvals.rejectAll(`system stopped: ${reason}`);
    this.logger.warn(`system stopped: ${reason}`);
  }

  /** Resume a stopped task: re-opens interrupted/failed steps and re-runs. */
  resume(taskId: string): Promise<TaskOutcome> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`unknown task: ${taskId}`));
    if (task.status !== "stopped" && task.status !== "failed") {
      return Promise.reject(new Error(`task ${taskId} is ${task.status}; nothing to resume`));
    }
    this.stopped = false;
    this.scheduler.resume();
    this.scheduler.reopenPending(task);
    task.status = "pending";
    task.error = undefined;
    this.bus.emit("system.resumed", `resuming task ${taskId}`, { level: "info", taskId });
    return this.run(taskId);
  }

  // -------------------------------------------------------------------------
  // Introspection (dashboard / CLI)
  // -------------------------------------------------------------------------

  getTask(id: string): TaskState | undefined {
    return this.tasks.get(id);
  }

  listTasks(): TaskState[] {
    return [...this.tasks.values()];
  }

  getVerdict(id: string): ValidationVerdict | undefined {
    return this.finalVerdicts.get(id);
  }

  getTestReport(id: string): TestReport | undefined {
    return this.testReports.get(id);
  }

  isStopped(): boolean {
    return this.stopped;
  }

  snapshotEvents(afterId = 0): AresEvent[] {
    return this.bus.since(afterId);
  }

  agentStates(): Array<{
    role: AgentRole;
    title: string;
    description: string;
    status: string;
    currentStepId?: string;
    messagesHandled: number;
    lastActivityAt: string;
    capabilities: string[];
  }> {
    return [...this.agents.values()].map((a) => ({
      role: a.role,
      title: a.title,
      description: a.description,
      status: a.status,
      currentStepId: a.currentStepId,
      messagesHandled: a.messagesHandled,
      lastActivityAt: a.lastActivityAt,
      capabilities: this.permissions.capabilitiesOf(a.role),
    }));
  }

  /** Graceful shutdown: stop work, reject approvals, stop agents. */
  async shutdown(): Promise<void> {
    this.stop("shutdown");
    await this.runChain.catch(() => undefined);
    for (const agent of this.agents.values()) agent.stop();
    this.bus.emit("system.shutdown", "ARES system shut down", { level: "warn" });
  }
}


