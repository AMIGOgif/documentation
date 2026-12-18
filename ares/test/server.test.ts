/**
 * Dashboard HTTP server tests — real sockets, real SSE, real approvals.
 */
import assert from "node:assert/strict";
import { get as httpGet, request as httpRequest, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createDashboardServer, type DashboardServer } from "../src/server/http.js";
import type { AresSystem } from "../src/system.js";
import { AresSystem as System } from "../src/system.js";

let system: AresSystem;
let server: DashboardServer;
let dir: string;

function get(path: string): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpGet({ host: "127.0.0.1", port: server.port, path }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
  });
}

function post(path: string, payload: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const data = JSON.stringify(payload);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
    req.end(data);
  });
}

/** Open the SSE stream and collect `ares` events until `match` sees one. */
function collectSse(match: (event: { type: string; message: string }) => boolean, timeoutMs = 8000): Promise<Array<{ type: string; message: string }>> {
  return new Promise((resolvePromise, reject) => {
    const events: Array<{ type: string; message: string }> = [];
    const req = httpGet({ host: "127.0.0.1", port: server.port, path: "/api/stream?after=0" }, (res: IncomingMessage) => {
      if (res.statusCode !== 200) {
        reject(new Error(`stream status ${res.statusCode}`));
        return;
      }
      let buffer = "";
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`stream timeout; got ${events.length} events`));
      }, timeoutMs);
      res.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          try {
            const event = JSON.parse(dataLine.slice(6));
            events.push(event);
            if (match(event)) {
              clearTimeout(timer);
              req.destroy();
              resolvePromise(events);
              return;
            }
          } catch {
            /* ignore malformed frame */
          }
        }
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolvePromise(events);
      });
    });
    req.on("error", (err) => {
      clearTimeout(undefined as unknown as number);
      if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_DESTROYED") reject(err);
    });
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "ares-srv-"));
  system = System.create({
    dataDir: join(dir, "data"),
    workspace: join(dir, "ws"),
    logConsole: false,
    approvalTimeoutMs: 10_000,
  });
  server = await createDashboardServer({ system, port: 0, host: "127.0.0.1" });
});

after(async () => {
  await server.close();
  await system.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

describe("Dashboard HTTP server", () => {
  it("serves the SPA and static assets", async () => {
    const index = await get("/");
    assert.equal(index.status, 200);
    assert.match(index.body, /ARES/);
    assert.match(String(index.headers["content-type"]), /text\/html/);

    const css = await get("/style.css");
    assert.equal(css.status, 200);
    assert.match(String(css.headers["content-type"]), /text\/css/);

    const js = await get("/app.js");
    assert.equal(js.status, 200);
    assert.match(js.body, /EventSource/);
  });

  it("blocks path traversal outside the static dir", async () => {
    const res = await get("/..%2f..%2fpackage.json");
    assert.ok(res.status === 403 || res.status === 404, `got ${res.status}`);
    assert.ok(!res.body.includes('"vitepress"'));
  });

  it("GET /api/state returns agents, tasks and metrics", async () => {
    const res = await get("/api/state");
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as {
      agents: Array<{ role: string; capabilities: string[] }>;
      metrics: Record<string, number>;
      system: { provider: string; stopped: boolean };
    };
    assert.equal(body.agents.length, 5);
    const roles = body.agents.map((a) => a.role).sort();
    assert.deepEqual(roles, ["architect", "debugger", "engineer", "qa", "reviewer"]);
    for (const agent of body.agents) assert.ok(agent.capabilities.length > 0);
    assert.equal(typeof body.metrics.tasks, "number");
    assert.equal(typeof body.system.provider, "string");
    assert.equal(body.system.stopped, false);
  });

  it("POST /api/tasks validates input and registers tasks", async () => {
    const bad = await post("/api/tasks", { title: "no steps" });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.body).error, /steps/);

    const good = await post("/api/tasks", {
      title: "server-submitted task",
      description: "x",
      steps: [
        { id: "a", title: "write file", kind: "implement", payload: { files: [{ path: "hello.txt", content: "hi" }] } },
        { id: "r", title: "review", kind: "review", deps: ["a"] },
      ],
      acceptance: [{ type: "file.exists", path: "hello.txt" }],
    });
    assert.equal(good.status, 201);
    const { id } = JSON.parse(good.body) as { id: string };

    // Run it (via the API too, then wait for completion by polling).
    const started = await post(`/api/tasks/${id}/run`, {});
    assert.equal(started.status, 202);

    let status = "running";
    for (let i = 0; i < 60 && (status === "running" || status === "pending"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      const detail = await get(`/api/tasks/${id}`);
      assert.equal(detail.status, 200);
      status = (JSON.parse(detail.body) as { task: { status: string } }).task.status;
    }
    assert.equal(status, "completed");

    const detail = await get(`/api/tasks/${id}`);
    const body = JSON.parse(detail.body) as {
      task: { steps: Array<{ id: string; status: string }> };
      verdict: { approved: boolean } | null;
    };
    assert.equal(body.verdict?.approved, true);
    assert.ok(body.task.steps.every((s) => s.status === "completed"));
  });

  it("SSE stream delivers replayed and live events", async () => {
    // Replay must include earlier activity (agents registered at boot).
    const replay = await collectSse((e) => e.type === "agent.registered");
    assert.ok(
      replay.some((e) => e.type === "agent.registered"),
      "stream replays buffered history",
    );

    // Live delivery: emit after the stream is connected.
    const livePromise = collectSse((e) => e.message.includes("sse-probe-live"), 5000);
    await new Promise((r) => setTimeout(r, 150));
    system.bus.emit("log", "sse-probe-live", { level: "info" });
    const live = await livePromise;
    assert.ok(live.some((e) => e.message.includes("sse-probe-live")));
  });

  it("approval decisions flow through the REST API", async () => {
    const decision = system.approvals.request({
      action: "exec: dangerous-thing",
      requestedBy: "qa",
      risk: "high",
    });

    // It must appear in the state snapshot as pending.
    let pendingId = "";
    for (let i = 0; i < 20 && !pendingId; i++) {
      const res = await get("/api/state");
      const body = JSON.parse(res.body) as { approvals: { pending: Array<{ id: string }> } };
      pendingId = body.approvals.pending[0]?.id ?? "";
      if (!pendingId) await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pendingId, "pending approval visible via API");

    const unknown = await post("/api/approvals/nope", { decision: "approved" });
    assert.equal(unknown.status, 404);

    const decided = await post(`/api/approvals/${pendingId}`, { decision: "approved", reason: "api-test" });
    assert.equal(decided.status, 200);
    assert.equal(await decision, "approved");

    const after = await get("/api/state");
    const body = JSON.parse(after.body) as { approvals: { history: Array<{ id: string; status: string; decidedBy: string }> } };
    const record = body.approvals.history.find((h) => h.id === pendingId);
    assert.equal(record?.status, "approved");
    assert.equal(record?.decidedBy, "dashboard");
  });

  it("memory search endpoint returns ranked records", async () => {
    system.memory.recordDecision("server memory probe", "the quick brown fox decision", {});
    const res = await get("/api/memory?q=" + encodeURIComponent("quick brown fox"));
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { hits: Array<{ title: string; score: number }> };
    assert.ok(body.hits.length >= 1);
    assert.match(body.hits[0].title, /server memory probe/);
    assert.ok(body.hits[0].score > 0);
  });

  it("stop endpoint flips system state", async () => {
    const stopped = await post("/api/system/stop", { reason: "test stop" });
    assert.equal(stopped.status, 200);
    const res = await get("/api/state");
    const body = JSON.parse(res.body) as { system: { stopped: boolean } };
    assert.equal(body.system.stopped, true);
    // Put it back for any later tests.
    system.resume("nonexistent").catch(() => undefined);
    (system as unknown as { stopped: boolean }).stopped = false;
    system.scheduler.resume();
  });

  it("unknown API routes 404 with JSON error", async () => {
    const res = await get("/api/nope");
    assert.equal(res.status, 404);
    assert.match(JSON.parse(res.body).error, /unknown API route/);
  });
});
