import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ProjectMemory, tokenize } from "../src/core/memory.js";
import { EventBus } from "../src/core/events.js";

describe("ProjectMemory", () => {
  it("stores, lists and filters records", () => {
    const mem = new ProjectMemory();
    mem.recordDecision("chose TAP parser", "node:test emits TAP with --test-reporter=tap", {
      taskId: "t1",
    });
    mem.recordError("syntax bug", "unexpected token at line 4", { taskId: "t1" });
    mem.recordResult("built module", "wrote src/calc.js", { taskId: "t2" });

    assert.equal(mem.size, 3);
    assert.equal(mem.list({ kind: "decision" }).length, 1);
    assert.equal(mem.list({ taskId: "t1" }).length, 2);
    assert.equal(mem.list({ kind: "error", taskId: "t2" }).length, 0);
  });

  it("search ranks relevant records above irrelevant ones", () => {
    const mem = new ProjectMemory();
    mem.recordDecision("database migration", "we migrated postgres to a new schema for orders");
    mem.recordResult("css styling", "the button now uses a rounded border and hover state");
    mem.recordError("parser failure", "the TAP parser mishandled nested yaml diagnostics");
    mem.recordError("yaml parse crash", "another parser issue while reading yaml blocks");
    mem.add({ kind: "note", title: "misc", body: "unrelated gardening tips" });

    const hits = mem.search("tap parser failure");
    assert.ok(hits.length >= 2, `expected >=2 hits, got ${hits.length}`);
    assert.match(hits[0].record.title, /parser failure/);
    assert.ok(hits[0].score > hits[hits.length - 1].score);
    // Irrelevant records must not appear at all.
    assert.ok(!hits.some((h) => h.record.title === "css styling"));
  });

  it("empty query returns most recent records", () => {
    const mem = new ProjectMemory();
    mem.add({ kind: "note", title: "first", body: "a" });
    mem.add({ kind: "note", title: "second", body: "b" });
    const hits = mem.search("", 5);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].record.title, "second");
  });

  it("persists to disk and reloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "ares-mem-"));
    try {
      const file = join(dir, "memory.json");
      const m1 = new ProjectMemory({ file });
      m1.recordDecision("persisted decision", "this must survive a restart", { taskId: "t9" });
      assert.ok(readFileSync(file, "utf8").includes("persisted decision"));

      const m2 = new ProjectMemory({ file });
      assert.equal(m2.size, 1);
      assert.equal(m2.list()[0].title, "persisted decision");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("quarantines a corrupt file instead of silently losing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ares-mem-"));
    try {
      const file = join(dir, "memory.json");
      writeFileSync(file, "{not json", "utf8");
      const mem = new ProjectMemory({ file });
      assert.equal(mem.size, 0);
      mem.recordDecision("after corruption", "still works");
      assert.equal(new ProjectMemory({ file }).size, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits memory.written events on the bus", () => {
    const bus = new EventBus();
    const mem = new ProjectMemory({ bus });
    mem.recordResult("r", "body");
    const ev = bus.history().find((e) => e.type === "memory.written");
    assert.ok(ev);
    assert.match(ev!.message, /memory\[result\]/);
  });

  it("contextPack truncates to the requested budget", () => {
    const mem = new ProjectMemory();
    for (let i = 0; i < 30; i++) {
      mem.add({ kind: "result", title: `result ${i}`, body: "x".repeat(500) });
    }
    const pack = mem.contextPack("result", 400);
    assert.ok(pack.length <= 400, `pack was ${pack.length} chars`);
    assert.ok(pack.length > 0);
  });

  it("tokenize strips stopwords and punctuation", () => {
    const tokens = tokenize("The TAP parser, and the YAML diagnostics!");
    assert.ok(tokens.includes("tap"));
    assert.ok(tokens.includes("parser"));
    assert.ok(!tokens.includes("the"));
    assert.ok(!tokens.includes("and"));
  });
});
