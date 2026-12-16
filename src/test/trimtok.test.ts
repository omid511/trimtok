import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { applyPatchText, extractSymbols, lineHash } from "../hedit/index.js";
import { buildFtsQueries, getDb, indexFile, runQuery } from "../ctx/index.js";
import { runAgyDedup, runAgyGuard, runClaudeGuard, runCodexGuard } from "../hooks/index.js";
import { detectAll, installHarness, uninstallHarness } from "../adapters/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ============================================================================
// 1. hedit tests
// ============================================================================
test("hedit: symbol extraction across Python, TS, and Markdown", () => {
  const pyLines = [
    "MAX_RETRIES = 5",
    "",
    "class Worker:",
    "    def run(self, x, y):",
    "        return x + y",
    "",
    "def helper(a):",
    "    return a * 2",
  ];
  const pySyms = extractSymbols("app.py", pyLines);
  assert.ok(pySyms.some((s) => s.kind === "const" && s.label.startsWith("MAX_RETRIES")));
  const cls = pySyms.find((s) => s.kind === "class");
  assert.ok(cls && cls.start === 3 && cls.end === 5);
  const method = pySyms.find((s) => s.kind === "method");
  assert.ok(method && method.start === 4 && method.end === 5);
  const fn = pySyms.find((s) => s.kind === "fn");
  assert.ok(fn && fn.start === 7 && fn.end === 8);

  const tsLines = ["export function calc(a: number) {", "  return a + 1;", "}", "export interface Foo {", "  id: string;", "}"];
  const tsSyms = extractSymbols("calc.ts", tsLines);
  assert.equal(tsSyms.length, 2);
  assert.equal(tsSyms[0]?.start, 1);
  assert.equal(tsSyms[0]?.end, 3);

  const mdLines = ["# Intro", "hello", "## Details", "world", "# Next", "end"];
  const mdSyms = extractSymbols("doc.md", mdLines);
  assert.equal(mdSyms.length, 3);
  assert.equal(mdSyms[0]?.end, 4);
  assert.equal(mdSyms[1]?.end, 4);
  assert.equal(mdSyms[2]?.start, 5);
});

test("hedit: atomic multi-hunk replace, delete, insert, CRLF preservation, and stale-hash rejection", () => {
  const dir = makeTempDir("td-hedit-");
  try {
    const fp = join(dir, "sample.txt");
    const lines = ["line1", "line2", "line3", "line4", "line5"];
    writeFileSync(fp, `${lines.join("\r\n")}\r\n`, "utf8");

    const h2 = lineHash("line2");
    const h3 = lineHash("line3");
    const h5 = lineHash("line5");

    // Stale hash should throw and leave file untouched
    assert.throws(() => applyPatchText(fp, `@2#zz\nbad\n@@\n`), /Hash mismatch/);
    assert.equal(readFileSync(fp, "utf8"), `${lines.join("\r\n")}\r\n`);

    // Valid multi-hunk patch: delete line2..3, insert after line5
    const patch = `@2#${h2}..3#${h3}!\n@5#${h5}+\nline6\nline7\n@@\n`;
    const res = applyPatchText(fp, patch);
    assert.equal(res.ops, 2);
    assert.equal(res.removed, 2);
    assert.equal(res.added, 2);
    assert.equal(res.total, 5);

    const updated = readFileSync(fp, "utf8");
    assert.equal(updated, "line1\r\nline4\r\nline5\r\nline6\r\nline7\r\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. ctx tests (SQLite FTS5)
// ============================================================================
test("ctx: FTS5 indexing, mtime caching, invalidation, BM25 query, and CLI spill", async () => {
  const dir = makeTempDir("td-ctx-");
  const prevCache = process.env.TRIMTOK_CACHE_DIR;
  process.env.TRIMTOK_CACHE_DIR = join(dir, "cache");
  try {
    const doc = join(dir, "journal.md");
    const body = [
      "# Section Alpha",
      "The cache retention threshold for Codex is 30 minutes before cold miss.",
      ...Array.from({ length: 80 }, (_, i) => `filler alpha line ${i}`),
      "# Section Beta",
      "The calibration constant gamma_delta_42 equals 0.875 in production.",
    ].join("\n");
    writeFileSync(doc, body, "utf8");

    const db = await getDb();
    try {
      const r1 = indexFile(db, doc);
      assert.equal(r1.cached, false);
      assert.ok(r1.chunks >= 3);

      // Second index hits mtime+size cache
      const r2 = indexFile(db, doc);
      assert.equal(r2.cached, true);

      // BM25 query finds exact section
      const hits = runQuery(db, "gamma_delta_42 production", r1.src, 3);
      assert.ok(hits.length >= 1);
      assert.ok(hits[0]?.body.includes("0.875"));

      // Modify file -> cache invalidates automatically
      writeFileSync(doc, `${body}\n# Section Gamma\nnew_token_omega_99 = true\n`, "utf8");
      const r3 = indexFile(db, doc);
      assert.equal(r3.cached, false);
      const hits2 = runQuery(db, "new_token_omega_99", r3.src, 3);
      assert.ok(hits2.length >= 1);
    } finally {
      db.close();
    }

    // Verify FTS5 query builder handles quotes & operators safely
    const qs = buildFtsQueries('"exact phrase" alpha OR beta');
    assert.equal(qs.length, 2);
    assert.ok(qs[0]?.includes('"exact phrase"'));

    // Test `ctx run` overflow spill + `ctx q` recovery via compiled CLI
    const ctxBin = join(process.cwd(), "dist", "ctx-bin.js");
    const runRes = spawnSync(
      process.execPath,
      [ctxBin, "run", "--cap", "20", "--", process.execPath, "-e", 'for (let i=1;i<=120;i++) console.log(i===65 ? "NEEDLE_ERROR_777 failed" : "log line " + i)'],
      { encoding: "utf8", env: { ...process.env, TRIMTOK_CACHE_DIR: join(dir, "cache") } },
    );
    assert.equal(runRes.status, 0);
    const m = /--src\s+(run_[0-9a-f]+)/.exec(runRes.stdout);
    assert.ok(m?.[1], `Expected spilled src id in output:\n${runRes.stdout}`);

    const qRes = spawnSync(process.execPath, [ctxBin, "q", "NEEDLE_ERROR_777", "--src", m[1]], {
      encoding: "utf8",
      env: { ...process.env, TRIMTOK_CACHE_DIR: join(dir, "cache") },
    });
    assert.equal(qRes.status, 0);
    assert.ok(qRes.stdout.includes("NEEDLE_ERROR_777 failed"));
  } finally {
    if (prevCache === undefined) delete process.env.TRIMTOK_CACHE_DIR;
    else process.env.TRIMTOK_CACHE_DIR = prevCache;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Hook tests (AGY guard, AGY dedup, Claude guard, Codex guard)
// ============================================================================
test("hooks: agy-guard, claude-guard, codex-guard allow/deny behavior", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".td-hooks-"));
  const tmpScratch = join(tmpdir(), `td-scratch-${process.pid}.py`);
  try {
    const bigFile = join(dir, "big.py");
    const smallFile = join(dir, "small.py");
    const newFile = join(dir, "new.py");
    const bigContent = Array.from({ length: 900 }, (_, i) => `line_${i} = ${i} # padding padding padding padding`).join("\n");
    writeFileSync(bigFile, bigContent);
    writeFileSync(smallFile, "x = 1\n");
    writeFileSync(tmpScratch, bigContent);

    // AGY guard
    const agyDenyWrite = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "write_file", args: { Path: bigFile, Overwrite: true } } })));
    assert.equal(agyDenyWrite.decision, "deny");

    const agyAllowTmp = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "write_file", args: { Path: tmpScratch, Overwrite: true } } })));
    assert.equal(agyAllowTmp.decision, "allow");

    const agyAllowAppend = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "write_file", args: { Path: bigFile, Append: true } } })));
    assert.equal(agyAllowAppend.decision, "allow");

    const agyAllowNew = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "write_file", args: { Path: newFile } } })));
    assert.equal(agyAllowNew.decision, "allow");

    const agyDenyRead = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "read_file", args: { Path: bigFile } } })));
    assert.equal(agyDenyRead.decision, "deny");

    const agyAllowBounded = JSON.parse(await runAgyGuard(JSON.stringify({ toolCall: { name: "read_file", args: { Path: bigFile, StartLine: 1, EndLine: 50 } } })));
    assert.equal(agyAllowBounded.decision, "allow");

    // Claude guard
    const claudeDenyWrite = JSON.parse(await runClaudeGuard(JSON.stringify({ tool_name: "Write", tool_input: { file_path: bigFile, content: "x".repeat(5000) } })));
    assert.equal(claudeDenyWrite.hookSpecificOutput?.permissionDecision, "deny");

    const claudeAllowSmall = JSON.parse(await runClaudeGuard(JSON.stringify({ tool_name: "Write", tool_input: { file_path: smallFile, content: "x".repeat(5000) } })));
    assert.deepEqual(claudeAllowSmall, {});

    const claudeDenyRead = JSON.parse(await runClaudeGuard(JSON.stringify({ tool_name: "Read", tool_input: { file_path: bigFile } })));
    assert.equal(claudeDenyRead.hookSpecificOutput?.permissionDecision, "deny");

    const claudeAllowRange = JSON.parse(await runClaudeGuard(JSON.stringify({ tool_name: "Read", tool_input: { file_path: bigFile, offset: 10, limit: 50 } })));
    assert.deepEqual(claudeAllowRange, {});

    // Codex guard + fail-open on malformed input
    const codexDeny = JSON.parse(await runCodexGuard(JSON.stringify({ tool_name: "write_file", tool_input: { path: bigFile, content: "x".repeat(5000) } })));
    assert.equal(codexDeny.decision, "block");
    assert.deepEqual(JSON.parse(await runCodexGuard("not-json")), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmpScratch, { force: true });
  }
});

test("hooks: agy-dedup deduplicates subsets and invalidates on edit or CHECKPOINT compaction", async () => {
  const dir = makeTempDir("td-dedup-");
  const prevCache = process.env.TRIMTOK_CACHE_DIR;
  process.env.TRIMTOK_CACHE_DIR = join(dir, "cache");
  try {
    const file = join(dir, "doc.md");
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(file, "hello world\n".repeat(300));
    writeFileSync(transcript, '{"type":"STEP","step_index":1}\n');

    const conv = "conv-test-1";
    // Step 2: initial read (1..200) -> allowed
    const r1 = JSON.parse(await runAgyDedup(JSON.stringify({ conversationId: conv, stepIdx: 2, transcriptPath: transcript, toolCall: { name: "read_file", args: { Path: file, StartLine: 1, EndLine: 200 } } })));
    assert.deepEqual(r1, {});

    // Step 5: subset read (20..80) -> DEDUP!
    const r2 = JSON.parse(await runAgyDedup(JSON.stringify({ conversationId: conv, stepIdx: 5, transcriptPath: transcript, toolCall: { name: "read_file", args: { Path: file, StartLine: 20, EndLine: 80 } } })));
    assert.ok(typeof r2.overwriteResult === "string" && r2.overwriteResult.includes("[DEDUP:"));

    // Step 6: edit_file invalidates cache
    await runAgyDedup(JSON.stringify({ conversationId: conv, stepIdx: 6, transcriptPath: transcript, toolCall: { name: "edit_file", args: { Path: file } } }));

    // Step 7: re-read allowed after edit
    const r3 = JSON.parse(await runAgyDedup(JSON.stringify({ conversationId: conv, stepIdx: 7, transcriptPath: transcript, toolCall: { name: "read_file", args: { Path: file, StartLine: 1, EndLine: 200 } } })));
    assert.deepEqual(r3, {});

    // Step 10: CHECKPOINT compaction resets cache so Step 12 re-read is allowed!
    writeFileSync(transcript, '{"type":"STEP","step_index":1}\n{"type":"CHECKPOINT","step_index":10}\n');
    const r4 = JSON.parse(await runAgyDedup(JSON.stringify({ conversationId: conv, stepIdx: 12, transcriptPath: transcript, toolCall: { name: "read_file", args: { Path: file, StartLine: 1, EndLine: 200 } } })));
    assert.deepEqual(r4, {});
  } finally {
    if (prevCache === undefined) delete process.env.TRIMTOK_CACHE_DIR;
    else process.env.TRIMTOK_CACHE_DIR = prevCache;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Harness adapters (install -> idempotent reinstall -> uninstall)
// ============================================================================
test("adapters: isolated install, preservation of existing hooks/rules, and clean uninstall across all 5 harnesses", async () => {
  const fakeHome = mkdtempSync(join(process.cwd(), ".td-home-"));
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevCodex = process.env.CODEX_HOME;
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  delete process.env.PI_CODING_AGENT_DIR;

  try {
    // Seed fake home with all 4 harnesses + existing user config
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "# My Existing Claude Rules\nKeep this.\n");
    writeFileSync(
      join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }] }] } }, null, 2),
    );

    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "AGENTS.md"), "# Existing Codex Rules\n");
    writeFileSync(join(fakeHome, ".codex", "config.toml"), "[features]\nhooks = true\n");
    writeFileSync(
      join(fakeHome, ".codex", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo existing-orca" }] }] } }, null, 2),
    );

    mkdirSync(join(fakeHome, ".gemini", "config", "plugins"), { recursive: true });
    const t3Prof1 = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "prof1", "config");
    const t3Prof2 = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "prof2", "config");
    mkdirSync(t3Prof1, { recursive: true });
    mkdirSync(join(t3Prof2, "plugins"), { recursive: true });
    // prof1 symlinks plugins to ~/.gemini/config/plugins (should be deduplicated!)
    symlinkSync(join(fakeHome, ".gemini", "config", "plugins"), join(t3Prof1, "plugins"));

    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(fakeHome, ".pi", "agent", "AGENTS.md"), "# Existing Pi Rules\n");
    mkdirSync(join(fakeHome, ".omp", "agent"), { recursive: true });

    const ctx = { homeDir: fakeHome, binCmd: "trimtok" };
    const before = detectAll(ctx);
    assert.equal(before.filter((h) => h.detected).length, 5);
    assert.equal(before.filter((h) => h.installed).length, 0);

    // Install all 5 twice (idempotency check)
    for (let pass = 0; pass < 2; pass++) {
      for (const id of ["claude", "codex", "agy", "pi", "omp"] as const) {
        installHarness(id, ctx);
      }
    }

    const after = detectAll(ctx);
    assert.equal(after.filter((h) => h.installed).length, 5);

    // Runtime-verify the generated Pi extension (write guard + read guard + dedup + session_compact reset)
    const piExtPath = join(fakeHome, ".pi", "agent", "extensions", "trimtok-guard.ts");
    const piMod = await import(piExtPath);
    const handlers: Record<string, (...a: any[]) => any> = {};
    piMod.default({ on(ev: string, fn: (...a: any[]) => any) { handlers[ev] = fn; } });
    const bigSrc = join(fakeHome, "big.py");
    writeFileSync(bigSrc, "x = 1 # padding padding padding padding padding\n".repeat(900));
    const wBlock = await handlers.tool_call?.({ toolName: "write", input: { path: bigSrc, content: "y".repeat(5000) } }, { cwd: fakeHome });
    assert.equal(wBlock?.block, true);
    const rBlock = await handlers.tool_call?.({ toolName: "read", input: { path: bigSrc } }, { cwd: fakeHome });
    assert.equal(rBlock?.block, true);
    const r1 = await handlers.tool_result?.({ toolName: "read", input: { path: bigSrc, offset: 1, limit: 200 } }, { cwd: fakeHome });
    assert.equal(r1, undefined);
    const r2 = await handlers.tool_result?.({ toolName: "read", input: { path: bigSrc, offset: 10, limit: 50 } }, { cwd: fakeHome });
    assert.ok(r2?.content?.[0]?.text?.includes("[DEDUP:"));
    handlers.session_compact?.();
    const r3 = await handlers.tool_result?.({ toolName: "read", input: { path: bigSrc, offset: 10, limit: 50 } }, { cwd: fakeHome });
    assert.equal(r3, undefined);

    // Verify existing Claude hook & rule preserved and no duplicate trimtok blocks
    const claudeSettings = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettings.hooks.PreToolUse.length, 3); // 1 rtk + 2 trimtok
    const claudeMd = readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
    assert.ok(claudeMd.includes("# My Existing Claude Rules"));
    assert.equal(claudeMd.match(/trimtok:start/g)?.length, 1);

    // Verify existing Codex hook preserved
    const codexHooks = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8"));
    assert.equal(codexHooks.hooks.PreToolUse.length, 2);

    // Verify AGY installed to ~/.gemini/config/plugins/trimtok and prof2 (deduplicating symlinked prof1)
    const agyHooks1 = JSON.parse(readFileSync(join(fakeHome, ".gemini", "config", "plugins", "trimtok", "hooks.json"), "utf8"));
    assert.equal(agyHooks1["trimtok-guard"]?.PreToolUse?.[0]?.hooks?.[0]?.command, "trimtok hook agy-guard");
    assert.equal(agyHooks1["trimtok-dedup"]?.PostToolUse?.[0]?.hooks?.[0]?.command, "trimtok hook agy-dedup");
    const agyHooks2 = JSON.parse(readFileSync(join(t3Prof2, "plugins", "trimtok", "hooks.json"), "utf8"));
    assert.equal(agyHooks2["trimtok-guard"]?.enabled, true);

    // Uninstall all 5 and verify clean restoration
    for (const id of ["claude", "codex", "agy", "pi", "omp"] as const) {
      uninstallHarness(id, ctx);
    }
    const finalStatus = detectAll(ctx);
    assert.equal(finalStatus.filter((h) => h.installed).length, 0);
    assert.equal(readFileSync(join(fakeHome, ".pi", "agent", "AGENTS.md"), "utf8"), "# Existing Pi Rules\n");

    // Original user content still intact
    assert.equal(readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8"), "# My Existing Claude Rules\nKeep this.\n");
    const claudeAfter = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeAfter.hooks.PreToolUse.length, 1);
    assert.equal(claudeAfter.hooks.PreToolUse[0].matcher, "Bash");
  } finally {
    if (prevClaude !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevCodex !== undefined) process.env.CODEX_HOME = prevCodex;
    if (prevPi !== undefined) process.env.PI_CODING_AGENT_DIR = prevPi;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
