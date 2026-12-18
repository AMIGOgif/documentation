import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PermissionError, Permissions, SENSITIVE_CAPABILITIES } from "../src/core/permissions.js";
import type { AgentRole } from "../src/core/task.js";

describe("Permissions", () => {
  const perms = new Permissions();

  const expected: Record<AgentRole, string[]> = {
    architect: ["memory.write", "task.dispatch", "report.write"],
    engineer: ["fs.write"],
    qa: ["exec"],
    debugger: ["fs.write", "exec"],
    reviewer: ["validation.run", "review.verdict"],
  };

  it("grants each role its documented capabilities", () => {
    for (const [role, caps] of Object.entries(expected) as [AgentRole, string[]][]) {
      for (const cap of caps) {
        assert.ok(perms.can(role, cap as never), `${role} should have ${cap}`);
      }
    }
  });

  it("denies cross-role capabilities", () => {
    assert.ok(!perms.can("engineer", "exec"), "engineer must not spawn processes");
    assert.ok(!perms.can("engineer", "review.verdict"), "engineer must not issue verdicts");
    assert.ok(!perms.can("qa", "fs.write"), "qa must not write artifacts");
    assert.ok(!perms.can("reviewer", "fs.write"), "reviewer must not mutate artifacts");
    assert.ok(!perms.can("architect", "exec"), "architect must not exec");
    assert.ok(!perms.can("engineer", "task.dispatch"), "engineer must not extend the DAG");
  });

  it("require() throws PermissionError with role and capability", () => {
    assert.throws(
      () => perms.require("qa", "fs.write"),
      (err: unknown) => {
        assert.ok(err instanceof PermissionError);
        assert.equal(err.role, "qa");
        assert.equal(err.capability, "fs.write");
        assert.match(err.message, /permission denied/);
        return true;
      },
    );
    assert.doesNotThrow(() => perms.require("qa", "exec"));
  });

  it("flags sensitive capabilities for the approval gate", () => {
    assert.ok(perms.isSensitive("exec"));
    assert.ok(perms.isSensitive("net"));
    assert.ok(perms.isSensitive("fs.delete"));
    assert.ok(!perms.isSensitive("fs.write"));
    assert.ok(!perms.isSensitive("memory.write"));
    assert.deepEqual([...SENSITIVE_CAPABILITIES].sort(), ["exec", "fs.delete", "net"]);
  });

  it("supports capability overrides", () => {
    const custom = new Permissions({ engineer: ["fs.write", "exec"] });
    assert.ok(custom.can("engineer", "exec"));
    assert.deepEqual(custom.capabilitiesOf("engineer"), ["fs.write", "exec"]);
  });
});
