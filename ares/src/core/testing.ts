/**
 * Real code testing subsystem.
 *
 * Runs an actual child process (test command) with a timeout, captures
 * stdout/stderr, and parses results:
 *   - TAP v13/v14 (node --test --test-reporter=tap, tap-compatible runners) →
 *     per-test names, failure messages, pass/fail counts.
 *   - anything else → classified by exit code with the raw output attached.
 *
 * Nothing here fabricates results: `passed` is derived from parsed output and
 * the process exit code, and a timeout/kill is reported as a failure.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EventBus } from "./events.js";

export interface TestFailure {
  name: string;
  message: string;
  /** Raw diagnostic (yaml diagnostic block / stderr excerpt). */
  details?: string;
}

export interface TestReport {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** true only when the command exited 0 and no test point failed. */
  passed: boolean;
  total: number;
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  failures: TestFailure[];
  durationMs: number;
  stdout: string;
  stderr: string;
  /** "tap" when a TAP stream was recognized, else "exit-code". */
  format: "tap" | "exit-code";
}

export interface RunTestsOptions {
  /** Shell command to run, e.g. `node --test --test-reporter=tap tests/`. */
  command: string;
  cwd: string;
  /** Milliseconds before the process is killed. Default 60000. */
  timeoutMs?: number;
  env?: Record<string, string>;
  bus?: EventBus;
  taskId?: string;
  stepId?: string;
}

/** Shellwords-lite: split on whitespace honoring simple quotes. */
export function splitCommand(command: string): { file: string; args: string[] } {
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const cleaned = tokens.map((t) => t.replace(/^["']|["']$/g, ""));
  if (cleaned.length === 0) throw new Error(`empty command: ${command}`);
  return { file: cleaned[0], args: cleaned.slice(1) };
}

/**
 * Parse a TAP stream. Recognizes `ok` / `not ok` test points, `# skip`,
 * and YAML diagnostic blocks that carry failure details.
 */
export function parseTap(output: string): {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
  recognized: boolean;
} {
  const lines = output.split(/\r?\n/);
  const failures: TestFailure[] = [];
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let recognized = false;
  let current: { name: string; ok: boolean; yaml: string[]; inYaml: boolean } | null = null;

  const flush = () => {
    if (!current) return;
    const details = current.yaml.join("\n").trim();
    if (!current.ok) {
      failures.push({ name: current.name, message: current.name, details: details || undefined });
    }
    current = null;
  };

  for (const line of lines) {
    if (/^TAP version/i.test(line)) recognized = true;

    if (current?.inYaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) {
        current.inYaml = false;
      } else {
        current.yaml.push(line);
      }
      continue;
    }

    const m = /^(not\s+)?ok\b(?:\s+(\d+))?\s*-?\s*(.*)$/.exec(line);
    if (m) {
      recognized = true;
      flush();
      total += 1;
      const name = (m[3] ?? "").trim() || `test ${total}`;
      if (/^\s*#?\s*skip/i.test(name)) {
        skipped += 1;
        current = null;
        continue;
      }
      const ok = !m[1];
      if (ok) passed += 1;
      else failed += 1;
      // TAP skip directive: `ok 2 - name # SKIP reason`
      if (/#\s*skip\b/i.test(name)) {
        skipped += 1;
        passed -= 1;
        current = null;
        continue;
      }
      current = { name, ok, yaml: [], inYaml: false };
      continue;
    }

    if (current && /^\s*---\s*$/.test(line)) {
      current.inYaml = true;
      continue;
    }

    // `# Subtest:` style nesting markers are ignored; bail-out aborts the stream.
    if (/^Bail out!/.test(line)) {
      recognized = true;
      flush();
      failures.push({ name: "bail out", message: line.replace(/^Bail out!\s*/i, "") });
      failed += 1;
      total += 1;
      break;
    }
  }
  flush();

  return { total, passed, failed, skipped, failures, recognized };
}

/** Guess a test command for a workspace when the caller didn't specify one. */
export function inferTestCommand(cwd: string): string | null {
  const candidates = [
    "node --test --test-reporter=tap test/",
    "node --test --test-reporter=tap tests/",
    "node --test --test-reporter=tap .",
  ];
  for (const cmd of candidates) {
    const { args } = splitCommand(cmd);
    const target = args[args.length - 1].replace(/\/$/, "");
    const abs = join(cwd, target);
    if (target === "." || existsSync(abs)) return cmd;
  }
  return null;
}

/**
 * Execute a test command for real and return a structured report.
 * Never throws for test failures — failures are data, not exceptions.
 * Throws only when the command itself cannot be spawned.
 */
export async function runTests(options: RunTestsOptions): Promise<TestReport> {
  const { command, cwd } = options;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const { file, args } = splitCommand(command);

  options.bus?.emit("test.started", `running tests: ${command}`, {
    level: "info",
    taskId: options.taskId,
    stepId: options.stepId,
    data: { command, cwd },
  });

  const startedAt = Date.now();
  // Strip NODE_TEST_* variables: when ARES's own tests run under `node --test`,
  // the child would otherwise inherit the runner's context and switch to IPC
  // reporting instead of printing TAP to stdout.
  const env: Record<string, string | undefined> = { ...process.env, ...options.env, FORCE_COLOR: "0" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST")) delete env[key];
  }
  const child = spawn(file, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
    if (stdout.length > 512_000) stdout = stdout.slice(-256_000);
  });
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
    if (stderr.length > 512_000) stderr = stderr.slice(-256_000);
  });

  let timedOut = false;
  const killTimer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.on("error", (err) => {
        clearTimeout(killTimer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        clearTimeout(killTimer);
        resolve({ code, signal });
      });
    },
  );

  const durationMs = Date.now() - startedAt;
  const tap = parseTap(stdout + "\n" + stderr);

  let passed: boolean;
  let total = tap.total;
  let passedCount = tap.passed;
  let failedCount = tap.failed;
  let skippedCount = tap.skipped;
  let format: TestReport["format"] = "tap";

  if (tap.recognized) {
    // Trust parsed test points, but a crashed runner (non-zero exit with no
    // recorded failures) still counts as failed.
    passed = exit.code === 0 && failedCount === 0 && !timedOut;
    if (!passed && failedCount === 0) {
      failedCount = 1;
      total = Math.max(total, 1);
      tap.failures.push({
        name: "runner",
        message: timedOut
          ? `test process timed out after ${timeoutMs}ms (killed)`
          : `test process exited with code ${exit.code}`,
        details: (stderr || stdout).slice(-2000),
      });
    }
  } else {
    format = "exit-code";
    passed = exit.code === 0 && !timedOut;
    total = 1;
    passedCount = passed ? 1 : 0;
    failedCount = passed ? 0 : 1;
    if (!passed) {
      tap.failures.push({
        name: "command",
        message: timedOut
          ? `command timed out after ${timeoutMs}ms`
          : `command exited with code ${exit.code}`,
        details: (stderr || stdout).slice(-2000) || undefined,
      });
    }
  }

  const report: TestReport = {
    command,
    cwd,
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    passed,
    total,
    passedCount,
    failedCount,
    skippedCount,
    failures: tap.failures,
    durationMs,
    stdout,
    stderr,
    format,
  };

  options.bus?.emit(
    "test.finished",
    report.passed
      ? `tests passed: ${passedCount}/${total} (${durationMs}ms)`
      : `tests failed: ${failedCount}/${total} failed (${durationMs}ms)`,
    {
      level: report.passed ? "info" : "error",
      taskId: options.taskId,
      stepId: options.stepId,
      data: {
        passed: report.passed,
        total: report.total,
        failedCount: report.failedCount,
        durationMs: report.durationMs,
      },
    },
  );

  return report;
}
