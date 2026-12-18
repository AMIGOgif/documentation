import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApprovalManager } from "../src/core/approvals.js";
import { EventBus } from "../src/core/events.js";

describe("ApprovalManager (fail-closed gate)", () => {
  it("resolves when a human approves", async () => {
    const bus = new EventBus();
    const mgr = new ApprovalManager({ bus, timeoutMs: 5000 });
    const promise = mgr.request({
      action: "exec: curl https://example.com",
      requestedBy: "qa",
      risk: "high",
    });
    const pending = mgr.pendingRequests();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "pending");
    assert.ok(bus.history().some((e) => e.type === "approval.requested"));

    const decided = mgr.decide(pending[0].id, "approved", "human", "looks safe");
    assert.ok(decided);
    assert.equal(await promise, "approved");
    assert.equal(mgr.pendingRequests().length, 0);
    assert.equal(mgr.get(pending[0].id)?.decidedBy, "human");
    assert.ok(bus.history().some((e) => e.type === "approval.decided"));
  });

  it("resolves rejected when a human rejects", async () => {
    const bus = new EventBus();
    const mgr = new ApprovalManager({ bus, timeoutMs: 5000 });
    const promise = mgr.request({ action: "fs.delete: /x", requestedBy: "engineer" });
    const id = mgr.pendingRequests()[0].id;
    mgr.decide(id, "rejected", "human", "no");
    assert.equal(await promise, "rejected");
  });

  it("FAIL-CLOSED: times out to rejected without any human decision", async () => {
    const bus = new EventBus();
    const mgr = new ApprovalManager({ bus, timeoutMs: 60 });
    const promise = mgr.request({ action: "exec: rm -rf build", requestedBy: "debugger" });
    assert.equal(await promise, "rejected");
    assert.equal(mgr.pendingRequests().length, 0);
    const timeoutEvent = bus.history().find((e) => e.type === "approval.decided");
    assert.ok(timeoutEvent);
    assert.equal((timeoutEvent!.data as { status: string }).status, "timeout");
  });

  it("decide() on an unknown or already-decided id returns false", async () => {
    const mgr = new ApprovalManager({ bus: new EventBus(), timeoutMs: 5000 });
    assert.equal(mgr.decide("nope", "approved"), false);
    const promise = mgr.request({ action: "a", requestedBy: "qa" });
    const id = mgr.pendingRequests()[0].id;
    assert.equal(mgr.decide(id, "approved"), true);
    assert.equal(mgr.decide(id, "rejected"), false); // already decided
    await promise;
  });

  it("rejectAll() fails every pending request (used on system stop)", async () => {
    const mgr = new ApprovalManager({ bus: new EventBus(), timeoutMs: 5000 });
    const p1 = mgr.request({ action: "a", requestedBy: "qa" });
    const p2 = mgr.request({ action: "b", requestedBy: "qa" });
    mgr.rejectAll("system stopped");
    assert.equal(await p1, "rejected");
    assert.equal(await p2, "rejected");
    assert.equal(mgr.pendingRequests().length, 0);
  });

  it("keeps a full audit history", async () => {
    const mgr = new ApprovalManager({ bus: new EventBus(), timeoutMs: 5000 });
    const p = mgr.request({ action: "x", requestedBy: "qa" });
    mgr.decide(mgr.pendingRequests()[0].id, "approved");
    await p;
    assert.equal(mgr.allRecords().length, 1);
    assert.equal(mgr.allRecords()[0].status, "approved");
  });
});
