import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  inferTestCommand,
  parseTap,
  runTests,
  splitCommand,
} from "../src/core/testing.js";

const here = dirname(fileURLToPath(import.meta.url));
// Tests run from dist/test → fixtures live at <repo>/test/fixtures
const fixtures = join(here, "..", "..", "test", "fixtures");

describe("splitCommand", () => {
  it("splits plain commands", () => {
    assert.deepEqual(splitCommand("node --test foo.js"), {
      file: "node",
      args: ["--test", "foo.js"],
    });
  });
  it("honors quoted arguments", () => {
    const { file, args } = splitCommand(`npm run "my script" -- --flag`);
    assert.equal(file, "npm");
    assert.deepEqual(args, ["run", "my script", "--", "--flag"]);
  });
  it("rejects empty commands", () => {
    assert.throws(() => splitCommand("   "), /empty command/);
  });
});

describe("parseTap", () => {
  it("parses a passing TAP stream", () => {
    const out = [
      "TAP version 13",
      "ok 1 - alpha works",
      "ok 2 - beta works",
      "1..2",
      "# tests 2",
      "# pass 2",
      "# fail 0",
    ].join("\n");
    const r = parseTap(out);
    assert.ok(r.recognized);
    assert.equal(r.total, 2);
    assert.equal(r.passed, 2);
    assert.equal(r.failed, 0);
    assert.equal(r.failures.length, 0);
  });

  it("parses failures with yaml diagnostics", () => {
    const out = [
      "TAP version 13",
      "not ok 1 - sums numbers",
      "  ---",
      "  message: expected 5 got -1",
      "  expected: 5",
      "  actual: -1",
      "  ...",
      "ok 2 - other",
      "1..2",
    ].join("\n");
    const r = parseTap(out);
    assert.equal(r.total, 2);
    assert.equal(r.passed, 1);
    assert.equal(r.failed, 1);
    assert.equal(r.failures[0].name, "sums numbers");
    assert.match(r.failures[0].details ?? "", /expected 5 got -1/);
  });

  it("handles skip directives", () => {
    const r = parseTap("TAP version 13\nok 1 - a\nok 2 - b # SKIP flaky\n1..2");
    assert.equal(r.passed, 1);
    assert.equal(r.skipped, 1);
    assert.equal(r.failed, 0);
  });

  it("handles bail out", () => {
    const r = parseTap("TAP version 13\nok 1 - a\nBail out! infrastructure exploded");
    assert.equal(r.failed, 1);
    assert.match(r.failures[0].message, /infrastructure exploded/);
  });

  it("flags non-TAP output as unrecognized", () => {
    const r = parseTap("hello world\nno tests here");
    assert.ok(!r.recognized);
  });
});

describe("runTests (real child processes)", () => {
  it("runs a real passing suite and reports success", async () => {
    const report = await runTests({
      command: "node --test --test-reporter=tap mathlib.test.js",
      cwd: join(fixtures, "passing"),
      timeoutMs: 30_000,
    });
    assert.equal(report.passed, true);
    assert.equal(report.format, "tap");
    assert.equal(report.total, 2);
    assert.equal(report.passedCount, 2);
    assert.equal(report.failedCount, 0);
    assert.equal(report.exitCode, 0);
    assert.ok(report.durationMs >= 0);
  });

  it("runs a real failing suite and captures the failure details", async () => {
    const report = await runTests({
      command: "node --test --test-reporter=tap mathlib.test.js",
      cwd: join(fixtures, "failing"),
      timeoutMs: 30_000,
    });
    assert.equal(report.passed, false);
    assert.equal(report.failedCount, 1);
    assert.equal(report.passedCount, 0);
    assert.ok(report.failures.length >= 1);
    // Real assertion failure from node:test — must mention the mismatch.
    assert.match(report.stdout + report.stderr, /5/);
    assert.notEqual(report.exitCode, 0);
  });

  it("kills and reports a timed-out command", async () => {
    const report = await runTests({
      command: "node --test --test-reporter=tap slow.test.js",
      cwd: join(fixtures, "timeout"),
      timeoutMs: 800,
    });
    assert.equal(report.timedOut, true);
    assert.equal(report.passed, false);
    assert.match(report.failures[0].message, /timed out/);
  });

  it("classifies non-TAP commands by exit code", async () => {
    const ok = await runTests({
      command: `node -e "console.log('hi')"`,
      cwd: fixtures,
      timeoutMs: 10_000,
    });
    assert.equal(ok.passed, true);
    assert.equal(ok.format, "exit-code");

    const bad = await runTests({
      command: `node -e "process.exit(3)"`,
      cwd: fixtures,
      timeoutMs: 10_000,
    });
    assert.equal(bad.passed, false);
    assert.equal(bad.exitCode, 3);
    assert.match(bad.failures[0].message, /exited with code 3/);
  });

  it("fails honestly when the command does not exist", async () => {
    await assert.rejects(
      runTests({ command: "definitely-not-a-real-binary-xyz", cwd: fixtures, timeoutMs: 5000 }),
      /ENOENT|not found|spawn/i,
    );
  });
});

describe("inferTestCommand", () => {
  it("prefers test/ directory when present", () => {
    const cmd = inferTestCommand(join(fixtures, "withtestdir"));
    assert.equal(cmd, "node --test --test-reporter=tap test/");
  });

  it("falls back to current directory", () => {
    const cmd = inferTestCommand(join(fixtures, "passing"));
    assert.equal(cmd, "node --test --test-reporter=tap .");
  });
});
