/**
 * Task / Step model.
 *
 * A Task is a directed acyclic graph (DAG) of Steps. Steps declare their
 * dependencies (`deps`); the scheduler only releases a step once every
 * dependency has completed successfully. Steps carry a priority (higher runs
 * first among ready steps) and a `kind` that maps to the agent role that
 * executes them.
 *
 * The DAG is validated on creation: unknown deps and cycles are rejected with
 * a precise error — the system never silently runs an inconsistent plan.
 */

export type StepKind =
  | "plan" // architect: decompose / refine the plan
  | "implement" // engineer: produce code / artifacts
  | "test" // qa: run real tests
  | "fix" // debugger: repair failing code
  | "review" // reviewer: run acceptance validation
  | "report" // architect: assemble the final documented report
  | "custom"; // dispatched to an explicitly named agent

export type AgentRole = "architect" | "engineer" | "qa" | "debugger" | "reviewer";

export type StepStatus =
  | "pending"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

export type TaskStatus = "pending" | "running" | "completed" | "failed" | "stopped";

export interface StepSpec {
  id: string;
  title: string;
  kind: StepKind;
  /** ids of steps that must complete before this one starts. */
  deps?: string[];
  /** Higher value = earlier among ready steps. Default 0. */
  priority?: number;
  /** Explicit agent override (used for kind=custom, or to pin a role). */
  agent?: AgentRole;
  /** Step-specific input (goal text, command, files, ...). */
  payload?: Record<string, unknown>;
  /** Retries before the step is considered failed. Default 1. */
  maxAttempts?: number;
  /** Marked steps require human approval before execution (see approvals.ts). */
  sensitive?: boolean;
  /** When true a failure does not fail the whole task. Default false. */
  allowFailure?: boolean;
}

export interface TaskSpec {
  id?: string;
  title: string;
  description: string;
  steps: StepSpec[];
  /** Acceptance criteria evaluated by the validation pipeline. */
  acceptance?: AcceptanceCriterion[];
  /** Workspace sub-directory (defaults to the system workspace). */
  workspace?: string;
  /** Max automatic test->fix->retest rounds. Default 3. */
  maxFixRounds?: number;
  metadata?: Record<string, unknown>;
}

export type AcceptanceCriterion =
  | { type: "file.exists"; path: string; description?: string }
  | { type: "regex.inFile"; path: string; pattern: string; description?: string }
  | { type: "command.exit0"; command: string; cwd?: string; description?: string }
  | { type: "test.pass"; description?: string }
  | { type: "review.approved"; description?: string }
  | { type: "minStepsCompleted"; min: number; description?: string };

export interface StepState {
  /** Convenience copy of spec.id. */
  id: string;
  spec: StepSpec;
  status: StepStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  /** Agent that executed (or is executing) the step. */
  assignedTo?: AgentRole;
  /** Result summary produced by the agent. */
  result?: StepResult;
  error?: string;
}

export interface StepResult {
  status: "completed" | "failed";
  summary: string;
  /** Files written by this step (workspace-relative). */
  artifacts?: string[];
  data?: Record<string, unknown>;
}

export interface TaskState {
  id: string;
  spec: TaskSpec;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  steps: Map<string, StepState>;
  order: string[];
  fixRounds: number;
  error?: string;
  reportPath?: string;
  /**
   * Test-step ids whose automatic fix loop is still open. While a loop is
   * open, non-`fix` dependents of the failed test are held back (so report /
   * review cannot run against stale results). See depsSatisfied.
   */
  openFixLoops: Set<string>;
  /** retest-step id → root test-step id of its fix chain. */
  fixLoopRoots: Map<string, string>;
}

/** Thrown for invalid DAGs / malformed specs. */
export class TaskSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskSpecError";
  }
}

const ID_RE = /^[a-z0-9][a-z0-9-_]*$/i;

/**
 * Canonical step-spec normalization:
 *  - default maxAttempts = 1,
 *  - TEST STEPS ARE ALWAYS SOFT (allowFailure): a failing test is handled by
 *    the automatic fix loop and the final validation gate — it never aborts
 *    the DAG by itself. Validation is the authority on whether a task passes.
 */
export function normalizeStepSpec(step: StepSpec): StepSpec {
  return {
    maxAttempts: 1,
    ...step,
    deps: step.deps ? [...step.deps] : [],
    allowFailure: step.kind === "test" ? true : (step.allowFailure ?? false),
  };
}

/**
 * Validate a TaskSpec and build the initial TaskState.
 * Throws TaskSpecError with an actionable message on any structural problem.
 */
export function buildTask(spec: TaskSpec, id: string): TaskState {
  if (!spec.title || !spec.title.trim()) throw new TaskSpecError("task.title is required");
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
    throw new TaskSpecError("task.steps must be a non-empty array");
  }

  const steps = new Map<string, StepState>();
  const order: string[] = [];

  for (const step of spec.steps) {
    if (!step.id || !ID_RE.test(step.id)) {
      throw new TaskSpecError(`invalid step id: ${JSON.stringify(step.id)}`);
    }
    if (steps.has(step.id)) throw new TaskSpecError(`duplicate step id: ${step.id}`);
    if (!step.title?.trim()) throw new TaskSpecError(`step ${step.id}: title is required`);
    steps.set(step.id, {
      id: step.id,
      spec: normalizeStepSpec(step),
      status: "pending",
      attempts: 0,
    });
    order.push(step.id);
  }

  // Dependency resolution: existence + cycle detection (Kahn's algorithm).
  for (const state of steps.values()) {
    for (const dep of state.spec.deps ?? []) {
      if (!steps.has(dep)) {
        throw new TaskSpecError(`step ${state.spec.id} depends on unknown step "${dep}"`);
      }
      if (dep === state.spec.id) {
        throw new TaskSpecError(`step ${state.spec.id} depends on itself`);
      }
    }
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of steps.keys()) {
    indegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const state of steps.values()) {
    for (const dep of state.spec.deps ?? []) {
      indegree.set(state.spec.id, (indegree.get(state.spec.id) ?? 0) + 1);
      dependents.get(dep)!.push(state.spec.id);
    }
  }

  const queue = [...steps.keys()].filter((id) => indegree.get(id) === 0);
  const topo: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    topo.push(id);
    for (const child of dependents.get(id)!) {
      const left = indegree.get(child)! - 1;
      indegree.set(child, left);
      if (left === 0) queue.push(child);
    }
  }
  if (topo.length !== steps.size) {
    const stuck = [...steps.keys()].filter((id) => !topo.includes(id));
    throw new TaskSpecError(`dependency cycle detected among steps: ${stuck.join(", ")}`);
  }

  return {
    id,
    spec: {
      maxFixRounds: 3,
      ...spec,
      steps: spec.steps.map((s) => ({ maxAttempts: 1, ...s })),
    },
    status: "pending",
    createdAt: new Date().toISOString(),
    steps,
    order: topo, // topological execution order (used for reporting)
    fixRounds: 0,
    openFixLoops: new Set(),
    fixLoopRoots: new Map(),
  };
}

/**
 * True when every dependency of `stepId` is satisfied:
 * completed, or failed-but-`allowFailure` (a tolerated failure still unblocks
 * dependents, which then see the failure in the dependency's result) —
 * UNLESS an automatic fix loop is still open for that failed test and the
 * caller is not itself a `fix` step (fix steps address the failure; report and
 * review steps must wait for the loop to resolve so they never validate stale
 * results).
 */
export function depsSatisfied(task: TaskState, stepId: string): boolean {
  const state = task.steps.get(stepId)!;
  const callerIsFix = state.spec.kind === "fix";
  return (state.spec.deps ?? []).every((dep) => {
    const d = task.steps.get(dep)!;
    if (d.status === "completed") return true;
    if (d.status === "failed" && d.spec.allowFailure === true) {
      if (!callerIsFix && task.openFixLoops.has(d.id)) return false;
      return true;
    }
    return false;
  });
}

/**
 * Dynamically append steps to a running task's DAG (used by the architect's
 * plan step and the automatic test→fix→retest loop).
 *
 * Validates: unique ids, known deps, no cycles. Re-computes the topological
 * order; throws TaskSpecError on any violation (the running task is then
 * failed by the orchestrator rather than executing an inconsistent plan).
 */
export function addSteps(task: TaskState, specs: StepSpec[]): void {
  if (specs.length === 0) return;

  const pending: StepState[] = [];
  for (const spec of specs) {
    if (!spec.id || !ID_RE.test(spec.id)) {
      throw new TaskSpecError(`invalid step id: ${JSON.stringify(spec.id)}`);
    }
    if (task.steps.has(spec.id)) throw new TaskSpecError(`duplicate step id: ${spec.id}`);
    if (!spec.title?.trim()) throw new TaskSpecError(`step ${spec.id}: title is required`);
    pending.push({
      id: spec.id,
      spec: normalizeStepSpec(spec),
      status: "pending",
      attempts: 0,
    });
  }

  // Deps must resolve against existing steps or steps added in this batch.
  const batchIds = new Set(pending.map((p) => p.spec.id));
  for (const state of pending) {
    for (const dep of state.spec.deps ?? []) {
      if (dep === state.spec.id) throw new TaskSpecError(`step ${state.spec.id} depends on itself`);
      if (!task.steps.has(dep) && !batchIds.has(dep)) {
        throw new TaskSpecError(`step ${state.spec.id} depends on unknown step "${dep}"`);
      }
    }
  }

  for (const state of pending) task.steps.set(state.spec.id, state);

  // Re-run Kahn's algorithm over the whole graph to reject cycles.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of task.steps.keys()) {
    indegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const state of task.steps.values()) {
    for (const dep of state.spec.deps ?? []) {
      indegree.set(state.spec.id, (indegree.get(state.spec.id) ?? 0) + 1);
      dependents.get(dep)!.push(state.spec.id);
    }
  }
  const queue = [...task.steps.keys()].filter((id) => indegree.get(id) === 0);
  const topo: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    topo.push(id);
    for (const child of dependents.get(id)!) {
      const left = indegree.get(child)! - 1;
      indegree.set(child, left);
      if (left === 0) queue.push(child);
    }
  }
  if (topo.length !== task.steps.size) {
    const stuck = [...task.steps.keys()].filter((id) => !topo.includes(id));
    throw new TaskSpecError(`dependency cycle detected among steps: ${stuck.join(", ")}`);
  }
  task.order = topo;
}

/** Steps that are pending and whose dependencies are all completed. */
export function readySteps(task: TaskState): StepState[] {
  return task.order
    .map((id) => task.steps.get(id)!)
    .filter((s) => s.status === "pending" && depsSatisfied(task, s.id));
}

/** Human-readable progress for logs / dashboard. */
export function progress(task: TaskState): { done: number; total: number; running: number } {
  let done = 0;
  let running = 0;
  for (const s of task.steps.values()) {
    if (s.status === "completed") done++;
    if (s.status === "running") running++;
  }
  return { done, total: task.steps.size, running };
}
