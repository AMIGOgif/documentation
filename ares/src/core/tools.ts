/**
 * ToolBox — the single tool boundary every agent goes through.
 *
 * Responsibilities:
 *  - Enforce the permission model (permissions.ts) for fs/exec/memory access,
 *    scoped to the task workspace (no path escapes).
 *  - Route sensitive operations through the approval gate (approvals.ts):
 *    exec commands outside the allow-list, network and deletes require human
 *    approval — fail-closed on timeout.
 *  - Log every tool use as `tool.exec` / related events for the live log.
 *
 * The Toolbox is intentionally the ONLY way agents touch the outside world;
 * that makes the review-before-sensitive-action requirement enforceable in
 * one place instead of scattered checks.
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, relative, resolve, isAbsolute } from "node:path";
import type { ApprovalManager } from "./approvals.js";
import type { EventBus } from "./events.js";
import type { Permissions } from "./permissions.js";
import type { AgentRole } from "./task.js";
import { runTests, type RunTestsOptions, type TestReport } from "./testing.js";

export interface ToolBoxOptions {
  bus: EventBus;
  permissions: Permissions;
  approvals: ApprovalManager;
  role: AgentRole;
  /** Absolute workspace root; all fs access is confined to it. */
  workspace: string;
  /**
   * Commands allowed without approval (agent-initiated exec only).
   * Task-spec commands are pre-authorized by the human who submitted them.
   */
  execAllowlist?: string[];
  /** Default test command timeout. */
  testTimeoutMs?: number;
}

export const DEFAULT_EXEC_ALLOWLIST = [
  "node --test",
  "node --check",
  "npm test",
  "npm run test",
  "npx tsc",
  "tsc",
];

export class ApprovalDeniedError extends Error {
  constructor(action: string, reason: string) {
    super(`approval denied for "${action}": ${reason}`);
    this.name = "ApprovalDeniedError";
  }
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export class ToolBox {
  private readonly bus: EventBus;
  private readonly permissions: Permissions;
  private readonly approvals: ApprovalManager;
  private readonly role: AgentRole;
  private readonly workspace: string;
  private readonly execAllowlist: string[];
  private readonly testTimeoutMs: number;

  constructor(options: ToolBoxOptions) {
    this.bus = options.bus;
    this.permissions = options.permissions;
    this.approvals = options.approvals;
    this.role = options.role;
    this.workspace = resolve(options.workspace);
    this.execAllowlist = options.execAllowlist ?? DEFAULT_EXEC_ALLOWLIST;
    this.testTimeoutMs = options.testTimeoutMs ?? 60_000;
  }

  /** Resolve a workspace-relative path, rejecting escapes outside the workspace. */
  private resolvePath(relPath: string): string {
    if (isAbsolute(relPath)) {
      throw new ToolError(`absolute paths are not allowed: ${relPath}`);
    }
    const abs = resolve(this.workspace, normalize(relPath));
    const rel = relative(this.workspace, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new ToolError(`path escapes workspace: ${relPath}`);
    }
    return abs;
  }

  async readFile(relPath: string): Promise<string> {
    this.permissions.require(this.role, "fs.read");
    const abs = this.resolvePath(relPath);
    try {
      return await readFile(abs, "utf8");
    } catch (err) {
      throw new ToolError(`read failed for ${relPath}: ${(err as Error).message}`);
    }
  }

  async writeFile(relPath: string, content: string): Promise<string> {
    this.permissions.require(this.role, "fs.write");
    const abs = this.resolvePath(relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
    this.bus.emit("log", `fs.write → ${relPath} (${content.length} bytes)`, {
      level: "debug",
      agentId: this.role,
    });
    return relPath;
  }

  async listFiles(relPath = "."): Promise<string[]> {
    this.permissions.require(this.role, "fs.read");
    const abs = this.resolvePath(relPath);
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const rel = relative(this.workspace, full);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          await walk(full);
        } else {
          out.push(rel);
        }
      }
    };
    await walk(abs);
    return out.sort();
  }

  /** Destructive delete — always sensitive, always gated. */
  async deletePath(relPath: string, reason: string): Promise<void> {
    this.permissions.require(this.role, "fs.delete");
    const abs = this.resolvePath(relPath);
    const decision = await this.approvals.request({
      action: `fs.delete: ${relPath}`,
      detail: reason,
      requestedBy: this.role,
      risk: "high",
    });
    if (decision !== "approved") throw new ApprovalDeniedError(`fs.delete ${relPath}`, decision);
    await rm(abs, { recursive: true, force: true });
  }

  /**
   * Run a test command for real.
   *
   * Flow: capability check → allow-list check → (if not allow-listed) approval
   * gate → spawn + TAP parse.
   */
  async runTestCommand(
    command: string,
    extra: Omit<RunTestsOptions, "command" | "cwd" | "bus" | "role"> = {},
  ): Promise<TestReport> {
    this.permissions.require(this.role, "exec");

    const allowed = this.execAllowlist.some(
      (prefix) => command === prefix || command.startsWith(`${prefix} `) || command.startsWith(`${prefix}\t`),
    );
    if (!allowed) {
      this.bus.emit("tool.exec", `exec not allow-listed → approval required: ${command}`, {
        level: "warn",
        agentId: this.role,
      });
      const decision = await this.approvals.request({
        action: `exec: ${command}`,
        detail: `agent "${this.role}" wants to run a command outside the allow-list`,
        requestedBy: this.role,
        risk: "medium",
      });
      if (decision !== "approved") {
        throw new ApprovalDeniedError(`exec: ${command}`, decision);
      }
    }

    this.bus.emit("tool.exec", `exec: ${command}`, { level: "info", agentId: this.role });
    return runTests({
      command,
      cwd: this.workspace,
      timeoutMs: this.testTimeoutMs,
      ...extra,
      bus: this.bus,
    });
  }

  /** Check whether a command would be auto-allowed (used by UI/tests). */
  isAllowListed(command: string): boolean {
    return this.execAllowlist.some(
      (prefix) => command === prefix || command.startsWith(`${prefix} `),
    );
  }
}
