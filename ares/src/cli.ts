#!/usr/bin/env node
/**
 * ARES command-line interface.
 *
 *   ares dashboard [--port N] [--host H] [--data-dir D] [--workspace W]
 *   ares run <task.json> [--data-dir D] [--workspace W]
 *   ares demo  [--data-dir D]
 *   ares memory [--q QUERY] [--data-dir D]
 *   ares help
 *
 * Exit codes: 0 = success/approved, 1 = failure/rejected, 2 = usage error.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { ProjectMemory } from "./core/memory.js";
import type { TaskSpec } from "./core/task.js";
import { AresSystem, type AresConfig } from "./system.js";
import { createDashboardServer } from "./server/http.js";

interface Args {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function configFrom(args: Args): AresConfig {
  const config: AresConfig = { logConsole: true };
  if (typeof args.flags["data-dir"] === "string") config.dataDir = resolve(args.flags["data-dir"]);
  if (typeof args.flags["workspace"] === "string") config.workspace = resolve(args.flags["workspace"]);
  if (typeof args.flags["concurrency"] === "string") config.concurrency = Number(args.flags["concurrency"]);
  if (args.flags["provider"] === "openai" || process.env.ARES_PROVIDER === "openai") {
    config.provider = { provider: "openai" };
  }
  if (args.flags["quiet"] === true) config.logConsole = false;
  return config;
}

const HELP = `ARES AI — Autonomous Research and Engineering System

Usage:
  ares dashboard [--port N] [--host H] [--data-dir D] [--workspace W]
      Start the monitoring dashboard (live log, agents, approvals).

  ares run <task.json> [--data-dir D] [--workspace W]
      Execute a TaskSpec JSON file and print the outcome + report path.

  ares demo [--data-dir D]
      Run the built-in demo task (math library with real tests).

  ares memory [--q QUERY] [--data-dir D]
      Search the persisted project memory.

  ares help
      Show this help.

Environment:
  ARES_PROVIDER=openai   Use an OpenAI-compatible endpoint (needs ARES_API_KEY)
  ARES_API_KEY           API key for the OpenAI-compatible provider
  ARES_BASE_URL          Base URL (default https://api.openai.com/v1)
  ARES_MODEL             Model name (default gpt-4o-mini)
`;

function demoSpec(): TaskSpec {
  return {
    title: "ARES demo: math library",
    description:
      "Implement a math library, test it for real, review the results and produce a documented report.",
    steps: [
      {
        id: "impl",
        title: "Implement math.js from behavior spec",
        kind: "implement",
        payload: {
          spec: {
            module: "math",
            out: "math.js",
            functions: [
              { name: "add", params: ["a", "b"], returns: "a + b" },
              { name: "factorial", params: ["n"], returns: "n <= 1 ? 1 : n * factorial(n - 1)" },
            ],
          },
        },
      },
      {
        id: "tests",
        title: "Write real test suite",
        kind: "implement",
        payload: {
          files: [
            {
              path: "math.test.js",
              content: [
                '"use strict";',
                'const test = require("node:test");',
                'const assert = require("node:assert/strict");',
                'const { add, factorial } = require("./math.js");',
                'test("add sums two numbers", () => { assert.equal(add(2, 3), 5); });',
                'test("factorial of 5 is 120", () => { assert.equal(factorial(5), 120); });',
                "",
              ].join("\n"),
            },
          ],
        },
      },
      {
        id: "test",
        title: "Run the test suite",
        kind: "test",
        deps: ["impl", "tests"],
        payload: { command: "node --test --test-reporter=tap math.test.js" },
      },
      { id: "report", title: "Assemble final report", kind: "report", deps: ["test"] },
      { id: "review", title: "Validate & review", kind: "review", deps: ["report", "test"] },
    ],
    acceptance: [
      { type: "file.exists", path: "math.js" },
      { type: "test.pass" },
      { type: "review.approved" },
    ],
  };
}

async function cmdRun(spec: TaskSpec, config: AresConfig): Promise<number> {
  const system = AresSystem.create(config);
  const id = system.submit(spec);
  console.log(`\n▶ task ${id}: ${spec.title}`);
  console.log(`  workspace: ${system.workspace}`);
  console.log(`  provider:  ${system.provider.name}\n`);

  // Mirror a compact progress line to the console as events happen.
  const off = system.bus.on((e) => {
    if (e.level === "error") console.log(`  [${e.type}] ${e.message}`);
    else if (e.type.startsWith("step.") || e.type.startsWith("task.") || e.type.startsWith("fix.") || e.type.startsWith("approval.") || e.type.startsWith("validation."))
      console.log(`  [${e.type}] ${e.message}`);
  });

  try {
    const outcome = await system.run(id);
    off();
    console.log(`\n${outcome.status === "completed" ? "✅" : "❌"} ${outcome.status.toUpperCase()} — ${outcome.verdict?.summary ?? outcome.error ?? ""}`);
    if (outcome.reportPath) console.log(`📄 report: ${resolve(system.workspace, outcome.reportPath)}`);
    return outcome.status === "completed" && outcome.verdict?.approved ? 0 : 1;
  } finally {
    await system.shutdown();
  }
}

async function cmdDashboard(args: Args): Promise<number> {
  const config = configFrom(args);
  config.logConsole = config.logConsole ?? true;
  const system = AresSystem.create(config);
  const port = typeof args.flags["port"] === "string" ? Number(args.flags["port"]) : 8787;
  const host = typeof args.flags["host"] === "string" ? args.flags["host"] : "0.0.0.0";
  const server = await createDashboardServer({ system, port, host });

  console.log(`\nΛ ARES dashboard: http://127.0.0.1:${server.port}`);
  console.log(`  workspace: ${system.workspace}`);
  console.log(`  provider:  ${system.provider.name}`);
  console.log(`  agents:    ${[...system.agents.keys()].join(", ")}`);
  console.log(`\nPress Ctrl+C to stop.\n`);

  const shutdown = async (): Promise<void> => {
    console.log("\nshutting down…");
    await server.close();
    await system.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  return new Promise<number>(() => {
    /* run until signalled */
  });
}

function cmdMemory(args: Args): number {
  const config = configFrom(args);
  const dataDir = config.dataDir ?? resolve("./.ares");
  const memory = new ProjectMemory({ file: resolve(dataDir, "memory.json") });
  const query = typeof args.flags["q"] === "string" ? args.flags["q"] : "";
  const hits = query ? memory.search(query, 20) : memory.list({ limit: 20 }).map((r) => ({ record: r, score: 0 }));
  if (hits.length === 0) {
    console.log("no memory records found");
    return 0;
  }
  for (const { record, score } of hits) {
    console.log(`[${record.ts}] (${record.kind}${score ? `, score ${score.toFixed(3)}` : ""}) ${record.title}`);
    console.log(`    ${record.body.replace(/\n/g, " ").slice(0, 300)}`);
  }
  return 0;
}

async function main(): Promise<number> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? "help";

  switch (command) {
    case "dashboard":
      return cmdDashboard({ positional: positional.slice(1), flags });
    case "run": {
      const file = positional[1];
      if (!file) {
        console.error("usage: ares run <task.json>");
        return 2;
      }
      if (!existsSync(file)) {
        console.error(`file not found: ${file}`);
        return 2;
      }
      const spec = JSON.parse(readFileSync(file, "utf8")) as TaskSpec;
      return cmdRun(spec, configFrom({ positional, flags }));
    }
    case "demo":
      return cmdRun(demoSpec(), configFrom({ positional, flags }));
    case "memory":
      return cmdMemory({ positional, flags });
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${command}\n`);
      console.log(HELP);
      return 2;
  }
}

main()
  .then((code) => {
    if (code !== 0 && code !== undefined) process.exitCode = code;
    // Dashboard never resolves; other commands should exit cleanly.
    if (process.argv[2] !== "dashboard") process.exit(code ?? 0);
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
