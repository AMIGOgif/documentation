/**
 * Reasoning provider abstraction.
 *
 * ARES separates *orchestration* (always deterministic and real) from
 * *reasoning* (planning, code generation, repairs), which is pluggable:
 *
 *   - `RuleBasedProvider` — the built-in deterministic engine. It performs
 *     genuine work: DAG decomposition from task descriptions, expression-based
 *     function synthesis, and error-driven source-code repair rules. It is NOT
 *     an LLM and does not pretend to be one — its capabilities and limits are
 *     documented in docs/PROVIDERS.md.
 *
 *   - `OpenAIProvider` — a real OpenAI-compatible chat-completions client
 *     (works with any endpoint exposing /v1/chat/completions). Selected via
 *     ARES_PROVIDER=openai + ARES_API_KEY (+ optional ARES_BASE_URL/ARES_MODEL).
 *
 * Every method returns structured output; callers never parse free text.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StepSpec } from "./task.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProviderContext {
  /** Project-memory context pack (relevant past decisions/results). */
  memoryPack: string;
  workspace: string;
}

export interface PlanInput {
  title: string;
  description: string;
  existingSteps: StepSpec[];
  context: ProviderContext;
  /** Id of the plan step that roots the generated DAG (when present). */
  planStepId?: string;
}

export interface PlanOutput {
  steps: StepSpec[];
  rationale: string;
}

export interface GenerateInput {
  goal: string;
  payload: Record<string, unknown>;
  context: ProviderContext;
}

export interface GeneratedFile {
  path: string;
  content: string;
}

export interface GenerateOutput {
  files: GeneratedFile[];
  notes: string;
  /** Which strategy produced the output (logged + shown in the dashboard). */
  method: string;
}

export interface FixInput {
  /** Concatenated failure text (test failures + stderr). */
  error: string;
  /** Source files implicated in the failure (path + current content). */
  files: GeneratedFile[];
  /** Behavior spec from the original implement step, when available. */
  spec?: Record<string, unknown>;
  context: ProviderContext;
}

export interface FixOutput {
  files: GeneratedFile[];
  explanation: string;
  applied: boolean;
  rule?: string;
}

export interface ReviewInput {
  taskTitle: string;
  testSummary: string;
  validationSummary: string;
  context: ProviderContext;
}

export interface ReviewOutput {
  approved: boolean;
  notes: string;
}

export interface ReasoningProvider {
  readonly name: string;
  plan(input: PlanInput): Promise<PlanOutput>;
  generate(input: GenerateInput): Promise<GenerateOutput>;
  fix(input: FixInput): Promise<FixOutput>;
  review(input: ReviewInput): Promise<ReviewOutput>;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

// ---------------------------------------------------------------------------
// Shared helpers (used by the rule engine, also handy for tests)
// ---------------------------------------------------------------------------

const UNSAFE_EXPR = /[^A-Za-z0-9_+\-*/%<>=!?:.,()\s|&[\]]/;
const MAX_EXPR = 600;

/** Identifiers that must never appear in a synthesized expression. */
const FORBIDDEN_IDENTIFIERS = new Set([
  "process", "require", "module", "exports", "global", "globalThis", "eval",
  "Function", "constructor", "__proto__", "import", "Buffer", "fetch",
  "XMLHttpRequest", "setTimeout", "setInterval", "Reflect", "Proxy", "debugger",
]);

/** True when `expr` is a pure expression safe to embed in `return (expr);`. */
export function isSafeExpression(expr: string): boolean {
  if (expr.length > MAX_EXPR || UNSAFE_EXPR.test(expr)) return false;
  // Reject statement keywords that could escape the expression context.
  if (/\b(return|throw|new|function|await|yield|delete)\b/.test(expr)) return false;
  const ids = expr.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
  return !ids.some((id) => FORBIDDEN_IDENTIFIERS.has(id));
}

/** Standard-library methods that are safe to call inside synthesized expressions. */
const SAFE_METHODS = new Set([
  // strings
  "toUpperCase", "toLowerCase", "charAt", "charCodeAt", "codePointAt", "includes",
  "indexOf", "lastIndexOf", "slice", "substring", "substr", "split", "join",
  "replace", "replaceAll", "trim", "trimStart", "trimEnd", "padStart", "padEnd",
  "repeat", "startsWith", "endsWith", "at", "normalize", "localeCompare", "toString",
  // arrays
  "concat", "flat", "flatMap", "map", "filter", "reduce", "reduceRight", "some",
  "every", "find", "findIndex", "findLast", "findLastIndex", "forEach", "sort",
  "reverse", "keys", "values", "entries", "fill", "copyWithin", "includes",
  // numbers / typed
  "toFixed", "toPrecision", "abs", "floor", "ceil", "round", "trunc", "sign",
  "sqrt", "pow", "min", "max",
  // regex / json
  "test", "exec", "parse", "stringify",
]);

/** Global conversion functions callable without a receiver. */
const SAFE_BARE_CALLS = new Set([
  "Boolean", "String", "Number", "parseInt", "parseFloat", "isNaN", "isFinite",
]);

/**
 * Validate every `identifier(` occurrence in a synthesized expression:
 *  - `x.name(...)` (preceded by `.`) → `name` must be a whitelisted
 *    standard method (covers `xs.reduce`, `s[0].toUpperCase`, `Math.max`, …);
 *  - bare `name(...)` → must be a declared spec function/param or a safe
 *    global constructor.
 * Forbidden identifiers (process, require, …) are blocked earlier by
 * isSafeExpression, so a method call on them never reaches this point.
 */
function assertSafeCalls(
  expr: string,
  allowedCallers: Set<string>,
  where: string,
): void {
  const callRe = /([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  for (const m of expr.matchAll(callRe)) {
    const name = m[1];
    const before = expr.slice(0, m.index ?? 0);
    if (before.endsWith(".")) {
      if (!SAFE_METHODS.has(name)) {
        throw new ProviderError(`spec: disallowed method "${name}" in ${where}`);
      }
      continue;
    }
    if (SAFE_BARE_CALLS.has(name)) continue;
    if (!allowedCallers.has(name)) {
      throw new ProviderError(`spec: call to unknown function "${name}" in ${where}`);
    }
  }
}

/** Compile a functions-spec into real, runnable module source (CJS). */
export function synthesizeModule(spec: Record<string, unknown>): string {
  const moduleName = typeof spec.module === "string" ? spec.module : "module";
  const functions = Array.isArray(spec.functions) ? (spec.functions as Record<string, unknown>[]) : [];
  const header = `/** Generated by ARES (${moduleName}) — synthesized from behavior spec. */\n`;
  const body: string[] = [];

  for (const fn of functions) {
    const name = String(fn.name ?? "");
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
      throw new ProviderError(`spec: invalid function name ${JSON.stringify(name)}`);
    }
    const params = Array.isArray(fn.params) ? fn.params.map(String) : [];
    for (const p of params) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p)) {
        throw new ProviderError(`spec: invalid param name ${JSON.stringify(p)}`);
      }
    }
    if (typeof fn.body === "string") {
      body.push(`function ${name}(${params.join(", ")}) {\n${fn.body}\n}`);
    } else if (typeof fn.returns === "string") {
      const expr = fn.returns.trim();
      if (!isSafeExpression(expr)) {
        throw new ProviderError(`spec: unsafe expression for ${name}: ${expr.slice(0, 80)}`);
      }
      const allowedCallers = new Set<string>([
        ...params,
        ...(spec.functions as { name?: string }[]).map((f) => String(f.name ?? "")),
      ]);
      assertSafeCalls(expr, allowedCallers, name);
      body.push(`function ${name}(${params.join(", ")}) {\n  return (${expr});\n}`);
    } else {
      body.push(
        `function ${name}(${params.join(", ")}) {\n  throw new Error("not implemented: ${name}");\n}`,
      );
    }
  }

  const exportNames = functions.map((f) => String(f.name));
  const exportsBlock =
    exportNames.length > 0
      ? `module.exports = { ${exportNames.join(", ")} };\n`
      : `module.exports = {};\n`;
  return `${header}\n${body.join("\n\n")}\n\n${exportsBlock}`;
}

/** Levenshtein distance with an early exit at `max`. */
export function editDistance(a: string, b: string, max = 4): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** All identifiers appearing in a source string (word chars, length > 1). */
export function identifiers(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) out.add(m[0]);
  return [...out];
}

/**
 * Bracket balance repair for common SyntaxErrors.
 * Counts (), [], {} outside strings/comments and appends missing closers
 * (or removes a trailing unmatched opener). Returns null when already balanced.
 */
export function balanceBrackets(source: string): string | null {
  const stack: { ch: string; idx: number }[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let i = 0;
  let changed = false;
  let mode: "code" | "sq" | "dq" | "template" | "line" | "block" = "code";

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (mode === "code") {
      if (c === "\\" ) { i += 2; continue; }
      if (c === "'") mode = "sq";
      else if (c === '"') mode = "dq";
      else if (c === "`") mode = "template";
      else if (c === "/" && next === "/") mode = "line";
      else if (c === "/" && next === "*") { mode = "block"; i++; }
      else if (c === "(" || c === "[" || c === "{") stack.push({ ch: c, idx: i });
      else if (c === ")" || c === "]" || c === "}") {
        if (stack.length === 0 || stack[stack.length - 1].ch !== pairs[c]) {
          // Unmatched closer — drop it.
          source = source.slice(0, i) + source.slice(i + 1);
          changed = true;
          continue;
        }
        stack.pop();
      }
    } else if (mode === "sq" || mode === "dq" || mode === "template") {
      if (c === "\\") { i += 2; continue; }
      if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"') || (mode === "template" && c === "`")) {
        mode = "code";
      }
    } else if (mode === "line") {
      if (c === "\n") mode = "code";
    } else if (mode === "block") {
      if (c === "*" && next === "/") { mode = "code"; i++; }
    }
    i++;
  }

  if (stack.length === 0) return changed ? source : null;

  // Repair each unclosed opener at a sensible position:
  //  - `{` blocks: close at end of file (missing trailing brace),
  //  - `(`/`[`: insert the closer right before the `;` or newline that
  //    terminates the statement (classic "Missing ) after argument list").
  // Innermost openers are repaired first so earlier indices stay valid.
  for (let k = stack.length - 1; k >= 0; k--) {
    const { ch, idx } = stack[k];
    const closer = ch === "(" ? ")" : ch === "[" ? "]" : "}";
    if (ch === "{") {
      source = source.replace(/\s*$/, "") + `\n${closer}\n`;
      continue;
    }
    const semi = source.indexOf(";", idx);
    const nl = source.indexOf("\n", idx);
    let pos = -1;
    if (semi !== -1 && nl !== -1) pos = Math.min(semi, nl);
    else pos = semi !== -1 ? semi : nl;
    if (pos === -1) source += closer;
    else source = source.slice(0, pos) + closer + source.slice(pos);
  }
  return source;
}

// ---------------------------------------------------------------------------
// Rule-based provider (built-in deterministic engine)
// ---------------------------------------------------------------------------

const STEP_TEMPLATES: Record<string, (id: string, title: string, deps: string[]) => StepSpec> = {
  plan: (id, title, deps) => ({ id, title, kind: "plan", deps, priority: 100 }),
  implement: (id, title, deps) => ({ id, title, kind: "implement", deps }),
  test: (id, title, deps) => ({ id, title, kind: "test", deps }),
  review: (id, title, deps) => ({ id, title, kind: "review", deps, priority: -10 }),
  report: (id, title, deps) => ({ id, title, kind: "report", deps, priority: -20 }),
};

export interface RuleBasedOptions {
  /** Max automatic decomposition items from free text. Default 40. */
  maxItems?: number;
}

export class RuleBasedProvider implements ReasoningProvider {
  readonly name = "rule-based (built-in deterministic engine)";
  private readonly maxItems: number;

  constructor(options: RuleBasedOptions = {}) {
    this.maxItems = options.maxItems ?? 40;
  }

  /**
   * Decompose a task into a concrete DAG.
   *
   * Strategy (documented, deterministic):
   *  1. If the caller already supplied concrete steps, keep them and only
   *     append the standard quality gates (test → review → report) when absent.
   *  2. Otherwise split the description into actionable items:
   *     - enumerated/bulleted lines become implement steps,
   *     - remaining prose becomes a single implement step,
   *     - then append test → review → report quality gates.
   *  3. Extract hints: test command (`test command:` or backticked `node --test…`),
   *     target files (`path.ext` mentions).
   */
  async plan(input: PlanInput): Promise<PlanOutput> {
    const { title, description, existingSteps, planStepId } = input;
    const rootId = planStepId ?? "plan";
    const provided = existingSteps.filter((s) => s.kind !== "plan");
    const rationaleParts: string[] = [];

    let steps: StepSpec[] = [];

    // Fenced code blocks are data (JSON specs), not prose to decompose —
    // strip them while preserving line structure so bullets stay intact.
    let inFence = false;
    const cleanDesc = description
      .split(/\r?\n/)
      .filter((line) => {
        if (/^\s*```/.test(line)) {
          inFence = !inFence;
          return false;
        }
        return !inFence;
      })
      .join("\n");

    if (provided.length > 0) {
      steps = provided.map((s) => {
        const deps = s.deps && s.deps.length > 0 ? [...s.deps] : [];
        // Root steps wait for the plan phase when a plan step exists.
        if (deps.length === 0 && planStepId && s.id !== planStepId) deps.push(planStepId);
        return { ...s, deps };
      });
      rationaleParts.push(`kept ${steps.length} explicitly specified step(s)`);
    } else {
      const items = this.extractItems(cleanDesc);
      rationaleParts.push(
        items.length > 0
          ? `decomposed description into ${items.length} actionable item(s)`
          : "single implementation step (no enumerable items found)",
      );
      const implDeps = [rootId];
      items.forEach((item, i) => {
        steps.push(STEP_TEMPLATES.implement(`impl-${i + 1}`, item, [...implDeps]));
      });
      if (steps.length === 0) {
        steps.push(STEP_TEMPLATES.implement("impl-1", `Implement: ${title}`, [...implDeps]));
      }
    }

    // Inline ```json fences in the description carry a behavior spec or files
    // that are attached to payload-less implementation steps (in order).
    for (const block of description.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
      try {
        const parsed = JSON.parse(block[1].trim()) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") continue;
        const target = steps.find((s) => s.kind === "implement" && !s.payload);
        if (!target) continue;
        if (Array.isArray(parsed.files)) {
          target.payload = { ...(target.payload ?? {}), files: parsed.files };
          rationaleParts.push(`attached inline files to ${target.id}`);
        } else if (parsed.functions) {
          target.payload = { ...(target.payload ?? {}), spec: parsed };
          rationaleParts.push(`attached inline JSON spec to ${target.id}`);
        }
      } catch {
        /* non-JSON fence — ignored */
      }
    }

    const command = this.extractTestCommand(description);
    const hasTest = steps.some((s) => s.kind === "test");
    if (!hasTest) {
      const testStep = STEP_TEMPLATES.test(
        "test",
        command ? `Run tests (${command})` : "Run automated tests",
        steps.map((s) => s.id),
      );
      if (command) testStep.payload = { command };
      steps.push(testStep);
      rationaleParts.push("appended automated test gate");
    }

    const testIds = steps.filter((s) => s.kind === "test").map((s) => s.id);

    // Report is assembled before the review so the reviewer can verify it.
    if (!steps.some((s) => s.kind === "report")) {
      steps.push(STEP_TEMPLATES.report("report", "Assemble final documented report", [...testIds]));
      rationaleParts.push("appended report step");
    }
    const reportIds = steps.filter((s) => s.kind === "report").map((s) => s.id);
    if (!steps.some((s) => s.kind === "review")) {
      steps.push(
        STEP_TEMPLATES.review("review", "Validate results against acceptance criteria", [
          ...testIds,
          ...reportIds,
        ]),
      );
      rationaleParts.push("appended review gate");
    }

    // Priority shaping: implementation before tests before review.
    for (const s of steps) {
      if (s.priority === undefined) {
        s.priority = s.kind === "implement" ? 10 : s.kind === "test" ? 5 : 0;
      }
    }

    return { steps, rationale: rationaleParts.join("; ") };
  }

  private extractItems(description: string): string[] {
    const lines = description.split(/\r?\n/);
    const items: string[] = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const bullet = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (bullet && bullet[1].trim().length > 2) {
        items.push(bullet[1].trim());
      }
    }
    if (items.length > 0) return items.slice(0, this.maxItems);

    // No bullets: split prose into sentences that start with an imperative verb.
    const sentences = description
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 10);
    const imperative = sentences.filter((s) =>
      /^(build|create|implement|write|add|design|set up|setup|generate|make|develop|test|verify|document)\b/i.test(s),
    );
    const chosen = imperative.length > 0 ? imperative : sentences.slice(0, 1);
    return chosen.slice(0, this.maxItems);
  }

  private extractTestCommand(description: string): string | undefined {
    const explicit = /test\s+command[:=]\s*`?([^\n`]+)`?/i.exec(description);
    if (explicit) return explicit[1].trim();
    const backtick = /`(node --test[^`]+|npm test[^`]*)`/.exec(description);
    if (backtick) return backtick[1].trim();
    return undefined;
  }

  /** Code generation from a structured spec — real synthesis, no stubs claimed as done. */
  async generate(input: GenerateInput): Promise<GenerateOutput> {
    const { payload } = input;

    // 1. Verbatim files supplied by the task author (tests, configs, fixtures).
    if (Array.isArray(payload.files)) {
      const files = (payload.files as GeneratedFile[]).map((f) => ({
        path: String(f.path),
        content: String(f.content),
      }));
      if (files.length > 0) {
        return { files, notes: `wrote ${files.length} file(s) verbatim from step payload`, method: "verbatim" };
      }
    }

    // 2. Behavior-spec synthesis (functions with `returns` expressions / raw bodies).
    if (payload.spec && typeof payload.spec === "object") {
      const source = synthesizeModule(payload.spec as Record<string, unknown>);
      const spec = payload.spec as Record<string, unknown>;
      const rel = typeof spec.out === "string" ? spec.out : `src/${spec.module ?? "module"}.js`;
      return {
        files: [{ path: rel, content: source }],
        notes: `synthesized ${((spec.functions as unknown[]) ?? []).length} function(s) from behavior spec`,
        method: "spec-synthesis",
      };
    }

    throw new ProviderError(
      `rule-based generate: no usable payload (need "files" or "spec"); goal was: ${input.goal.slice(0, 120)}`,
    );
  }

  /**
   * Error-driven repair. Each rule inspects REAL failure text and REAL source,
   * and a patch is only returned when a rule genuinely applies; otherwise
   * `applied: false` is returned so the system can escalate honestly.
   */
  async fix(input: FixInput): Promise<FixOutput> {
    const { error, files, spec } = input;
    if (files.length === 0) {
      return { files: [], explanation: "no source files provided to fix", applied: false };
    }

    // R1: unimplemented scaffold + behavior spec available → synthesize for real.
    if (/not implemented/i.test(error) || files.some((f) => /not implemented:/i.test(f.content))) {
      if (spec && typeof spec === "object" && Array.isArray((spec as Record<string, unknown>).functions)) {
        try {
          const source = synthesizeModule(spec as Record<string, unknown>);
          const target = files.find((f) => f.path.endsWith(".js")) ?? files[0];
          return {
            files: [{ path: target.path, content: source }],
            explanation:
              "R1(not-implemented): compiled behavior spec into concrete function bodies",
            applied: true,
            rule: "R1",
          };
        } catch (err) {
          // fall through to other rules
          void err;
        }
      }
    }

    // R2: ReferenceError with a near-identical identifier in scope → rename.
    const refErr = /ReferenceError: (\w+) is not defined/.exec(error);
    if (refErr) {
      const bad = refErr[1];
      for (const file of files) {
        const ids = identifiers(file.content).filter((id) => id !== bad);
        const candidate = ids.find(
          (id) =>
            id.toLowerCase() === bad.toLowerCase() ||
            (editDistance(id.toLowerCase(), bad.toLowerCase(), 2) <= 2 && id.length > 2),
        );
        if (candidate) {
          const re = new RegExp(`\\b${bad}\\b`, "g");
          if (new RegExp(`\\b${bad}\\b`).test(file.content)) {
            const patched = file.content.replace(re, candidate);
            const ok = await checkSyntax(patched, file.path);
            if (ok) {
              return {
                files: [{ path: file.path, content: patched }],
                explanation: `R2(undefined-identifier): replaced undefined "${bad}" with in-scope "${candidate}"`,
                applied: true,
                rule: "R2",
              };
            }
          }
        }
      }
    }

    // R3: missing export / module-system mismatch.
    for (const file of files) {
      if (!/\.(js|cjs|mjs)$/.test(file.path)) continue;

      // R3a: `module is not defined` (ESM syntax executed as CJS) → convert exports.
      if (/module is not defined|exports is not defined/i.test(error + file.content)) {
        const esmExports = [...file.content.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+(\w+)/g)].map(
          (m) => m[1],
        );
        if (esmExports.length > 0) {
          let patched = file.content.replace(
            /export\s+(async\s+)?(function|const|let|var|class)\s+(\w+)/g,
            "$1$2 $3",
          );
          patched += `\nmodule.exports = { ${esmExports.join(", ")} };\n`;
          const ok = await checkSyntax(patched, file.path);
          if (ok) {
            return {
              files: [{ path: file.path, content: patched }],
              explanation: `R3a(module-mismatch): converted ESM exports to CommonJS (${esmExports.join(", ")})`,
              applied: true,
              rule: "R3a",
            };
          }
        }
      }

      // R3b: `X is not a function` while X is defined but not exported.
      const notFunc = /(\w+) is not a function/.exec(error);
      if (notFunc) {
        const name = notFunc[1];
        const defined = new RegExp(`(?:function\\s+${name}\\b|const\\s+${name}\\s*=|let\\s+${name}\\s*=)`).test(
          file.content,
        );
        const exported = new RegExp(`module\\.exports[^;]*\\b${name}\\b`).test(file.content) ||
          new RegExp(`exports\\.${name}\\b`).test(file.content) ||
          new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${name}\\b`).test(file.content);
        if (defined && !exported) {
          let patched: string;
          if (/module\.exports\s*=\s*\{[^}]*\}/.test(file.content)) {
            patched = file.content.replace(/module\.exports\s*=\s*\{/, `module.exports = {\n  ${name},`);
          } else if (/module\.exports\s*=\s*module\.exports/.test(file.content) || /module\.exports\s*=\s*\{\s*\}/.test(file.content)) {
            patched = file.content.replace(/module\.exports\s*=\s*(?:module\.exports\s*\|\|\s*\{\}|\{\s*\})/, `module.exports = { ${name} }`);
          } else {
            patched = `${file.content.trimEnd()}\nmodule.exports = { ${name} };\n`;
          }
          const ok = await checkSyntax(patched, file.path);
          if (ok) {
            return {
              files: [{ path: file.path, content: patched }],
              explanation: `R3b(missing-export): exported defined symbol "${name}"`,
              applied: true,
              rule: "R3b",
            };
          }
        }
      }
    }

    // R4: SyntaxError from unbalanced brackets → balance and re-check.
    if (/SyntaxError/i.test(error)) {
      for (const file of files) {
        const balanced = balanceBrackets(file.content);
        if (balanced && balanced !== file.content) {
          const ok = await checkSyntax(balanced, file.path);
          if (ok) {
            return {
              files: [{ path: file.path, content: balanced }],
              explanation: "R4(syntax-balance): repaired unbalanced brackets",
              applied: true,
              rule: "R4",
            };
          }
        }
      }
    }

    return {
      files: [],
      explanation: `no repair rule matched the failure; manual intervention required. Error: ${error.slice(0, 300)}`,
      applied: false,
    };
  }

  /**
   * Review verdict from REAL inputs: the mechanical validation summary and the
   * test summary decide approval; the provider only phrases the notes.
   */
  async review(input: ReviewInput): Promise<ReviewOutput> {
    const approved = /approved/i.test(input.validationSummary) && !/failed|rejected/i.test(input.testSummary);
    return {
      approved,
      notes: approved
        ? `mechanical validation passed; tests: ${input.testSummary}`
        : `blocked — validation: ${input.validationSummary}; tests: ${input.testSummary}`,
    };
  }
}

/** Syntax-check a candidate patch with `node --check` (real child process). */
async function checkSyntax(source: string, path: string): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const dir = await mkdtemp(joinPath(tmpdir(), "ares-check-"));
  const file = joinPath(dir, path.replace(/[\\/]/g, "_"));
  try {
    await writeFile(file, source, "utf8");
    return await new Promise<boolean>((resolve) => {
      const child = spawn(process.execPath, ["--check", file], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible provider (real HTTP client)
// ---------------------------------------------------------------------------

export interface OpenAIProviderOptions {
  apiKey: string;
  baseUrl?: string; // default https://api.openai.com/v1
  model?: string; // default gpt-4o-mini
  timeoutMs?: number;
  maxRetries?: number;
}

export class OpenAIProvider implements ReasoningProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: OpenAIProviderOptions) {
    if (!options.apiKey) throw new ProviderError("OpenAIProvider: apiKey is required");
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = options.model ?? "gpt-4o-mini";
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.name = `openai-compatible (${this.model} @ ${this.baseUrl})`;
  }

  private async chat(system: string, user: string): Promise<string> {
    let lastError = "";
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0.2,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          lastError = `HTTP ${res.status}: ${text.slice(0, 300)}`;
          if (res.status === 429 || res.status >= 500) {
            await sleep(500 * (attempt + 1));
            continue;
          }
          throw new ProviderError(`openai request failed — ${lastError}`);
        }
        const data = (await res.json()) as {
          choices?: { message?: { content?: string } }[];
        };
        const content = data.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.length === 0) {
          throw new ProviderError("openai response missing choices[0].message.content");
        }
        return content;
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt === this.maxRetries) {
          throw new ProviderError(`openai request failed after retries — ${lastError}`);
        }
        await sleep(500 * (attempt + 1));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ProviderError(`openai request failed — ${lastError}`);
  }

  private static extractJson(text: string): unknown {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    const raw = fenced ? fenced[1] : text;
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end === -1) throw new ProviderError(`no JSON object in model output: ${text.slice(0, 200)}`);
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch (err) {
      throw new ProviderError(`invalid JSON from model: ${(err as Error).message}`);
    }
  }

  async plan(input: PlanInput): Promise<PlanOutput> {
    const system =
      "You are the planning agent of ARES. Decompose the task into steps with ids, kinds " +
      '(plan|implement|test|fix|review|report|custom), deps arrays and priorities. ' +
      'Respond with ONLY JSON: {"steps":[...],"rationale":"..."}.';
    const user = JSON.stringify({
      title: input.title,
      description: input.description,
      existingSteps: input.existingSteps,
      memoryContext: input.context.memoryPack,
    });
    const out = OpenAIProvider.extractJson(await this.chat(system, user)) as PlanOutput;
    if (!Array.isArray(out.steps) || out.steps.length === 0) {
      throw new ProviderError("model returned no steps");
    }
    return { steps: out.steps, rationale: String(out.rationale ?? "model plan") };
  }

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    const system =
      "You are the engineering agent of ARES. Produce the exact files needed to accomplish the goal. " +
      'Respond with ONLY JSON: {"files":[{"path":"...","content":"..."}],"notes":"..."}. ' +
      "Content must be complete and runnable.";
    const user = JSON.stringify({
      goal: input.goal,
      payload: input.payload,
      memoryContext: input.context.memoryPack,
    });
    const out = OpenAIProvider.extractJson(await this.chat(system, user)) as GenerateOutput;
    if (!Array.isArray(out.files) || out.files.length === 0) {
      throw new ProviderError("model returned no files");
    }
    return { files: out.files, notes: String(out.notes ?? ""), method: "llm" };
  }

  async fix(input: FixInput): Promise<FixOutput> {
    const system =
      "You are the debugging agent of ARES. Repair the source files so the tests pass. " +
      'Respond with ONLY JSON: {"files":[{"path":"...","content":"..."}],"explanation":"...","applied":true}. ' +
      "Only set applied=true if you actually changed code.";
    const user = JSON.stringify({
      error: input.error,
      files: input.files,
      spec: input.spec,
      memoryContext: input.context.memoryPack,
    });
    const out = OpenAIProvider.extractJson(await this.chat(system, user)) as FixOutput;
    return {
      files: Array.isArray(out.files) ? out.files : [],
      explanation: String(out.explanation ?? ""),
      applied: out.applied === true && Array.isArray(out.files) && out.files.length > 0,
      rule: "llm",
    };
  }

  async review(input: ReviewInput): Promise<ReviewOutput> {
    const system =
      "You are the review agent of ARES. Approve only when the validation and test summaries show success. " +
      'Respond with ONLY JSON: {"approved":true|false,"notes":"..."}.';
    const user = JSON.stringify(input);
    const out = OpenAIProvider.extractJson(await this.chat(system, user)) as ReviewOutput;
    return { approved: out.approved === true, notes: String(out.notes ?? "") };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  provider?: "rule" | "openai";
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export function createProvider(config: ProviderConfig = {}): ReasoningProvider {
  const which = config.provider ?? (process.env.ARES_PROVIDER as "rule" | "openai" | undefined) ?? "rule";
  if (which === "openai") {
    const apiKey = config.apiKey ?? process.env.ARES_API_KEY ?? "";
    if (!apiKey) {
      throw new ProviderError("ARES_PROVIDER=openai requires ARES_API_KEY to be set");
    }
    return new OpenAIProvider({
      apiKey,
      baseUrl: config.baseUrl ?? process.env.ARES_BASE_URL,
      model: config.model ?? process.env.ARES_MODEL,
    });
  }
  return new RuleBasedProvider();
}

/** Convenience: read a workspace file into the FixInput shape. */
export async function readWorkspaceFiles(
  workspace: string,
  paths: string[],
): Promise<GeneratedFile[]> {
  const out: GeneratedFile[] = [];
  for (const p of paths) {
    try {
      out.push({ path: p, content: await readFile(join(workspace, p), "utf8") });
    } catch {
      /* missing files are skipped; the fixer sees what exists */
    }
  }
  return out;
}
