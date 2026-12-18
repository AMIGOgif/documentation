/**
 * Structured logger bound to the EventBus.
 *
 * Every log line becomes a `log` event (visible in the Dashboard live log)
 * and is also forwarded to the console for CLI runs.
 */
import type { EventBus, EventLevel, EventType } from "./events.js";

export interface LoggerOptions {
  bus: EventBus;
  /** Mirror events to console. Default true. */
  console?: boolean;
  /** Minimum level written. Default "debug". */
  minLevel?: EventLevel;
}

const LEVEL_ORDER: Record<EventLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogContext {
  taskId?: string;
  stepId?: string;
  agentId?: string;
  type?: EventType;
}

export class Logger {
  private readonly bus: EventBus;
  private readonly mirror: boolean;
  private readonly minLevel: EventLevel;

  constructor(options: LoggerOptions) {
    this.bus = options.bus;
    this.mirror = options.console ?? true;
    this.minLevel = options.minLevel ?? "debug";
  }

  log(level: EventLevel, message: string, context: LogContext = {}, data?: unknown): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
    this.bus.emit(context.type ?? "log", message, {
      level,
      taskId: context.taskId,
      stepId: context.stepId,
      agentId: context.agentId,
      data,
    });
    if (this.mirror) {
      const tag = context.agentId ? `[${context.agentId}]` : "";
      const task = context.taskId ? `{${context.taskId}}` : "";
      const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${tag}${task} ${message}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    }
  }

  debug(message: string, context?: LogContext, data?: unknown): void {
    this.log("debug", message, context, data);
  }
  info(message: string, context?: LogContext, data?: unknown): void {
    this.log("info", message, context, data);
  }
  warn(message: string, context?: LogContext, data?: unknown): void {
    this.log("warn", message, context, data);
  }
  error(message: string, context?: LogContext, data?: unknown): void {
    this.log("error", message, context, data);
  }
}
