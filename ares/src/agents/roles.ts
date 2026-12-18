/**
 * The five ARES agents.
 *
 * Each agent implements exactly one role with a distinct capability set
 * (see permissions.ts). They exchange results and error discussions through
 * the mailbox defined in base.ts — every message appears in the live log.
 */
import { buildReport, writeReport } from "../core/report.js";
import type { StepResult, StepSpec } from "../core/task.js";
import { ValidationPipeline } from "../core/validation.js";
import { inferTestCommand } from "../core/testing.js";
import { Agent, type AgentDeps, type AgentMessage, type StepContext } from "./base.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface AssignPayload {
  goal?: string;
  context?: StepContext;
  [key: string]: unknown;
}

function payloadOf(message: AgentMessage): AssignPayload {
  return (message.payload ?? {}) as AssignPayload;
}

function ctxOf(message: AgentMessage): StepContext {
  const ctx = payloadOf(message).context;
  if (!ctx) throw new Error(`agent received assign without StepContext (step ${message.stepId})`);
  return ctx;
}

// ---------------------------------------------------------------------------
// 1. Architect — planning & final report
// ---------------------------------------------------------------------------

export class ArchitectAgent extends Agent {
  constructor(deps: AgentDeps) {
    super("architect", "Architect / Planner", deps);
  }
  readonly description =
    "Decomposes large tasks into a dependency-ordered DAG, records decisions in project memory, and assembles the final documented report.";

  protected async handle(message: AgentMessage): Promise<AgentMessage> {
    const payload = payloadOf(message);

    // Out-of-band discussion (bug reports / review objections).
    if (message.type !== "assign") {
      this.memory.add({
        kind: message.type === "bug" ? "error" : "note",
        title: `${message.type} from ${message.from}`,
        body: JSON.stringify(payload).slice(0, 2000),
        taskId: message.taskId,
        agentId: this.role,
      });
      return this.reply(message, {
        result: { status: "completed", summary: `noted ${message.type} from ${message.from}` },
      });
    }

    const ctx = ctxOf(message);
    const step = payload.step as StepSpec | undefined;
    const kind = (payload.kind as string) ?? "plan";

    if (kind === "plan") {
      const plan = await this.provider.plan({
        title: String(payload.taskTitle ?? ""),
        description: String(payload.description ?? ""),
        existingSteps: (payload.existingSteps as StepSpec[]) ?? [],
        context: { memoryPack: ctx.memory.contextPack(String(payload.description ?? "")), workspace: ctx.workspace },
        planStepId: message.stepId,
      } as Parameters<typeof this.provider.plan>[0]);

      if (ctx.dispatchSteps) {
        // Filter out steps that already exist (id collision) — the planner may
        // echo provided steps when the task already carries a concrete DAG.
        const existing = new Set((payload.existingIds as string[]) ?? []);
        const fresh = plan.steps.filter((s) => !existing.has(s.id));
        if (fresh.length > 0) ctx.dispatchSteps(fresh);
      }

      ctx.memory.recordDecision(
        `plan for "${payload.taskTitle ?? ""}"`,
        plan.rationale,
        { taskId: message.taskId as string, stepId: message.stepId, agentId: this.role },
      );

      const summary = `planned: ${plan.rationale}`;
      this.logger.info(summary, { agentId: this.role, taskId: message.taskId as string });
      return this.reply(message, {
        result: { status: "completed", summary, data: { steps: plan.steps.length } },
      });
    }

    if (kind === "report") {
      const input = payload.report as Parameters<typeof buildReport>[0] | undefined;
      if (!input) throw new Error("report step missing assembled report input");
      const content = buildReport(input);
      const rel = await writeReport(ctx.workspace, content);
      ctx.memory.recordResult(
        `report written: ${rel}`,
        `status=${input.task.status}, validation=${input.verdict.summary}`,
        { taskId: message.taskId as string, agentId: this.role },
      );
      return this.reply(message, {
        result: {
          status: "completed",
          summary: `wrote ${rel} (${content.length} bytes)`,
          artifacts: [rel],
        },
      });
    }

    throw new Error(`architect cannot handle step kind "${kind}"`);
  }
}

// ---------------------------------------------------------------------------
// 2. Engineer — implementation
// ---------------------------------------------------------------------------

export class EngineerAgent extends Agent {
  constructor(deps: AgentDeps) {
    super("engineer", "Software Engineer", deps);
  }
  readonly description =
    "Turns goals and behavior specs into real files inside the task workspace (verbatim payloads or spec-based synthesis).";

  protected async handle(message: AgentMessage): Promise<AgentMessage> {
    if (message.type !== "assign") {
      this.memory.add({
        kind: "note",
        title: `${message.type} from ${message.from}`,
        body: JSON.stringify(payloadOf(message)).slice(0, 2000),
        taskId: message.taskId,
        agentId: this.role,
      });
      return this.reply(message, {
        result: { status: "completed", summary: `noted ${message.type}` },
      });
    }

    const ctx = ctxOf(message);
    const payload = payloadOf(message);
    const goal = String(payload.goal ?? "");

    const out = await this.provider.generate({
      goal,
      payload,
      context: {
        memoryPack: ctx.memory.contextPack(goal),
        workspace: ctx.workspace,
      },
    });

    const artifacts: string[] = [];
    for (const file of out.files) {
      await this.tools.writeFile(file.path, file.content);
      artifacts.push(file.path);
    }

    ctx.memory.recordResult(
      `implemented: ${goal.slice(0, 100)}`,
      `${out.method}: wrote ${artifacts.join(", ")}. ${out.notes}`,
      { taskId: message.taskId as string, stepId: message.stepId, agentId: this.role },
    );

    const summary = `${out.method} → ${artifacts.length} file(s): ${artifacts.join(", ")}`;
    this.logger.info(summary, { agentId: this.role, taskId: message.taskId as string });
    return this.reply(message, {
      result: { status: "completed", summary, artifacts, data: { method: out.method, notes: out.notes } },
    });
  }
}

// ---------------------------------------------------------------------------
// 3. QA — real test execution
// ---------------------------------------------------------------------------

export class QaAgent extends Agent {
  constructor(deps: AgentDeps) {
    super("qa", "QA Engineer", deps);
  }
  readonly description =
    "Runs real test commands, parses TAP output, and reports failures to the debugger for discussion.";

  protected async handle(message: AgentMessage): Promise<AgentMessage> {
    if (message.type !== "assign") {
      // Debuggers may answer bug reports with fixes — record the discussion.
      this.memory.add({
        kind: "note",
        title: `discussion from ${message.from}: ${message.type}`,
        body: JSON.stringify(payloadOf(message)).slice(0, 2000),
        taskId: message.taskId,
        agentId: this.role,
      });
      return this.reply(message, {
        result: { status: "completed", summary: `noted ${message.type}` },
      });
    }

    const ctx = ctxOf(message);
    const payload = payloadOf(message);
    const explicit = typeof payload.command === "string" ? payload.command : undefined;
    const command = explicit ?? inferTestCommand(ctx.workspace);
    if (!command) {
      return this.reply(message, {
        result: {
          status: "failed",
          summary: "no test command specified and none could be inferred for this workspace",
        },
      });
    }

    this.logger.info(`running tests: ${command}`, {
      agentId: this.role,
      taskId: message.taskId as string,
      stepId: message.stepId,
    });

    // Human-authored commands (from the task spec) are pre-authorized;
    // this still flows through ToolBox for permission checks + logging.
    const report = await this.tools.runTestCommand(command, { timeoutMs: payload.timeoutMs as number | undefined });

    const summary = report.passed
      ? `PASS ${report.passedCount}/${report.total} (${report.durationMs}ms)`
      : `FAIL ${report.failedCount}/${report.total} failed — ${report.failures[0]?.message ?? "see output"}`;

    if (!report.passed) {
      // Real error discussion: QA hands the failure to the debugger.
      this.sendTo(
        this.peers.debugger,
        "bug",
        {
          error:
            report.failures.map((f) => `${f.name}: ${f.message}\n${f.details ?? ""}`).join("\n") ||
            (report.stderr + report.stdout).slice(-1500),
          command: report.command,
          failed: report.failedCount,
          total: report.total,
          spec: payload.spec,
          sourcePaths: payload.sourcePaths,
          stepId: message.stepId,
        },
        message.taskId as string,
      );
    }

    return this.reply(message, {
      result: {
        status: report.passed ? "completed" : "failed",
        summary,
        data: { report },
      },
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Debugger — automatic repair
// ---------------------------------------------------------------------------

export class DebuggerAgent extends Agent {
  constructor(deps: AgentDeps) {
    super("debugger", "Debugger / Auto-Fixer", deps);
  }
  readonly description =
    "Receives failure reports, applies error-driven repair rules to real source files, and verifies patches with node --check before writing.";

  protected async handle(message: AgentMessage): Promise<AgentMessage> {
    if (message.type !== "assign") {
      this.memory.add({
        kind: "note",
        title: `discussion from ${message.from}: ${message.type}`,
        body: JSON.stringify(payloadOf(message)).slice(0, 2000),
        taskId: message.taskId,
        agentId: this.role,
      });
      return this.reply(message, {
        result: { status: "completed", summary: `noted ${message.type}` },
      });
    }

    const ctx = ctxOf(message);
    const payload = payloadOf(message);

    const report = (payload.testReport ?? ctx.lastTestReport) as
      | import("../core/testing.js").TestReport
      | undefined;
    const errorText = [
      ...(report?.failures ?? []).map((f) => `${f.name}: ${f.message}\n${f.details ?? ""}`),
      report?.stderr ?? "",
      // TAP diagnostics (e.g. file-load ReferenceErrors) arrive as `#` comment
      // lines in stdout — include a tail so repair rules can see them.
      report ? report.stdout.slice(-2500) : "",
      typeof payload.error === "string" ? payload.error : "",
    ]
      .filter(Boolean)
      .join("\n---\n");

    if (!errorText.trim()) {
      return this.reply(message, {
        result: { status: "failed", summary: "no failure information provided to the debugger" },
      });
    }

    // Determine which files to inspect: explicit list, else all JS files.
    const explicitPaths = Array.isArray(payload.sourcePaths)
      ? (payload.sourcePaths as string[])
      : undefined;
    const paths = explicitPaths ?? (await this.tools.listFiles()).filter((p) => /\.(js|cjs|mjs|ts)$/.test(p));
    const files = [];
    for (const p of paths) {
      try {
        files.push({ path: p, content: await this.tools.readFile(p) });
      } catch {
        /* skip unreadable */
      }
    }

    const fix = await this.provider.fix({
      error: errorText,
      files,
      spec: payload.spec as Record<string, unknown> | undefined,
      context: { memoryPack: ctx.memory.contextPack(errorText.slice(0, 300)), workspace: ctx.workspace },
    });

    if (!fix.applied || fix.files.length === 0) {
      this.memory.recordError(
        `auto-fix failed: ${message.stepId ?? ""}`,
        fix.explanation,
        { taskId: message.taskId as string, stepId: message.stepId, agentId: this.role },
      );
      this.sendTo(this.peers.architect, "info", { error: fix.explanation }, message.taskId as string);
      return this.reply(message, {
        result: { status: "failed", summary: fix.explanation },
      });
    }

    const artifacts: string[] = [];
    for (const file of fix.files) {
      await this.tools.writeFile(file.path, file.content);
      artifacts.push(file.path);
    }

    this.logger.info(`fix applied [${fix.rule ?? "?"}]: ${fix.explanation}`, {
      agentId: this.role,
      taskId: message.taskId as string,
      stepId: message.stepId,
    });
    this.bus.emit("fix.applied", `[${fix.rule ?? "?"}] ${fix.explanation}`, {
      level: "info",
      taskId: message.taskId as string,
      stepId: message.stepId,
      agentId: this.role,
      data: { rule: fix.rule, artifacts },
    });
    this.memory.recordResult(
      `auto-fix applied: ${artifacts.join(", ")}`,
      `[${fix.rule ?? "?"}] ${fix.explanation}`,
      { taskId: message.taskId as string, stepId: message.stepId, agentId: this.role },
    );
    // Close the loop with QA.
    this.sendTo(this.peers.qa, "info", { fixed: artifacts, explanation: fix.explanation }, message.taskId as string);

    return this.reply(message, {
      result: {
        status: "completed",
        summary: `[${fix.rule ?? "?"}] ${fix.explanation}`,
        artifacts,
        data: { rule: fix.rule },
      },
    });
  }
}

// ---------------------------------------------------------------------------
// 5. Reviewer — validation & verdict
// ---------------------------------------------------------------------------

export class ReviewerAgent extends Agent {
  constructor(deps: AgentDeps) {
    super("reviewer", "Reviewer / Validator", deps);
  }
  readonly description =
    "Runs the acceptance-validation pipeline against real artifacts and issues the approved/rejected verdict consumed by the final gate.";

  protected async handle(message: AgentMessage): Promise<AgentMessage> {
    if (message.type !== "assign") {
      this.memory.add({
        kind: "note",
        title: `discussion from ${message.from}: ${message.type}`,
        body: JSON.stringify(payloadOf(message)).slice(0, 2000),
        taskId: message.taskId,
        agentId: this.role,
      });
      return this.reply(message, {
        result: { status: "completed", summary: `noted ${message.type}` },
      });
    }

    const ctx = ctxOf(message);
    const payload = payloadOf(message);
    const task = payload.task as import("../core/task.js").TaskState;
    if (!task) throw new Error("review step missing task state");

    const pipeline = new ValidationPipeline(this.bus);
    // Preliminary run: skip structural (this step is still running) and skip
    // review.approved (that IS our verdict). The orchestrator re-runs the full
    // pipeline after every step finished.
    const mechanical = await pipeline.run(task, {
      workspace: ctx.workspace,
      testReport: ctx.lastTestReport,
      skipStructural: true,
      exclude: ["review.approved"],
    });

    const verdict = await this.provider.review({
      taskTitle: task.spec.title,
      testSummary: ctx.lastTestReport
        ? `${ctx.lastTestReport.passedCount}/${ctx.lastTestReport.total} passed${ctx.lastTestReport.passed ? "" : ` (${ctx.lastTestReport.failedCount} failed)`}`
        : "no tests recorded",
      validationSummary: mechanical.summary,
      context: { memoryPack: ctx.memory.contextPack(task.spec.title), workspace: ctx.workspace },
    });

    const approved = mechanical.approved && verdict.approved;
    const notes = approved
      ? verdict.notes
      : `mechanical=${mechanical.summary}; provider=${verdict.notes}`;

    this.memory.recordVerdict(
      `review of ${task.id}: ${approved ? "APPROVED" : "REJECTED"}`,
      notes,
      { taskId: task.id, stepId: message.stepId, agentId: this.role },
    );

    if (!approved) {
      // Real discussion: objections go to the architect and debugger.
      this.sendTo(this.peers.architect, "review", { notes, approved: false }, task.id);
      this.sendTo(this.peers.debugger, "review", { notes, approved: false }, task.id);
    }

    this.logger.info(`review verdict: ${approved ? "APPROVED" : "REJECTED"} — ${notes}`, {
      agentId: this.role,
      taskId: task.id,
      stepId: message.stepId,
    });

    return this.reply(message, {
      result: {
        status: "completed",
        summary: `${approved ? "approved" : "rejected"}: ${notes.slice(0, 200)}`,
        data: { approved, notes, mechanical: mechanical.results },
      },
    });
  }
}

export type AnyAgent = ArchitectAgent | EngineerAgent | QaAgent | DebuggerAgent | ReviewerAgent;

/** Create the full 5-agent roster. */
export function createAgents(deps: import("./base.js").AgentDeps): AnyAgent[] {
  return [
    new ArchitectAgent(deps),
    new EngineerAgent(deps),
    new QaAgent(deps),
    new DebuggerAgent(deps),
    new ReviewerAgent(deps),
  ];
}
