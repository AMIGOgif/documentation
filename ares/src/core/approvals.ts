/**
 * Approval gate for sensitive actions.
 *
 * Any sensitive operation (non-allow-listed exec, network, delete, or a step
 * marked `sensitive`) must pass through `request()`. The call suspends until:
 *   - a human decides via the Dashboard / CLI (`decide(id, "approved"|"rejected")`), or
 *   - the timeout elapses.
 *
 * Policy is FAIL-CLOSED: a timeout resolves to "rejected", so an unattended
 * system never performs a sensitive external action by default.
 */
import type { EventBus } from "./events.js";

export type ApprovalDecision = "approved" | "rejected";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "timeout";

export interface ApprovalRequest {
  id: string;
  /** What wants to happen, e.g. "exec: rm -rf build". */
  action: string;
  detail?: string;
  /** Agent / step requesting it. */
  requestedBy: string;
  taskId?: string;
  stepId?: string;
  /** Risk hint shown in the UI: "low" | "medium" | "high". */
  risk?: "low" | "medium" | "high";
}

export interface ApprovalRecord extends ApprovalRequest {
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
}

export interface ApprovalManagerOptions {
  bus: EventBus;
  /** Milliseconds before an unanswered request is rejected. Default 120000. */
  timeoutMs?: number;
}

interface PendingEntry {
  record: ApprovalRecord;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalManager {
  private readonly bus: EventBus;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly history: ApprovalRecord[] = [];
  private seq = 1;

  constructor(options: ApprovalManagerOptions) {
    this.bus = options.bus;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  /**
   * Request approval for a sensitive action. Resolves with the human decision;
   * timeout resolves to "rejected" (fail-closed) and emits `approval.timeout`.
   */
  request(request: Omit<ApprovalRequest, "id">): Promise<ApprovalDecision> {
    const id = `apr-${this.seq++}`;
    const record: ApprovalRecord = {
      ...request,
      id,
      status: "pending",
      requestedAt: new Date().toISOString(),
      risk: request.risk ?? "medium",
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.finish(id, "rejected", "system", "timeout (fail-closed)", "timeout");
      }, this.timeoutMs);
      this.pending.set(id, { record, resolve, timer });
      this.history.push(record);
      this.bus.emit("approval.requested", `approval required: ${record.action}`, {
        level: "warn",
        taskId: record.taskId,
        stepId: record.stepId,
        agentId: record.requestedBy,
        data: { ...record },
      });
    });
  }

  /** Record a human decision (from Dashboard or CLI). Returns false if unknown/already decided. */
  decide(id: string, decision: ApprovalDecision, decidedBy = "human", reason?: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.finish(id, decision, decidedBy, reason, decision);
    return true;
  }

  private finish(
    id: string,
    decision: ApprovalDecision,
    decidedBy: string,
    reason: string | undefined,
    status: ApprovalStatus,
  ): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.record.status = status;
    entry.record.decidedAt = new Date().toISOString();
    entry.record.decidedBy = decidedBy;
    entry.record.reason = reason;
    this.bus.emit("approval.decided", `approval ${status}: ${entry.record.action}`, {
      level: status === "approved" ? "info" : "warn",
      taskId: entry.record.taskId,
      stepId: entry.record.stepId,
      data: { id, status, decidedBy, reason },
    });
    entry.resolve(decision);
  }

  pendingRequests(): ApprovalRecord[] {
    return [...this.pending.values()].map((e) => ({ ...e.record }));
  }

  allRecords(): ApprovalRecord[] {
    return this.history.map((r) => ({ ...r }));
  }

  get(id: string): ApprovalRecord | undefined {
    const found = this.history.find((r) => r.id === id);
    return found ? { ...found } : undefined;
  }

  /** Reject everything still pending (used on system stop / shutdown). */
  rejectAll(reason = "system stopped"): void {
    for (const id of [...this.pending.keys()]) {
      this.finish(id, "rejected", "system", reason, "rejected");
    }
  }
}
