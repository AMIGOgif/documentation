/**
 * Permission model.
 *
 * Each agent role gets an explicit capability set. Tools (fs, exec, network,
 * memory, validation) check `can(role, capability)` before acting — a role
 * without the capability gets a hard denial, not a silent no-op.
 *
 * Sensitive capabilities additionally route through the approval gate
 * (approvals.ts), giving the "review before any sensitive external action"
 * requirement a single enforcement point.
 */

import type { AgentRole } from "./task.js";

export type Capability =
  | "fs.read"
  | "fs.write" // writes confined to the task workspace
  | "fs.delete"
  | "exec" // spawn child processes
  | "net" // outbound network requests
  | "memory.read"
  | "memory.write"
  | "task.read"
  | "task.dispatch" // create / re-open steps
  | "validation.run"
  | "review.verdict"
  | "report.write";

/**
 * Capabilities considered sensitive: every use requires human approval
 * unless the concrete action is covered by the exec allow-list.
 */
export const SENSITIVE_CAPABILITIES: Capability[] = ["fs.delete", "net", "exec"];

const ROLE_CAPABILITIES: Record<AgentRole, Capability[]> = {
  // Planner: read-mostly, writes decisions to memory, may dispatch steps.
  architect: ["fs.read", "memory.read", "memory.write", "task.read", "task.dispatch", "report.write"],
  // Engineer: implements artifacts inside the workspace.
  engineer: ["fs.read", "fs.write", "memory.read", "memory.write", "task.read"],
  // QA: runs tests (exec) and reads results.
  qa: ["fs.read", "exec", "memory.read", "memory.write", "task.read"],
  // Debugger: repairs code, re-runs tests.
  debugger: ["fs.read", "fs.write", "exec", "memory.read", "memory.write", "task.read"],
  // Reviewer: verifies, never mutates artifacts, issues verdicts.
  reviewer: ["fs.read", "memory.read", "memory.write", "task.read", "validation.run", "review.verdict"],
};

export class PermissionError extends Error {
  constructor(
    public readonly role: AgentRole,
    public readonly capability: Capability,
  ) {
    super(`permission denied: role "${role}" lacks capability "${capability}"`);
    this.name = "PermissionError";
  }
}

export class Permissions {
  private readonly grants: Record<AgentRole, Set<Capability>>;

  constructor(overrides: Partial<Record<AgentRole, Capability[]>> = {}) {
    this.grants = {} as Record<AgentRole, Set<Capability>>;
    for (const role of Object.keys(ROLE_CAPABILITIES) as AgentRole[]) {
      this.grants[role] = new Set(overrides[role] ?? ROLE_CAPABILITIES[role]);
    }
  }

  can(role: AgentRole, capability: Capability): boolean {
    return this.grants[role]?.has(capability) ?? false;
  }

  /** Throwing variant used at the tool boundary. */
  require(role: AgentRole, capability: Capability): void {
    if (!this.can(role, capability)) throw new PermissionError(role, capability);
  }

  capabilitiesOf(role: AgentRole): Capability[] {
    return [...(this.grants[role] ?? [])];
  }

  /** True when using the capability needs the approval gate (before allow-list check). */
  isSensitive(capability: Capability): boolean {
    return SENSITIVE_CAPABILITIES.includes(capability);
  }
}
