/**
 * Central event bus — the single source of truth for ARES's live log.
 *
 * Every subsystem (scheduler, agents, testers, approvals, memory) emits typed
 * events here. The bus keeps a bounded replay buffer so late subscribers (the
 * Dashboard SSE stream, the CLI, tests) can replay history via `since(id)`.
 *
 * Design notes:
 * - Synchronous fan-out with per-listener error isolation (a throwing listener
 *   never breaks the emitter).
 * - Bounded ring buffer (default 5000 events) to keep memory stable on long runs.
 */

export type EventLevel = "debug" | "info" | "warn" | "error";

export type EventType =
  | "system.started"
  | "system.stopped"
  | "system.resumed"
  | "system.shutdown"
  | "task.created"
  | "task.started"
  | "task.step.dag"
  | "step.ready"
  | "step.started"
  | "step.completed"
  | "step.failed"
  | "step.retrying"
  | "step.skipped"
  | "step.reopened"
  | "agent.registered"
  | "agent.status"
  | "agent.message"
  | "agent.busy"
  | "agent.idle"
  | "agent.error"
  | "memory.written"
  | "memory.search"
  | "test.started"
  | "test.finished"
  | "fix.proposed"
  | "fix.applied"
  | "fix.exhausted"
  | "validation.started"
  | "validation.criterion"
  | "validation.passed"
  | "validation.failed"
  | "review.verdict"
  | "approval.requested"
  | "approval.decided"
  | "approval.timeout"
  | "tool.exec"
  | "task.completed"
  | "task.failed"
  | "task.report"
  | "log";

export interface AresEvent {
  /** Monotonic id, unique per bus instance. */
  id: number;
  /** ISO-8601 timestamp. */
  ts: string;
  type: EventType;
  level: EventLevel;
  message: string;
  taskId?: string;
  stepId?: string;
  agentId?: string;
  data?: unknown;
}

export type EventListener = (event: AresEvent) => void;

export interface EventBusOptions {
  /** Max events retained for replay. Default 5000. */
  bufferSize?: number;
}

export class EventBus {
  private readonly buffer: AresEvent[] = [];
  private readonly bufferSize: number;
  private readonly listeners = new Map<Set<EventListener>, { persistent: boolean }>();
  private nextId = 1;

  constructor(options: EventBusOptions = {}) {
    this.bufferSize = options.bufferSize ?? 5000;
  }

  /** Emit an event. Returns the stored event (with assigned id). */
  emit(
    type: EventType,
    message: string,
    extra: Omit<Partial<AresEvent>, "id" | "ts" | "type" | "message"> = {},
  ): AresEvent {
    const event: AresEvent = {
      id: this.nextId++,
      ts: new Date().toISOString(),
      type,
      level: extra.level ?? "info",
      message,
      ...extra,
    };

    this.buffer.push(event);
    if (this.buffer.length > this.bufferSize) {
      this.buffer.splice(0, this.buffer.length - this.bufferSize);
    }

    for (const [set] of this.listeners) {
      for (const listener of [...set]) {
        try {
          listener(event);
        } catch {
          /* listener errors must never break the emitter */
        }
      }
    }
    return event;
  }

  /**
   * Subscribe to events.
   * @param listener called for every new event
   * @param options.persistent when true the subscription survives `off()`
   *                           removal of others; non-persistent listeners are
   *                           dropped on `clearListeners()`.
   * @returns an unsubscribe function.
   */
  on(listener: EventListener, options: { persistent?: boolean } = {}): () => void {
    const set = new Set<EventListener>([listener]);
    this.listeners.set(set, { persistent: options.persistent ?? true });
    return () => this.listeners.delete(set);
  }

  /** Events with id greater than `afterId`, in order (replay for late subscribers). */
  since(afterId: number): AresEvent[] {
    return this.buffer.filter((e) => e.id > afterId);
  }

  /** Snapshot of the retained buffer. */
  history(limit = this.bufferSize): AresEvent[] {
    return this.buffer.slice(-limit);
  }

  clearListeners(): void {
    for (const [set, meta] of [...this.listeners]) {
      if (!meta.persistent) this.listeners.delete(set);
    }
  }

  get lastId(): number {
    return this.nextId - 1;
  }

  get listenerCount(): number {
    let n = 0;
    for (const [set] of this.listeners) n += set.size;
    return n;
  }
}
