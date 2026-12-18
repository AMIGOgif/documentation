/**
 * ARES AI — Autonomous Research and Engineering System
 * Public library surface. See docs/ARCHITECTURE.md for the design.
 */
export { AresSystem, type AresConfig, type TaskOutcome } from "./system.js";
export { EventBus, type AresEvent, type EventType, type EventLevel } from "./core/events.js";
export { Logger } from "./core/logger.js";
export { ProjectMemory, tokenize, type MemoryRecord, type MemoryKind } from "./core/memory.js";
export {
  Permissions,
  PermissionError,
  SENSITIVE_CAPABILITIES,
  type Capability,
} from "./core/permissions.js";
export { ApprovalManager, type ApprovalDecision, type ApprovalRecord } from "./core/approvals.js";
export { Scheduler, type StepHandler } from "./core/scheduler.js";
export {
  buildTask,
  addSteps,
  readySteps,
  depsSatisfied,
  progress,
  TaskSpecError,
  type TaskSpec,
  type TaskState,
  type StepSpec,
  type StepState,
  type StepResult,
  type StepKind,
  type AgentRole,
  type AcceptanceCriterion,
} from "./core/task.js";
export {
  runTests,
  parseTap,
  splitCommand,
  inferTestCommand,
  type TestReport,
  type TestFailure,
} from "./core/testing.js";
export { ValidationPipeline, structuralCheck, type ValidationVerdict } from "./core/validation.js";
export {
  RuleBasedProvider,
  OpenAIProvider,
  createProvider,
  synthesizeModule,
  isSafeExpression,
  balanceBrackets,
  editDistance,
  ProviderError,
  type ReasoningProvider,
} from "./core/provider.js";
export { ToolBox, ApprovalDeniedError, DEFAULT_EXEC_ALLOWLIST } from "./core/tools.js";
export { buildReport, writeReport, type ReportInput } from "./core/report.js";
export { Agent, type AgentMessage, type StepContext, type AgentDeps } from "./agents/base.js";
export {
  ArchitectAgent,
  EngineerAgent,
  QaAgent,
  DebuggerAgent,
  ReviewerAgent,
  createAgents,
} from "./agents/roles.js";
export { createDashboardServer, type DashboardServer, type ServerConfig } from "./server/http.js";
