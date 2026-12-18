/* ARES AI Mission Control — frontend logic (no dependencies) */
"use strict";

const $ = (sel) => document.querySelector(sel);
const state = {
  snapshot: null,
  selectedTask: null,
  eventSource: null,
  logEvents: [],
  lastEventId: 0,
  stopped: false,
};

const LEVEL_ORDER = { debug: 10, info: 20, warn: 30, error: 40 };

/* ---------------- API helpers ---------------- */
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

/* ---------------- state refresh ---------------- */
async function refreshState() {
  try {
    const snap = await api("/api/state");
    state.snapshot = snap;
    renderAll(snap);
  } catch (err) {
    setStatus("offline", "error");
    console.error("state refresh failed", err);
  }
}

function setStatus(text, cls) {
  const el = $("#sys-status");
  el.textContent = text;
  el.className = `badge badge-${cls}`;
}

function renderAll(snap) {
  // top bar
  state.stopped = snap.system.stopped;
  setStatus(snap.system.stopped ? "stopped" : "running", snap.system.stopped ? "err" : "ok");
  $("#sys-provider").textContent = snap.system.provider;
  $("#btn-stop").disabled = snap.system.stopped;
  $("#btn-resume").hidden = !snap.system.stopped;

  // metrics
  $("#m-tasks").textContent = snap.metrics.tasks;
  $("#m-completed").textContent = snap.metrics.completed;
  $("#m-failed").textContent = snap.metrics.failed;
  $("#m-steps").textContent = `${snap.metrics.stepsCompleted}/${snap.metrics.stepsTotal}`;
  $("#m-approvals").textContent = snap.metrics.approvalsPending;
  $("#m-memory").textContent = snap.metrics.memoryRecords;
  $("#m-events").textContent = state.lastEventId || snap.metrics.lastEventId;

  renderAgents(snap.agents);
  renderTasks(snap.tasks);
  renderApprovals(snap.approvals);
}

/* ---------------- agents ---------------- */
function renderAgents(agents) {
  const wrap = $("#agents");
  wrap.innerHTML = agents
    .map((a) => {
      const badge =
        a.status === "busy"
          ? `<span class="badge badge-busy">busy</span>`
          : a.status === "stopped"
            ? `<span class="badge badge-err">stopped</span>`
            : `<span class="badge badge-idle">idle</span>`;
      const current = a.currentStepId
        ? `<div class="agent-meta">step: <span class="chip">${esc(a.currentStepId)}</span></div>`
        : "";
      const caps = a.capabilities.map((c) => `<span class="chip">${esc(c)}</span>`).join("");
      return `<div class="agent-card ${a.status}">
        <div class="agent-head">
          <div><div class="agent-role">${esc(a.role)}</div><b>${esc(a.title)}</b></div>
          ${badge}
        </div>
        <div class="agent-desc">${esc(a.description)}</div>
        <div class="agent-meta">msgs ${a.messagesHandled} · last ${timeOnly(a.lastActivityAt)}</div>
        ${current}
        <div class="agent-meta" style="margin-top:6px">${caps}</div>
      </div>`;
    })
    .join("");
}

/* ---------------- tasks ---------------- */
function renderTasks(tasks) {
  const wrap = $("#tasks");
  if (tasks.length === 0) {
    wrap.innerHTML = `<p class="empty">No tasks yet — submit one with “＋ New Task”.</p>`;
    $("#task-detail").innerHTML = `<p class="empty">No task selected.</p>`;
    return;
  }
  wrap.innerHTML = tasks
    .map((t) => {
      const pct = t.progress.total ? Math.round((t.progress.done / t.progress.total) * 100) : 0;
      return `<div class="task-item ${state.selectedTask === t.id ? "selected" : ""}" data-id="${esc(t.id)}">
        <div class="t-title"><span>${esc(t.title)}</span> ${statusBadge(t.status)}</div>
        <div class="t-meta"><span>${esc(t.id)}</span><span>${t.progress.done}/${t.progress.total} steps${t.fixRounds ? ` · fix×${t.fixRounds}` : ""}</span></div>
        <div class="progress"><i style="width:${pct}%"></i></div>
      </div>`;
    })
    .join("");

  wrap.querySelectorAll(".task-item").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedTask = el.getAttribute("data-id");
      renderTasks(state.snapshot.tasks);
      renderTaskDetail();
    });
  });

  if (state.selectedTask) renderTaskDetail();
}

function statusBadge(status) {
  const map = {
    completed: "badge-ok",
    failed: "badge-err",
    running: "badge-busy",
    stopped: "badge-warn",
    pending: "badge-idle",
  };
  return `<span class="badge ${map[status] || "badge-idle"}">${esc(status)}</span>`;
}

function renderTaskDetail() {
  const wrap = $("#task-detail");
  const task = state.snapshot?.tasks.find((t) => t.id === state.selectedTask);
  if (!task) {
    wrap.innerHTML = `<p class="empty">No task selected.</p>`;
    return;
  }
  const stepsHtml = task.steps
    .map((s) => {
      const ico = { completed: "✔", failed: "✖", running: "◐", skipped: "⤼", pending: "·" }[s.status] || "?";
      const deps = s.deps.length ? `deps: ${s.deps.join(", ")}` : "root";
      const info = s.error
        ? `<div class="s-info err">${esc(s.error)}</div>`
        : s.summary
          ? `<div class="s-info">${esc(s.summary)}</div>`
          : "";
      const agent = s.assignedTo ? `<span class="badge badge-ghost s-badge">${esc(s.assignedTo)}</span>` : "";
      const sens = s.sensitive ? `<span class="badge badge-warn s-badge">sensitive</span>` : "";
      const tries = s.attempts > 1 ? `<span class="badge badge-ghost s-badge">try ${s.attempts}</span>` : "";
      return `<div class="step ${s.status}">
        <span class="ico">${ico}</span>
        <div>
          <div class="s-title">${esc(s.title)}</div>
          <div class="s-deps">${esc(s.id)} · ${s.kind} · ${deps}</div>
        </div>
        <div>${agent} ${sens} ${tries} ${statusBadge(s.status)}</div>
        ${info}
      </div>`;
    })
    .join("");

  const verdict = task.error
    ? `<div class="verdict no">✖ ${esc(task.error)}</div>`
    : task.status === "completed"
      ? `<div class="verdict ok">✔ Task completed &amp; approved</div>`
      : "";

  const report = task.reportPath
    ? `<div class="t-sub">report: <code>${esc(task.reportPath)}</code></div>`
    : "";

  wrap.innerHTML = `
    <h3>${esc(task.title)} ${statusBadge(task.status)}</h3>
    <div class="t-sub">${esc(task.id)} · fix rounds ${task.fixRounds}/${task.maxFixRounds} · created ${timeOnly(task.createdAt)}</div>
    ${report}
    <div class="steps">${stepsHtml}</div>
    ${verdict}
    <div class="t-sub" style="margin-top:8px">acceptance: ${
      task.acceptance.length ? task.acceptance.map((c) => `<code>${esc(c.type)}</code>`).join(" ") : "<i>none</i>"
    }</div>`;
}

/* ---------------- approvals ---------------- */
function renderApprovals(approvals) {
  const pending = approvals.pending;
  const wrap = $("#approvals-pending");
  if (pending.length === 0) {
    wrap.innerHTML = `<p class="empty">No pending approvals.</p>`;
  } else {
    wrap.innerHTML = pending
      .map(
        (a) => `<div class="approval" data-id="${esc(a.id)}">
          <div class="a-action">${esc(a.action)}</div>
          <div class="a-meta">
            <span class="risk ${esc(a.risk || "medium")}">${esc(a.risk || "medium")}</span>
            by ${esc(a.requestedBy)} · ${timeOnly(a.requestedAt)} · ${esc(a.id)}
          </div>
          ${a.detail ? `<div class="a-meta">${esc(a.detail)}</div>` : ""}
          <div class="a-actions">
            <button class="btn btn-mini btn-ok" data-decision="approved">✔ Approve</button>
            <button class="btn btn-mini btn-no" data-decision="rejected">✖ Reject</button>
          </div>
        </div>`,
      )
      .join("");
    wrap.querySelectorAll(".approval").forEach((el) => {
      el.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await api(`/api/approvals/${encodeURIComponent(el.getAttribute("data-id"))}`, {
              method: "POST",
              body: JSON.stringify({ decision: btn.getAttribute("data-decision"), reason: "dashboard" }),
            });
            await refreshState();
          } catch (err) {
            alert(`Approval failed: ${err.message}`);
            btn.disabled = false;
          }
        });
      });
    });
  }

  const histWrap = $("#approval-history-wrap");
  const hist = approvals.history || [];
  histWrap.hidden = hist.length === 0;
  $("#approvals-history").innerHTML = hist
    .slice()
    .reverse()
    .map(
      (a) =>
        `<div>${timeOnly(a.requestedAt)} <b>${esc(a.status)}</b> ${esc(a.action)} — ${esc(a.decidedBy || "—")} ${a.reason ? `(${esc(a.reason)})` : ""}</div>`,
    )
    .join("");
}

/* ---------------- live log ---------------- */
function connectStream() {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource("/api/stream?after=" + state.lastEventId);
  state.eventSource = es;
  es.onopen = () => {
    $("#sys-sse").textContent = "● live";
    $("#sys-sse").style.color = "var(--ok)";
  };
  es.onerror = () => {
    $("#sys-sse").textContent = "○ offline";
    $("#sys-sse").style.color = "var(--err)";
    // EventSource auto-reconnects; state polling keeps data flowing meanwhile.
  };
  es.addEventListener("ares", (ev) => {
    let event;
    try {
      event = JSON.parse(ev.data);
    } catch {
      return;
    }
    onEvent(event);
  });
}

let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshState();
  }, 400);
}

function onEvent(event) {
  if (event.id > state.lastEventId) state.lastEventId = event.id;
  pushLog(event);
  if (
    event.type.startsWith("task.") ||
    event.type.startsWith("step.") ||
    event.type.startsWith("approval.") ||
    event.type.startsWith("agent.busy") ||
    event.type.startsWith("agent.idle") ||
    event.type.startsWith("fix.") ||
    event.type.startsWith("validation.") ||
    event.type.startsWith("system.")
  ) {
    scheduleRefresh();
  }
}

function pushLog(event) {
  state.logEvents.push(event);
  if (state.logEvents.length > 600) state.logEvents.splice(0, state.logEvents.length - 600);
  appendLogLine(event, true);
}

function logPassesFilter(event) {
  const minLevel = $("#log-level").value;
  if (minLevel !== "all" && LEVEL_ORDER[event.level] < LEVEL_ORDER[minLevel]) return false;
  const q = $("#log-filter").value.trim().toLowerCase();
  if (q && !(event.message.toLowerCase().includes(q) || event.type.toLowerCase().includes(q))) return false;
  return true;
}

function appendLogLine(event, onlyIfVisible) {
  const log = $("#log");
  if (onlyIfVisible && !logPassesFilter(event)) return;
  const line = document.createElement("div");
  line.className = `log-line ${event.level}`;
  line.innerHTML = `
    <span class="ts">${timeOnly(event.ts)}</span>
    <span class="lvl">${esc(event.level)}</span>
    <span class="type" title="${esc(event.type)}">${esc(event.type)}</span>
    <span class="msg">${esc(event.message)}</span>`;
  log.appendChild(line);
  while (log.children.length > 600) log.removeChild(log.firstChild);
  if ($("#log-autoscroll").checked) log.scrollTop = log.scrollHeight;
}

function rebuildLog() {
  const log = $("#log");
  log.innerHTML = "";
  for (const event of state.logEvents) appendLogLine(event, false);
  if ($("#log-autoscroll").checked) log.scrollTop = log.scrollHeight;
}

/* ---------------- memory ---------------- */
async function searchMemory(query) {
  const res = await api(`/api/memory?q=${encodeURIComponent(query)}`);
  const wrap = $("#memory-results");
  if (res.hits.length === 0) {
    wrap.innerHTML = `<p class="empty">No matches for “${esc(query)}”.</p>`;
    return;
  }
  wrap.innerHTML = res.hits
    .map(
      (r) => `<div class="mem-item">
        <div class="m-head"><span class="m-kind">${esc(r.kind)}</span><span>${timeOnly(r.ts)} · ${r.score ? `score ${r.score.toFixed(3)}` : ""}</span></div>
        <div class="m-title">${esc(r.title)}</div>
        <div class="m-body">${esc(r.body.slice(0, 400))}</div>
      </div>`,
    )
    .join("");
}

/* ---------------- actions ---------------- */
function setupActions() {
  $("#btn-stop").addEventListener("click", async () => {
    try {
      await api("/api/system/stop", { method: "POST", body: JSON.stringify({ reason: "stopped from dashboard" }) });
      await refreshState();
    } catch (err) {
      alert(err.message);
    }
  });

  $("#btn-resume").addEventListener("click", async () => {
    const stoppedTask = state.snapshot?.tasks.find((t) => t.status === "stopped" || t.status === "failed");
    if (!stoppedTask) {
      alert("No stopped/failed task to resume.");
      return;
    }
    try {
      await api("/api/system/resume", { method: "POST", body: JSON.stringify({ taskId: stoppedTask.id }) });
      await refreshState();
    } catch (err) {
      alert(err.message);
    }
  });

  const dlg = $("#dlg-new-task");
  $("#btn-new-task").addEventListener("click", () => {
    $("#task-form-error").hidden = true;
    if (!$("#task-json").value.trim()) $("#task-json").value = exampleTask();
    dlg.showModal();
  });
  $("#btn-cancel-task").addEventListener("click", () => dlg.close());
  $("#btn-load-example").addEventListener("click", () => {
    $("#task-json").value = exampleTask();
  });

  $("#task-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const errEl = $("#task-form-error");
    errEl.hidden = true;
    let spec;
    try {
      spec = JSON.parse($("#task-json").value);
    } catch (e) {
      errEl.textContent = `Invalid JSON: ${e.message}`;
      errEl.hidden = false;
      return;
    }
    try {
      const res = await api("/api/tasks?run=1", { method: "POST", body: JSON.stringify(spec) });
      state.selectedTask = res.id;
      dlg.close();
      await refreshState();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });

  $("#memory-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void searchMemory($("#memory-q").value);
  });

  $("#log-level").addEventListener("change", rebuildLog);
  $("#log-filter").addEventListener("input", debounce(rebuildLog, 200));
  $("#log-clear").addEventListener("click", () => {
    state.logEvents = [];
    rebuildLog();
  });
}

function exampleTask() {
  return JSON.stringify(
    {
      title: "Build string utilities",
      description: "Implement utils.js with tests, review and report.",
      steps: [
        {
          id: "impl",
          title: "Implement utils.js",
          kind: "implement",
          payload: {
            spec: {
              module: "utils",
              out: "utils.js",
              functions: [
                { name: "capitalize", params: ["s"], returns: "s.length === 0 ? s : s[0].toUpperCase() + s.slice(1)" },
                { name: "slugify", params: ["s"], body: "return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');" },
              ],
            },
          },
        },
        {
          id: "tests",
          title: "Write tests",
          kind: "implement",
          payload: {
            files: [
              {
                path: "utils.test.js",
                content:
                  'const test = require("node:test");\nconst assert = require("node:assert/strict");\nconst { capitalize, slugify } = require("./utils.js");\ntest("capitalize", () => assert.equal(capitalize("hello"), "Hello"));\ntest("slugify", () => assert.equal(slugify("Hello World!"), "hello-world"));\n',
              },
            ],
          },
        },
        { id: "test", title: "Run tests", kind: "test", deps: ["impl", "tests"], payload: { command: "node --test --test-reporter=tap utils.test.js" } },
        { id: "report", title: "Report", kind: "report", deps: ["test"] },
        { id: "review", title: "Review", kind: "review", deps: ["report", "test"] },
      ],
      acceptance: [
        { type: "file.exists", path: "utils.js" },
        { type: "test.pass" },
        { type: "review.approved" },
      ],
    },
    null,
    2,
  );
}

/* ---------------- utils ---------------- */
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function timeOnly(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? "—" : d.toLocaleTimeString();
}
function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/* ---------------- boot ---------------- */
async function boot() {
  setupActions();
  connectStream();
  await refreshState();
  // Backfill any events we missed before the stream connected.
  try {
    const res = await api(`/api/events?after=0`);
    for (const e of res.events) onEvent(e);
  } catch { /* non-fatal */ }
  setInterval(refreshState, 4000);
}

void boot();
