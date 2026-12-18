/**
 * Dashboard HTTP server.
 *
 * Serves the SPA (static files) plus a JSON API and an SSE stream that
 * mirrors the EventBus — this is the "live log of all operations and
 * decisions" surface.
 *
 * Endpoints:
 *   GET  /                     dashboard SPA
 *   GET  /api/state            agents + tasks + approvals + metrics snapshot
 *   GET  /api/events?after=N   replay events after id N
 *   GET  /api/stream           SSE live event stream (replays recent history)
 *   GET  /api/memory?q=...     project memory search
 *   GET  /api/tasks/:id        single task detail (+ verdict)
 *   POST /api/tasks            submit a TaskSpec        {body: TaskSpec}
 *   POST /api/tasks/:id/run    start a submitted task
 *   POST /api/system/stop      stop all operations      {reason?}
 *   POST /api/system/resume    resume a stopped task    {taskId}
 *   POST /api/approvals/:id    human decision           {decision, reason?}
 *
 * Binds 0.0.0.0 by default so the Arena preview proxy can reach it; no
 * request may touch localhost from the browser — everything goes through
 * relative URLs served by this process.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AresEvent } from "../core/events.js";
import type { TaskState } from "../core/task.js";
import { progress } from "../core/task.js";
import type { AresSystem } from "../system.js";

export interface ServerConfig {
  system: AresSystem;
  /** Port to bind. 0 = ephemeral (default). */
  port?: number;
  /** Host/interface. Default 0.0.0.0 (preview-proxy friendly). */
  host?: string;
  /** Static asset directory. Defaults to ./public next to this module. */
  staticDir?: string;
}

export interface DashboardServer {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function serializeTask(task: TaskState): Record<string, unknown> {
  const steps = task.order.map((id) => {
    const s = task.steps.get(id)!;
    return {
      id: s.id,
      title: s.spec.title,
      kind: s.spec.kind,
      deps: s.spec.deps ?? [],
      priority: s.spec.priority ?? 0,
      sensitive: s.spec.sensitive ?? false,
      status: s.status,
      attempts: s.attempts,
      assignedTo: s.assignedTo,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      summary: s.status === "completed" ? s.result?.summary : undefined,
      error: s.error,
      artifacts: s.result?.artifacts,
    };
  });
  return {
    id: task.id,
    title: task.spec.title,
    description: task.spec.description,
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    fixRounds: task.fixRounds,
    maxFixRounds: task.spec.maxFixRounds ?? 3,
    error: task.error,
    reportPath: task.reportPath,
    progress: progress(task),
    openFixLoops: [...task.openFixLoops],
    acceptance: task.spec.acceptance ?? [],
    steps,
  };
}

export async function createDashboardServer(config: ServerConfig): Promise<DashboardServer> {
  const { system } = config;
  const host = config.host ?? "0.0.0.0";
  const staticDir = config.staticDir ?? join(fileURLToPath(new URL(".", import.meta.url)), "public");

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      try {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } catch {
        /* headers already sent */
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://internal");
    const path = url.pathname;
    const method = req.method ?? "GET";

    // CORS preflight (the preview proxy may cross origins).
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      res.end();
      return;
    }

    // ---- API -------------------------------------------------------------
    if (path.startsWith("/api/")) {
      if (method === "GET" && path === "/api/state") {
        sendJson(res, 200, buildState(system));
        return;
      }

      if (method === "GET" && path === "/api/events") {
        const after = Number(url.searchParams.get("after") ?? 0) || 0;
        sendJson(res, 200, { events: system.snapshotEvents(after) });
        return;
      }

      if (method === "GET" && path === "/api/stream") {
        streamEvents(system, req, res);
        return;
      }

      if (method === "GET" && path === "/api/memory") {
        const q = url.searchParams.get("q") ?? "";
        const hits = system.memory.search(q, 25).map((h) => ({ ...h.record, score: h.score }));
        sendJson(res, 200, { query: q, hits });
        return;
      }

      if (method === "GET" && path.startsWith("/api/tasks/")) {
        const id = decodeURIComponent(path.slice("/api/tasks/".length));
        const task = system.getTask(id);
        if (!task) {
          sendJson(res, 404, { error: `unknown task: ${id}` });
          return;
        }
        sendJson(res, 200, {
          task: serializeTask(task),
          verdict: system.getVerdict(id) ?? null,
          testReport: summarizeReport(system.getTestReport(id)),
        });
        return;
      }

      if (method === "POST" && path === "/api/tasks") {
        const raw = await readBody(req);
        let spec;
        try {
          spec = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        try {
          const id = system.submit(spec);
          const run =
            url.searchParams.get("run") === "1" || (spec as { run?: boolean }).run === true;
          if (run) void system.run(id).catch(() => undefined);
          sendJson(res, 201, { id, started: run });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const runMatch = /^\/api\/tasks\/([^/]+)\/run$/.exec(path);
      if (method === "POST" && runMatch) {
        const id = decodeURIComponent(runMatch[1]);
        try {
          void system.run(id).catch(() => undefined);
          sendJson(res, 202, { id, started: true });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === "POST" && path === "/api/system/stop") {
        const raw = await readBody(req).catch(() => "{}");
        let reason = "operator request from dashboard";
        try {
          reason = JSON.parse(raw).reason ?? reason;
        } catch { /* default */ }
        system.stop(String(reason));
        sendJson(res, 200, { stopped: true, reason });
        return;
      }

      if (method === "POST" && path === "/api/system/resume") {
        const raw = await readBody(req);
        let taskId: string;
        try {
          taskId = JSON.parse(raw).taskId;
        } catch {
          sendJson(res, 400, { error: "taskId required" });
          return;
        }
        if (!taskId) {
          sendJson(res, 400, { error: "taskId required" });
          return;
        }
        try {
          void system.resume(String(taskId)).catch(() => undefined);
          sendJson(res, 202, { resumed: taskId });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const aprMatch = /^\/api\/approvals\/([^/]+)$/.exec(path);
      if (method === "POST" && aprMatch) {
        const id = decodeURIComponent(aprMatch[1]);
        const raw = await readBody(req);
        let decision: "approved" | "rejected";
        let reason: string | undefined;
        try {
          const body = JSON.parse(raw);
          if (body.decision !== "approved" && body.decision !== "rejected") throw new Error("bad decision");
          decision = body.decision;
          reason = body.reason;
        } catch (err) {
          sendJson(res, 400, { error: `decision must be approved|rejected (${(err as Error).message})` });
          return;
        }
        const ok = system.approvals.decide(id, decision, "dashboard", reason);
        if (!ok) {
          sendJson(res, 404, { error: `no pending approval with id ${id}` });
          return;
        }
        sendJson(res, 200, { id, decision });
        return;
      }

      sendJson(res, 404, { error: `unknown API route: ${method} ${path}` });
      return;
    }

    // ---- static SPA ------------------------------------------------------
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    const rel = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
    const abs = resolve(staticDir, normalize(rel));
    if (!abs.startsWith(resolve(staticDir) + sep) && abs !== resolve(staticDir)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      sendJson(res, 404, { error: `not found: ${rel}` });
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[extname(abs)] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    createReadStream(abs).pipe(res);
  }

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(config.port ?? 0, host, () => {
      server.removeListener("error", reject);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (config.port ?? 0);

  return {
    server,
    port,
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

function summarizeReport(report: ReturnType<AresSystem["getTestReport"]>): Record<string, unknown> | null {
  if (!report) return null;
  return {
    command: report.command,
    passed: report.passed,
    total: report.total,
    passedCount: report.passedCount,
    failedCount: report.failedCount,
    durationMs: report.durationMs,
    failures: report.failures.slice(0, 10),
  };
}

function buildState(system: AresSystem): Record<string, unknown> {
  const tasks = system.listTasks().map(serializeTask);
  const pending = system.approvals.pendingRequests();
  const history = system.approvals.allRecords().slice(-50);
  const events = system.bus.history(1);
  const lastEvent = events.length > 0 ? events[events.length - 1] : null;

  const metrics = {
    tasks: tasks.length,
    completed: tasks.filter((t) => t.status === "completed").length,
    failed: tasks.filter((t) => t.status === "failed").length,
    running: tasks.filter((t) => t.status === "running").length,
    stepsCompleted: tasks.reduce((n, t) => n + (t.progress as { done: number }).done, 0),
    stepsTotal: tasks.reduce((n, t) => n + (t.progress as { total: number }).total, 0),
    approvalsPending: pending.length,
    memoryRecords: system.memory.size,
    lastEventId: lastEvent?.id ?? 0,
  };

  return {
    system: {
      stopped: system.isStopped(),
      provider: system.provider.name,
      workspace: system.workspace,
      dataDir: system.dataDir,
      uptimeSec: Math.round(process.uptime()),
    },
    agents: system.agentStates(),
    tasks,
    approvals: { pending, history },
    metrics,
  };
}

/** Server-Sent Events bridge: bus → browser. */
function streamEvents(system: AresSystem, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
    "x-accel-buffering": "no",
  });

  const url = new URL(req.url ?? "/api/stream", "http://internal");
  const after = Number(url.searchParams.get("after") ?? 0) || 0;

  const send = (event: AresEvent): void => {
    res.write(`id: ${event.id}\nevent: ares\ndata: ${JSON.stringify(event)}\n\n`);
  };

  // Replay requested history, then follow the bus live.
  for (const event of system.snapshotEvents(after)) send(event);

  const unsubscribe = system.bus.on(send);
  const heartbeat = setInterval(() => {
    res.write(`: ping ${Date.now()}\n\n`);
  }, 15_000);

  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}
