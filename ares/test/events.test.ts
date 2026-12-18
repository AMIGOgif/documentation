import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventBus } from "../src/core/events.js";

describe("EventBus", () => {
  it("assigns monotonic ids and timestamps", () => {
    const bus = new EventBus();
    const a = bus.emit("log", "one");
    const b = bus.emit("log", "two");
    assert.equal(a.id, 1);
    assert.equal(b.id, 2);
    assert.ok(!Number.isNaN(Date.parse(a.ts)));
    assert.ok(b.id > a.id);
  });

  it("fans out to all listeners and supports unsubscribe", () => {
    const bus = new EventBus();
    const seen1: string[] = [];
    const seen2: string[] = [];
    const off1 = bus.on((e) => seen1.push(e.message));
    bus.on((e) => seen2.push(e.message));
    bus.emit("log", "m1");
    bus.emit("log", "m2");
    off1();
    bus.emit("log", "m3");
    assert.deepEqual(seen1, ["m1", "m2"]);
    assert.deepEqual(seen2, ["m1", "m2", "m3"]);
    assert.equal(bus.listenerCount, 1);
  });

  it("isolates listener errors — a throwing listener never breaks the emitter", () => {
    const bus = new EventBus();
    const good: string[] = [];
    bus.on(() => {
      throw new Error("boom");
    });
    bus.on((e) => good.push(e.message));
    const ev = bus.emit("log", "survives");
    assert.equal(ev.message, "survives");
    assert.deepEqual(good, ["survives"]);
  });

  it("replays events since an id for late subscribers", () => {
    const bus = new EventBus();
    bus.emit("log", "a");
    bus.emit("log", "b");
    bus.emit("log", "c");
    const replay = bus.since(1);
    assert.deepEqual(
      replay.map((e) => e.message),
      ["b", "c"],
    );
  });

  it("bounds the replay buffer", () => {
    const bus = new EventBus({ bufferSize: 5 });
    for (let i = 0; i < 20; i++) bus.emit("log", `e${i}`);
    const history = bus.history();
    assert.equal(history.length, 5);
    assert.equal(history[0].message, "e15");
    assert.equal(history[4].message, "e19");
  });

  it("carries typed metadata (task/step/agent/level)", () => {
    const bus = new EventBus();
    const ev = bus.emit("step.failed", "nope", {
      level: "error",
      taskId: "t1",
      stepId: "s1",
      agentId: "qa",
      data: { x: 1 },
    });
    assert.equal(ev.level, "error");
    assert.equal(ev.taskId, "t1");
    assert.equal(ev.stepId, "s1");
    assert.equal(ev.agentId, "qa");
    assert.deepEqual(ev.data, { x: 1 });
  });
});
