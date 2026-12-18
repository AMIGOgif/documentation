/**
 * Agent base class.
 *
 * Every agent owns:
 *  - a mailbox with serialized processing (one step at a time, busy/idle states),
 *  - a role + ToolBox (permission/approval boundary),
 *  - message exchange with other agents (bug reports, review objections),
 *    all visible in the live log as `agent.message` events.
 *
 * The scheduler delivers a step as an `assign` message and awaits the
 * `result` reply; agents talk to each other out-of-band with fire-and-forget
 * messages (`bug`, `review`, `info`, `query`).
 */
import type { ApprovalManager } from "../core/approvals.js";
import type { EventBus } from "../core/events.js";
import type { Logger } from "../core/logger.js";
import type { ProjectMemory } from "../core/memory.js";
import type { Permissions } from "../core/permissions.js";
import type { ReasoningProvider } from "../core/provider.js";
import type { StepResult, StepState, TaskState, AgentRole } from "../core/task.js";
import { ToolBox } from "../core/tools.js";

export type MessageType = "assign" | "result" | "bug" | "review" | "info" | "query";

export interface AgentMessage<P = unknown> {
  id: string;
  from: string;
  to: string;
  type: MessageType;
  taskId?: string;
  stepId?: string;
  payload: P;
  ts: string;
}

/** Everything an agent may need while executing a step. */
export interface StepContext {
  workspace: string;
  memory: ProjectMemory;
  provider: ReasoningProvider;
  /** Latest test report of the task (set by the QA agent). */
  lastTestReport?: import("../core/testing.js").TestReport;
  /** Result of the review step when it already completed. */
  reviewResult?: StepResult;
  /** Architect hook: append steps to the running DAG (permission-checked). */
  dispatchSteps?: (steps: import("../core/task.js").StepSpec[]) => void;
}

export interface AgentDeps {
  bus: EventBus;
  logger: Logger;
  permissions: Permissions;
  approvals: ApprovalManager;
  memory: ProjectMemory;
  provider: ReasoningProvider;
  workspace: string;
  execAllowlist?: string[];
}

interface QueuedMessage {
  message: AgentMessage;
  resolve: (reply: AgentMessage) => void;
  reject: (err: Error) => void;
}

let msgSeq = 1;

export abstract class Agent {
  abstract readonly description: string;

  readonly role: AgentRole;
  readonly title: string;

  protected readonly bus: EventBus;
  protected readonly logger: Logger;
  protected readonly permissions: Permissions;
  protected readonly approvals: ApprovalManager;
  readonly memory: ProjectMemory;
  protected readonly provider: ReasoningProvider;
  readonly tools: ToolBox;

  status: "idle" | "busy" | "stopped" = "idle";
  currentStepId?: string;
  messagesHandled = 0;
  lastActivityAt = new Date().toISOString();
  /** Peer references for inter-agent discussion (wired by the system). */
  peers: Partial<Record<AgentRole, Agent>> = {};

  private readonly queue: QueuedMessage[] = [];
  private processing = false;
  private stopped = false;

  /**
   * @param role  unique agent role (also its mailbox address)
   * @param title human-readable name shown in the dashboard
   * @param deps  shared infrastructure (bus, memory, provider, ...)
   *
   * Role/title are constructor parameters (not subclass field initializers)
   * because they are needed while the base constructor builds the ToolBox —
   * subclass fields would not be initialized yet at that point.
   */
  constructor(
    role: AgentRole,
    title: string,
    protected readonly deps: AgentDeps,
  ) {
    this.role = role;
    this.title = title;
    this.bus = deps.bus;
    this.logger = deps.logger;
    this.permissions = deps.permissions;
    this.approvals = deps.approvals;
    this.memory = deps.memory;
    this.provider = deps.provider;
    this.tools = new ToolBox({
      bus: deps.bus,
      permissions: deps.permissions,
      approvals: deps.approvals,
      role,
      workspace: deps.workspace,
      execAllowlist: deps.execAllowlist,
    });
    this.bus.emit("agent.registered", `agent online: ${role} (${title})`, {
      level: "info",
      agentId: role,
      data: { capabilities: this.permissions.capabilitiesOf(role) },
    });
  }

  /** Deliver a message; resolves with the agent's reply (for `assign`). */
  deliver(message: AgentMessage): Promise<AgentMessage> {
    if (this.stopped) {
      return Promise.reject(new Error(`agent ${this.role} is stopped`));
    }
    return new Promise<AgentMessage>((resolve, reject) => {
      this.queue.push({ message, resolve, reject });
      this.bus.emit("agent.message", `${message.from} → ${message.type} → ${this.role}: ${summarize(message)}`, {
        level: "debug",
        agentId: this.role,
        taskId: message.taskId,
        stepId: message.stepId,
        data: { id: message.id, type: message.type, from: message.from },
      });
      void this.pump();
    });
  }

  /** Fire-and-forget message to another agent (used for discussion). */
  sendTo(other: Agent | undefined, type: MessageType, payload: unknown, taskId?: string): void {
    if (!other || other === this) return;
    void other.deliver({
      id: `msg-${msgSeq++}`,
      from: this.role,
      to: other.role,
      type,
      taskId,
      payload,
      ts: new Date().toISOString(),
    });
  }

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const entry = this.queue.shift()!;
        this.status = "busy";
        this.currentStepId = entry.message.stepId;
        this.lastActivityAt = new Date().toISOString();
        this.bus.emit("agent.busy", `${this.role} handling ${entry.message.type}`, {
          level: "debug",
          agentId: this.role,
          taskId: entry.message.taskId,
          stepId: entry.message.stepId,
        });
        try {
          const reply = await this.handle(entry.message);
          this.messagesHandled += 1;
          entry.resolve(reply);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          this.bus.emit("agent.error", `${this.role} failed: ${error.message}`, {
            level: "error",
            agentId: this.role,
            taskId: entry.message.taskId,
            stepId: entry.message.stepId,
          });
          entry.reject(error);
        } finally {
          this.status = this.stopped ? "stopped" : "idle";
          this.currentStepId = undefined;
          this.lastActivityAt = new Date().toISOString();
          this.bus.emit("agent.idle", `${this.role} idle`, {
            level: "debug",
            agentId: this.role,
          });
        }
      }
    } finally {
      this.processing = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.status = "stopped";
    for (const entry of this.queue.splice(0)) {
      entry.reject(new Error(`agent ${this.role} stopped`));
    }
  }

  /** Handle one message. `assign` must resolve to a StepResult-carrying reply. */
  protected abstract handle(message: AgentMessage): Promise<AgentMessage>;

  /** Standard reply helper for assign messages. */
  protected reply(
    request: AgentMessage,
    payload: { result: StepResult; data?: Record<string, unknown> },
  ): AgentMessage {
    return {
      id: `msg-${msgSeq++}`,
      from: this.role,
      to: request.from,
      type: "result",
      taskId: request.taskId,
      stepId: request.stepId,
      payload,
      ts: new Date().toISOString(),
    };
  }

  /** Build an assign message (used by the orchestrator). */
  static assignMessage(
    from: string,
    to: AgentRole,
    step: StepState,
    task: TaskState,
    payload: Record<string, unknown>,
  ): AgentMessage {
    return {
      id: `msg-${msgSeq++}`,
      from,
      to,
      type: "assign",
      taskId: task.id,
      stepId: step.id,
      payload,
      ts: new Date().toISOString(),
    };
  }
}

function summarize(message: AgentMessage): string {
  const p = message.payload as Record<string, unknown> | undefined;
  if (message.type === "assign" && p && typeof p.goal === "string") return p.goal.slice(0, 120);
  if (message.type === "bug" && p && typeof p.error === "string") return p.error.slice(0, 120);
  if (message.type === "review" && p && typeof p.notes === "string") return p.notes.slice(0, 120);
  return JSON.stringify(p ?? {}).slice(0, 120);
}
