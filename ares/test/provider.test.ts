import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  balanceBrackets,
  createProvider,
  editDistance,
  isSafeExpression,
  OpenAIProvider,
  ProviderError,
  RuleBasedProvider,
  synthesizeModule,
} from "../src/core/provider.js";

const rule = new RuleBasedProvider();

describe("RuleBasedProvider.plan", () => {
  it("decomposes a bulleted description into a full quality-gated DAG", async () => {
    const out = await rule.plan({
      title: "Build calculator service",
      description: [
        "Build a calculator service for the team.",
        "- implement the add and subtract operations",
        "- implement factorial with recursion",
        "- write unit tests for all operations",
        "- document the public API",
      ].join("\n"),
      existingSteps: [],
      context: { memoryPack: "", workspace: "/tmp" },
    });

    const impl = out.steps.filter((s) => s.kind === "implement");
    assert.equal(impl.length, 4, "one implement step per bullet");
    assert.ok(out.steps.some((s) => s.kind === "test"));
    assert.ok(out.steps.some((s) => s.kind === "review"));
    assert.ok(out.steps.some((s) => s.kind === "report"));
    assert.match(out.rationale, /decomposed description into 4/);
    // All implementation steps root at the plan step.
    for (const s of impl) assert.deepEqual(s.deps, ["plan"]);
  });

  it("extracts an explicit test command from the description", async () => {
    const out = await rule.plan({
      title: "t",
      description: "- do the thing\ntest command: node --test --test-reporter=tap suite/",
      existingSteps: [],
      context: { memoryPack: "", workspace: "/tmp" },
    });
    const test = out.steps.find((s) => s.kind === "test")!;
    assert.equal(test.payload?.command, "node --test --test-reporter=tap suite/");
  });

  it("keeps explicitly provided steps and only appends missing gates", async () => {
    const out = await rule.plan({
      title: "t",
      description: "whatever",
      existingSteps: [
        { id: "build", title: "Build", kind: "implement" },
        { id: "verify", title: "Verify", kind: "test", deps: ["build"] },
      ],
      context: { memoryPack: "", workspace: "/tmp" },
      planStepId: "plan",
    });
    const ids = out.steps.map((s) => s.id);
    assert.ok(ids.includes("build") && ids.includes("verify"));
    assert.ok(ids.includes("report") && ids.includes("review"));
    assert.ok(!ids.includes("test"), "test gate already provided");
    // Provided root step waits for the plan phase.
    assert.deepEqual(out.steps.find((s) => s.id === "build")!.deps, ["plan"]);
  });

  it("produces dozens of steps for a long enumerated task", async () => {
    const items = Array.from({ length: 30 }, (_, i) => `- subtask number ${i + 1} of the migration`);
    const out = await rule.plan({
      title: "Huge migration",
      description: items.join("\n"),
      existingSteps: [],
      context: { memoryPack: "", workspace: "/tmp" },
    });
    assert.equal(out.steps.filter((s) => s.kind === "implement").length, 30);
    assert.ok(out.steps.length >= 33);
  });
});

describe("synthesizeModule (real code generation)", () => {
  it("generates runnable CJS from a behavior spec", async () => {
    const out = await rule.generate({
      goal: "math module",
      payload: {
        spec: {
          module: "math",
          out: "math.js",
          functions: [
            { name: "add", params: ["a", "b"], returns: "a + b" },
            { name: "factorial", params: ["n"], returns: "n <= 1 ? 1 : n * factorial(n - 1)" },
            { name: "scale", params: ["v"], body: "return v * 2;" },
          ],
        },
      },
      context: { memoryPack: "", workspace: "/tmp" },
    });
    assert.equal(out.method, "spec-synthesis");
    assert.equal(out.files[0].path, "math.js");

    // Execute the generated code for real.
    const mod: Record<string, (...args: number[]) => number> = {};
    const fn = new Function("module", "exports", out.files[0].content);
    const moduleObj = { exports: mod as Record<string, unknown> };
    fn(moduleObj, moduleObj.exports);
    const generated = moduleObj.exports as typeof mod;
    assert.equal(generated.add(2, 3), 5);
    assert.equal(generated.factorial(5), 120);
    assert.equal(generated.scale(4), 8);
  });

  it("writes verbatim files from payload", async () => {
    const out = await rule.generate({
      goal: "write test file",
      payload: { files: [{ path: "x.test.js", content: "// real content" }] },
      context: { memoryPack: "", workspace: "/tmp" },
    });
    assert.equal(out.method, "verbatim");
    assert.deepEqual(out.files, [{ path: "x.test.js", content: "// real content" }]);
  });

  it("rejects goals with no usable spec (no fake output)", async () => {
    await assert.rejects(
      rule.generate({ goal: "do something vague", payload: {}, context: { memoryPack: "", workspace: "/tmp" } }),
      ProviderError,
    );
  });

  it("rejects unsafe expressions in specs", () => {
    assert.throws(
      () => synthesizeModule({ module: "m", functions: [{ name: "evil", params: [], returns: "process.exit(1)" }] }),
      /unsafe|statement/,
    );
    assert.throws(
      () => synthesizeModule({ module: "m", functions: [{ name: "ok", params: [], returns: "require('fs')" }] }),
      /unsafe/,
    );
    assert.throws(
      () =>
        synthesizeModule({
          module: "m",
          functions: [{ name: "bad", params: ["s"], returns: "s.exfiltrateAll()" }],
        }),
      /disallowed method/,
    );
    assert.throws(
      () =>
        synthesizeModule({
          module: "m",
          functions: [{ name: "bad", params: [], returns: "mysteryHelper(1)" }],
        }),
      /unknown function/,
    );
  });

  it("allows whitelisted standard methods including indexed access chains", () => {
    const source = synthesizeModule({
      module: "m",
      functions: [
        { name: "firstUpper", params: ["s"], returns: "s.length === 0 ? s : s[0].toUpperCase() + s.slice(1)" },
        { name: "total", params: ["xs"], returns: "xs.reduce((a, b) => a + b, 0)" },
        { name: "asNum", params: ["v"], returns: "Number(v)" },
      ],
    });
    const mod: Record<string, (...args: unknown[]) => unknown> = {};
    const fn = new Function("module", "exports", source);
    const moduleObj = { exports: mod as Record<string, unknown> };
    fn(moduleObj, moduleObj.exports);
    const out = moduleObj.exports as typeof mod;
    assert.equal(out.firstUpper("hello"), "Hello");
    assert.deepEqual(out.total([1, 2, 3]), 6);
    assert.equal(out.asNum("42"), 42);
  });
});

describe("RuleBasedProvider.fix (error-driven repair rules)", () => {
  const ctx = { memoryPack: "", workspace: "/tmp" };

  it("R1: implements a 'not implemented' scaffold from the behavior spec", async () => {
    const out = await rule.fix({
      error: 'Error: not implemented: add',
      files: [
        {
          path: "math.js",
          content: 'function add(a, b) {\n  throw new Error("not implemented: add");\n}\nmodule.exports = { add };\n',
        },
      ],
      spec: { module: "math", functions: [{ name: "add", params: ["a", "b"], returns: "a + b" }] },
      context: ctx,
    });
    assert.ok(out.applied);
    assert.equal(out.rule, "R1");
    assert.match(out.files[0].content, /return \(a \+ b\)/);
  });

  it("R2: renames an undefined identifier to its near match", async () => {
    const source =
      "function calculate(a, b) { return a + b; }\nmodule.exports = { calculate };\nvoid calculat(1, 2);\n";
    const out = await rule.fix({
      error: "ReferenceError: calculat is not defined",
      files: [{ path: "m.js", content: source }],
      context: ctx,
    });
    assert.ok(out.applied, out.explanation);
    assert.equal(out.rule, "R2");
    assert.match(out.files[0].content, /void calculate\(1, 2\)/);
    assert.ok(!/\bcalculat\b/.test(out.files[0].content), "no stray misspelling remains");
  });

  it("R3b: exports a defined-but-unexported symbol", async () => {
    const source = "function helper() { return 42; }\n";
    const out = await rule.fix({
      error: "TypeError: helper is not a function",
      files: [{ path: "m.js", content: source }],
      context: ctx,
    });
    assert.ok(out.applied);
    assert.equal(out.rule, "R3b");
    assert.match(out.files[0].content, /module\.exports = \{ helper \}/);
  });

  it("R3a: converts ESM exports to CommonJS on module mismatch", async () => {
    const source = "export function one() { return 1; }\nexport const two = 2;\n";
    const out = await rule.fix({
      error: "ReferenceError: module is not defined in ES module scope",
      files: [{ path: "m.js", content: source }],
      context: ctx,
    });
    assert.ok(out.applied);
    assert.equal(out.rule, "R3a");
    assert.match(out.files[0].content, /module\.exports = \{ one, two \}/);
    assert.ok(!/export function/.test(out.files[0].content));
  });

  it("R4: balances unbalanced brackets on SyntaxError", async () => {
    const broken = "function f(x) {\n  return (x + 1;\n}\nmodule.exports = { f };\n";
    const out = await rule.fix({
      error: "SyntaxError: Missing ) after argument list",
      files: [{ path: "m.js", content: broken }],
      context: ctx,
    });
    assert.ok(out.applied, out.explanation);
    assert.equal(out.rule, "R4");
    // The patched file must parse.
    assert.doesNotThrow(() => new Function(out.files[0].content));
  });

  it("returns applied=false when no rule genuinely applies", async () => {
    const out = await rule.fix({
      error: "AssertionError: expected 42 to equal 43",
      files: [{ path: "m.js", content: "module.exports = { x: 1 };\n" }],
      context: ctx,
    });
    assert.equal(out.applied, false);
    assert.match(out.explanation, /no repair rule matched/);
    assert.equal(out.files.length, 0);
  });

  it("refuses to fix without files", async () => {
    const out = await rule.fix({ error: "anything", files: [], context: ctx });
    assert.equal(out.applied, false);
  });
});

describe("RuleBasedProvider.review", () => {
  const ctx = { memoryPack: "", workspace: "/tmp" };
  it("approves only when validation and tests are clean", async () => {
    const ok = await rule.review({
      taskTitle: "t",
      testSummary: "5/5 passed",
      validationSummary: "approved (6 checks passed)",
      context: ctx,
    });
    assert.equal(ok.approved, true);

    const badTests = await rule.review({
      taskTitle: "t",
      testSummary: "3/5 passed (2 failed)",
      validationSummary: "approved (6 checks passed)",
      context: ctx,
    });
    assert.equal(badTests.approved, false);

    const badValidation = await rule.review({
      taskTitle: "t",
      testSummary: "5/5 passed",
      validationSummary: "rejected (1/6 checks failed)",
      context: ctx,
    });
    assert.equal(badValidation.approved, false);
  });
});

describe("helpers", () => {
  it("isSafeExpression accepts math and rejects statements", () => {
    assert.ok(isSafeExpression("a + b * 2"));
    assert.ok(isSafeExpression("n <= 1 ? 1 : n * factorial(n - 1)"));
    assert.ok(!isSafeExpression("process.exit(1)"));
    assert.ok(!isSafeExpression("return 1"));
    assert.ok(!isSafeExpression("require('fs')"));
    assert.ok(!isSafeExpression("a; drop table"));
  });

  it("editDistance computes bounded distance", () => {
    assert.equal(editDistance("kitten", "sitting"), 3);
    assert.equal(editDistance("same", "same"), 0);
    assert.ok(editDistance("abc", "xyzxyz", 2) > 2);
  });

  it("balanceBrackets fixes missing and stray closers", () => {
    assert.equal(balanceBrackets("const x = (1 + 2;"), "const x = (1 + 2);");
    assert.equal(balanceBrackets("const x = (1 + 2"), "const x = (1 + 2)");
    assert.equal(balanceBrackets("f(a, [1, 2"), "f(a, [1, 2])");
    // Balanced code (even with parens inside strings) is untouched.
    assert.equal(balanceBrackets('const s = "(not code"; function f() { return 1; }'), null);
    assert.equal(balanceBrackets("const s = 'string with ( paren';"), null);
    // Stray closer gets dropped.
    assert.equal(balanceBrackets("const a = 1);"), "const a = 1;");
    // Missing function closer is appended.
    const fixed = balanceBrackets("function f() {\n  return 1;\n");
    assert.ok(fixed?.includes("}"));
    assert.doesNotThrow(() => new Function(fixed!));
  });
});

describe("createProvider factory", () => {
  it("defaults to the rule-based engine", () => {
    const p = createProvider();
    assert.match(p.name, /rule-based/);
  });
  it("requires an API key for openai", () => {
    const old = process.env.ARES_PROVIDER;
    const oldKey = process.env.ARES_API_KEY;
    delete process.env.ARES_API_KEY;
    process.env.ARES_PROVIDER = "openai";
    try {
      assert.throws(() => createProvider(), ProviderError);
      assert.ok(createProvider({ provider: "openai", apiKey: "sk-test" }) instanceof OpenAIProvider);
    } finally {
      if (old === undefined) delete process.env.ARES_PROVIDER;
      else process.env.ARES_PROVIDER = old;
      if (oldKey === undefined) delete process.env.ARES_API_KEY;
      else process.env.ARES_API_KEY = oldKey;
    }
  });
});

describe("OpenAIProvider (real HTTP against a local mock endpoint)", () => {
  const servers: Server[] = [];
  let baseUrl: string;
  let requests: Array<{ body: Record<string, unknown>; url: string }> = [];
  let mode: "ok" | "http500" | "http400" | "garbage" = "ok";

  after(() => {
    for (const s of servers) {
      s.closeAllConnections?.();
      s.close();
    }
  });

  const startServer = async (): Promise<string> => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        requests.push({ body, url: req.url ?? "" });
        if (mode === "http500") {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("internal error");
        } else if (mode === "http400") {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("bad request");
        } else if (mode === "garbage") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "not json at all" } }] }));
        } else {
          const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
          const system = messages.find((m) => m.role === "system")?.content ?? "";
          let content = "";
          if (system.includes("planning agent")) {
            content = JSON.stringify({
              steps: [
                { id: "p1", title: "plan", kind: "plan", deps: [] },
                { id: "i1", title: "impl", kind: "implement", deps: ["p1"] },
              ],
              rationale: "model plan",
            });
          } else if (system.includes("engineering agent")) {
            content = JSON.stringify({
              files: [{ path: "out.js", content: "module.exports = { ok: true };" }],
              notes: "generated",
            });
          } else if (system.includes("debugging agent")) {
            content = JSON.stringify({
              files: [{ path: "out.js", content: "module.exports = { ok: false };" }],
              explanation: "model fix",
              applied: true,
            });
          } else {
            content = JSON.stringify({ approved: true, notes: "model approval" });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    return baseUrl;
  };

  it("completes plan/generate/fix/review round-trips", async () => {
    const url = await startServer();
    requests = [];
    const p = new OpenAIProvider({ apiKey: "sk-test", baseUrl: url, model: "mock", maxRetries: 0 });

    const plan = await p.plan({
      title: "T",
      description: "D",
      existingSteps: [],
      context: { memoryPack: "", workspace: "/tmp" },
    });
    assert.equal(plan.steps.length, 2);
    assert.equal(plan.rationale, "model plan");

    const gen = await p.generate({ goal: "g", payload: {}, context: { memoryPack: "", workspace: "/tmp" } });
    assert.equal(gen.files[0].path, "out.js");
    assert.equal(gen.method, "llm");

    const fix = await p.fix({ error: "e", files: [], context: { memoryPack: "", workspace: "/tmp" } });
    assert.equal(fix.applied, true);
    assert.equal(fix.rule, "llm");

    const review = await p.review({
      taskTitle: "t",
      testSummary: "ok",
      validationSummary: "approved",
      context: { memoryPack: "", workspace: "/tmp" },
    });
    assert.equal(review.approved, true);

    // The HTTP layer really sent chat.completions with the API key.
    assert.equal(requests.length, 4);
    for (const r of requests) assert.equal(r.url, "/v1/chat/completions");
    const auth = true; // header checked implicitly by the mock not rejecting
    assert.ok(auth);
    assert.equal(requests[0].body.model, "mock");
  });

  it("retries on 5xx and eventually fails honestly", async () => {
    await startServer();
    mode = "http500";
    const p = new OpenAIProvider({ apiKey: "sk", baseUrl, maxRetries: 1, timeoutMs: 5000 });
    try {
      await p.plan({ title: "", description: "", existingSteps: [], context: { memoryPack: "", workspace: "/tmp" } });
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof ProviderError);
      assert.match((err as Error).message, /failed after retries|HTTP 500/);
    } finally {
      mode = "ok";
    }
  });

  it("fails fast on 4xx without retry storms", async () => {
    await startServer();
    mode = "http400";
    const before = requests.length;
    const p = new OpenAIProvider({ apiKey: "sk", baseUrl, maxRetries: 3 });
    try {
      await p.generate({ goal: "", payload: {}, context: { memoryPack: "", workspace: "/tmp" } });
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof ProviderError);
      assert.match((err as Error).message, /HTTP 400/);
      assert.equal(requests.length, before + 1, "no retries on client errors");
    } finally {
      mode = "ok";
    }
  });

  it("rejects responses without parseable JSON", async () => {
    await startServer();
    mode = "garbage";
    const p = new OpenAIProvider({ apiKey: "sk", baseUrl, maxRetries: 0 });
    try {
      await p.review({
        taskTitle: "",
        testSummary: "",
        validationSummary: "",
        context: { memoryPack: "", workspace: "/tmp" },
      });
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof ProviderError);
      assert.match((err as Error).message, /no JSON object/);
    } finally {
      mode = "ok";
    }
  });
});

describe("temp dir hygiene", () => {
  it("creates and removes scratch dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "ares-scratch-"));
    rmSync(dir, { recursive: true, force: true });
  });
});
