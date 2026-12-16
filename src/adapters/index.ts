import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { atomicWriteFile, VERSION } from "../common.js";

export type HarnessId = "claude" | "codex" | "agy" | "pi" | "omp";

export const ALL_HARNESSES: HarnessId[] = ["claude", "codex", "agy", "pi", "omp"];

export interface AdapterContext {
  homeDir: string;
  /** Command prefix used inside hooks (default: "trimtok"). */
  binCmd: string;
  dryRun?: boolean;
  tuneOmp?: boolean;
}

export interface HarnessDetection {
  id: HarnessId;
  name: string;
  detected: boolean;
  installed: boolean;
  paths: string[];
  summary: string;
}

export interface ActionResult {
  id: HarnessId;
  name: string;
  changed: string[];
  notes: string[];
}

const MARKER_START = "<!-- trimtok:start -->";
const MARKER_END = "<!-- trimtok:end -->";
const HOOK_TAG = "trimtok hook ";

function backupOnce(filePath: string, dryRun?: boolean): void {
  if (dryRun || !existsSync(filePath)) return;
  const bak = `${filePath}.trimtok.bak`;
  if (!existsSync(bak)) {
    atomicWriteFile(bak, readFileSync(filePath, "utf8"));
  }
}

export function upsertManagedBlock(existing: string, blockBody: string): string {
  const managed = `${MARKER_START}\n${blockBody.trim()}\n${MARKER_END}`;
  const startIdx = existing.indexOf(MARKER_START);
  const endIdx = existing.indexOf(MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).replace(/\s*$/, "");
    const after = existing.slice(endIdx + MARKER_END.length).replace(/^\s*/, "");
    return [before, managed, after].filter(Boolean).join("\n\n") + "\n";
  }
  const trimmed = existing.trimEnd();
  return trimmed ? `${trimmed}\n\n${managed}\n` : `${managed}\n`;
}

export function removeManagedBlock(existing: string): { text: string; removed: boolean } {
  const startIdx = existing.indexOf(MARKER_START);
  const endIdx = existing.indexOf(MARKER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return { text: existing, removed: false };
  }
  const before = existing.slice(0, startIdx).replace(/\s*$/, "");
  const after = existing.slice(endIdx + MARKER_END.length).replace(/^\s*/, "");
  const combined = [before, after].filter(Boolean).join("\n\n");
  return { text: combined ? `${combined}\n` : "", removed: true };
}

// --- Compact rule payloads ---

const CLAUDE_RULE = `## Token-Saving CLI Tools (\`hedit\` + \`ctx\`)
- **Locate without extra turns:** use \`hedit g <regex> <path>\` for known symbols, \`hedit o <file>\` for symbol spans (\`start#hh..end#hh\`) on files >150L, and \`hedit m <dir>\` when you have no search term and need broad repo orientation.
- **Large docs/logs (>400L) & noisy commands:** query big journals/logs/docs in one call with \`ctx ask <file> "<terms>"\` (SQLite FTS5 BM25) instead of reading full files; wrap verbose commands with \`ctx run -- <cmd>\` (prints head+tail & spills overflow for \`ctx q\`).
- **Multi-slice reads:** read disjoint ranges in one call with \`hedit r <file> 1-15,120-145\`.
- **Large edits (≥20L replaced/deleted) on existing files >4KB:** use \`hedit e <file> <<'EOF'\` with \`@start#hh..end#hh\` anchors (replace), \`@start#hh..end#hh!\` (delete), or \`@line#hh+\` (insert after) instead of rewriting full files or echoing large old blocks.`;

const CODEX_RULE = `## Token-Saving CLI Tools (\`hedit\` + \`ctx\`)
- **Locate & outline:** use \`hedit g <regex> <path>\` for known symbols, \`hedit o <file>\` for \`start#hh..end#hh\` symbol spans on files >150L, and \`hedit m <dir>\` for a compact repo symbol map.
- **Large docs/logs (>400L) & noisy commands:** query big logs/docs/JSONL in one call with \`ctx ask <file> "<terms>"\` (SQLite FTS5 BM25); wrap verbose commands with \`ctx run -- <cmd>\` (prints head+tail & spills overflow for \`ctx q\`).
- **Multi-slice reads & large refactors:** use \`hedit r <file> 1-15,120-145\` for disjoint ranges and \`hedit e <file> <<'EOF'\` (\`@start#hh..end#hh\`, \`!\` delete, \`+\` insert) for large block replacements/deletions without echoing old code.`;

const AGY_RULE = `# Compact Code Navigation, Search & Editing (\`hedit\` + \`ctx\` + \`edit_file\`)

- **Locate without extra turns:** if you know the symbol/text to find, go straight to \`hedit g <regex> <path>\` (or \`hedit o <file>\` for a known file >150L — prints \`start#hh..end#hh\` spans). Use \`hedit m <dir>\` only when you have no search term and need broad repo orientation.
- **Large docs/logs (>400L) & noisy commands:** query big journals/logs/docs in one call with \`ctx ask <file> "<terms>"\` (cached SQLite FTS5 BM25 search) instead of paging full \`read_file\` chunks; wrap noisy/verbose scripts with \`ctx run -- <cmd>\` (prints head+tail & spills overflow to FTS5 for \`ctx q\`).
- **Multi-slice reads:** read disjoint ranges in one call with \`hedit r <file> 1-15,120-145,370-390\` instead of multiple \`read_file\` calls. Unchanged \`read_file\` re-reads are deduplicated automatically.
- **Small targeted edits (<20 lines replaced):** use built-in \`edit_file\` (\`Edits\` array).
- **Large block replacements (≥20 lines), large deletions, or multi-block refactors on existing files >4KB:** use \`hedit e\` via \`run_command\` instead of \`write_file(Overwrite=true)\` or echoing giant \`edit_file\` \`Target\` blocks (use anchors straight from \`hedit o\`, \`hedit r\`, or \`hedit g\`):
  \`\`\`sh
  hedit e <file> <<'EOF'
  @120#ab..185#cd
  <replacement lines>
  @@
  @210#ef..250#gh!
  @300#ij+
  <lines inserted after 300>
  @@
  EOF
  \`\`\`
`;

const PI_RULE = `## Token-Saving CLI Tools (\`hedit\` + \`ctx\`)
- **Locate without extra turns:** use \`hedit g <regex> <path>\` for known symbols, \`hedit o <file>\` for symbol spans (\`start#hh..end#hh\`) on files >150L, and \`hedit m <dir>\` when you have no search term and need broad repo orientation.
- **Large docs/logs (>400L) & noisy commands:** query big journals/logs/docs in one call with \`ctx ask <file> "<terms>"\` (SQLite FTS5 BM25) instead of paging full \`read\` chunks; wrap verbose scripts with \`ctx run -- <cmd>\` (prints head+tail & spills overflow to FTS5 for \`ctx q\`).
- **Multi-slice reads:** read disjoint ranges in one call with \`hedit r <file> 1-15,120-145\`. Unchanged \`read\` re-reads are deduplicated automatically.
- **Large edits (≥20L replaced/deleted) on existing files >4KB:** use \`hedit e <file> <<'EOF'\` (\`@start#hh..end#hh\` replace, \`!\` delete, \`+\` insert after, \`^\` insert before) instead of full-file \`write\` overwrites or echoing large old blocks in \`edit\`.`;

const PI_GUARD_EXTENSION = `// trimtok v__VERSION__ — Token-saving extension for Pi (pi-coding-agent).
// 1. Blocks full-file \`write\` overwrites on existing files >4KB (redirects to \`edit\` or \`hedit e\`).
// 2. Blocks unbounded \`read\` on text files >800L or >36KB (redirects to offset/limit or \`ctx ask\`).
// 3. Deduplicates unchanged \`read\` results in-memory and resets automatically on \`session_compact\`.
// Zero external dependencies; never mutates mid-history messages (prompt-cache safe).

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";

const WRITE_MAX_BYTES = 4096;
const READ_MAX_BYTES = 36864;
const READ_MAX_LINES = 800;
const MIN_DEDUP_BYTES = 1500;
const MAX_STEP_AGE = 60;
const BINARY_EXTS = new Set([
\t".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
\t".pdf", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".mov",
\t".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".wasm", ".bin", ".exe", ".so", ".dylib",
]);

interface ReadRec {
\tstart: number;
\tend: number;
\tmtimeMs: number;
\tsize: number;
\tstep: number;
}

function resolveTarget(rawPath: string, cwd?: string): string {
\tconst cleaned = rawPath.replace(/^@/, "");
\treturn isAbsolute(cleaned) ? cleaned : resolve(cwd || process.cwd(), cleaned);
}

function isBinary(filePath: string): boolean {
\tif (BINARY_EXTS.has(extname(filePath).toLowerCase())) return true;
\tlet fd = -1;
\ttry {
\t\tfd = openSync(filePath, "r");
\t\tconst buf = Buffer.alloc(4096);
\t\tconst n = readSync(fd, buf, 0, buf.length, 0);
\t\tfor (let i = 0; i < n; i++) if (buf[i] === 0) return true;
\t\treturn false;
\t} catch {
\t\treturn false;
\t} finally {
\t\tif (fd !== -1) try { closeSync(fd); } catch {}
\t}
}

function countLines(filePath: string): number {
\tconst buf = readFileSync(filePath);
\tif (buf.length === 0) return 0;
\tlet n = 0;
\tfor (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
\treturn buf[buf.length - 1] === 10 ? n : n + 1;
}

export default function trimtokPiGuard(pi: {
\ton(event: string, handler: (...args: any[]) => any): void;
}) {
\tconst reads = new Map<string, ReadRec[]>();
\tlet step = 0;

\tconst reset = () => {
\t\treads.clear();
\t};

\tpi.on("session_start", reset);
\tpi.on("session_compact", reset);

\tpi.on("tool_call", async (event: { toolName?: string; input?: Record<string, unknown> }, ctx?: { cwd?: string }) => {
\t\ttry {
\t\t\tconst input = event.input;
\t\t\tif (!input || typeof input.path !== "string") return;
\t\t\tconst fullPath = resolveTarget(input.path, ctx?.cwd);

\t\t\tif (event.toolName === "write") {
\t\t\t\tif (typeof input.content !== "string") return;
\t\t\t\tif (Buffer.byteLength(input.content, "utf8") <= WRITE_MAX_BYTES) return;
\t\t\t\tif (fullPath.startsWith("/tmp/") || fullPath.startsWith("/var/tmp/")) return;
\t\t\t\tlet size = 0;
\t\t\t\ttry {
\t\t\t\t\tconst st = statSync(fullPath);
\t\t\t\t\tif (!st.isFile()) return;
\t\t\t\t\tsize = st.size;
\t\t\t\t} catch {
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tif (size > WRITE_MAX_BYTES) {
\t\t\t\t\treturn {
\t\t\t\t\t\tblock: true,
\t\t\t\t\t\treason:
\t\t\t\t\t\t\t\`[trimtok] Blocked full-file \\\`write\\\` overwrite on existing \${(size / 1024).toFixed(1)}KB file (\${basename(fullPath)}). \` +
\t\t\t\t\t\t\t\`Use \\\`edit\\\` (small changes) or \\\`hedit e\\\` via bash (large block replacements/deletions).\`,
\t\t\t\t\t};
\t\t\t\t}
\t\t\t\treturn;
\t\t\t}

\t\t\tif (event.toolName === "read") {
\t\t\t\tconst hasRange = input.offset != null || input.limit != null;
\t\t\t\tif (hasRange || isBinary(fullPath)) return;
\t\t\t\tlet size = 0;
\t\t\t\ttry {
\t\t\t\t\tconst st = statSync(fullPath);
\t\t\t\t\tif (!st.isFile()) return;
\t\t\t\t\tsize = st.size;
\t\t\t\t} catch {
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tconst lines = size > 8192 ? countLines(fullPath) : 0;
\t\t\t\tif (size > READ_MAX_BYTES || lines > READ_MAX_LINES) {
\t\t\t\t\treturn {
\t\t\t\t\t\tblock: true,
\t\t\t\t\t\treason:
\t\t\t\t\t\t\t\`[trimtok] \${basename(fullPath)} is \${lines} lines (\${(size / 1024).toFixed(1)}KB). \` +
\t\t\t\t\t\t\t\`Locate lines first (\\\`hedit g\\\` / \\\`hedit o\\\`) and pass offset/limit to \\\`read\\\`, \` +
\t\t\t\t\t\t\t\`or query in one call with \\\`ctx ask \${input.path} "<terms>"\\\`.\`,
\t\t\t\t\t};
\t\t\t\t}
\t\t\t}
\t\t} catch {
\t\t\treturn;
\t\t}
\t});

\tpi.on("tool_result", async (event: { toolName?: string; input?: Record<string, unknown>; isError?: boolean }, ctx?: { cwd?: string }) => {
\t\ttry {
\t\t\tstep++;
\t\t\tif (event.isError || !event.input || typeof event.input.path !== "string") return;
\t\t\tconst fullPath = resolveTarget(event.input.path, ctx?.cwd);

\t\t\tif (event.toolName === "edit" || event.toolName === "write") {
\t\t\t\treads.delete(fullPath);
\t\t\t\treturn;
\t\t\t}
\t\t\tif (event.toolName !== "read" || isBinary(fullPath)) return;

\t\t\tlet st;
\t\t\ttry {
\t\t\t\tst = statSync(fullPath);
\t\t\t\tif (!st.isFile() || st.size < MIN_DEDUP_BYTES) return;
\t\t\t} catch {
\t\t\t\treturn;
\t\t\t}

\t\t\tconst offset = Number(event.input.offset ?? 1) || 1;
\t\t\tconst limit = Number(event.input.limit ?? 2000) || 2000;
\t\t\tconst end = offset + limit - 1;
\t\t\tconst mtimeMs = Math.trunc(st.mtimeMs);

\t\t\tconst fresh = (reads.get(fullPath) ?? []).filter(
\t\t\t\t(r) => r.mtimeMs === mtimeMs && r.size === st.size && step - r.step <= MAX_STEP_AGE,
\t\t\t);
\t\t\tfor (const r of fresh) {
\t\t\t\tif (r.start <= offset && r.end >= end) {
\t\t\t\t\tconst rng = event.input.offset != null || event.input.limit != null ? \`lines \${offset}-\${end}\` : "full slice";
\t\t\t\t\treturn {
\t\t\t\t\t\tcontent: [
\t\t\t\t\t\t\t{
\t\t\t\t\t\t\t\ttype: "text",
\t\t\t\t\t\t\t\ttext: \`[DEDUP: unchanged since step \${r.step} — \${basename(fullPath)} (\${rng}, \${(st.size / 1024).toFixed(1)}KB, mtime unchanged). Already in context above.]\`,
\t\t\t\t\t\t\t},
\t\t\t\t\t\t],
\t\t\t\t\t};
\t\t\t\t}
\t\t\t}
\t\t\tfresh.push({ start: offset, end, mtimeMs, size: st.size, step });
\t\t\treads.set(fullPath, fresh.slice(-12));
\t\t} catch {
\t\t\treturn;
\t\t}
\t});
}
`;

const OMP_RULE = `---
alwaysApply: true
---
# Compact Context Tools (\`ctx\` + \`hedit m\`)

- **Large docs/logs (>400L) & noisy commands:** query big journals/logs/docs/JSONL in one bash call with \`ctx ask <file> "<terms>"\` (cached SQLite FTS5 BM25 search) instead of paging full \`read\` chunks; wrap verbose scripts with \`ctx run -- <cmd>\` (prints head+tail and spills overflow to FTS5 for \`ctx q\`).
- **Broad repo map (0 LLM tokens):** run \`hedit m <dir>\` when you have no search term and need repo-wide symbol orientation, instead of \`find\` subagent calls. Keep native \`read\` and hashline \`edit\` for normal code inspection and edits.
`;

const OMP_GUARD_EXTENSION = `// trimtok v${VERSION} — Token-saving write-overwrite guard for Oh My Pi (OMP).
// Blocks full-file \`write\` overwrites on existing files > 4KB so OMP uses its
// native hashline \`edit\` tool instead of re-emitting entire files.
// Strictly \`tool_call\`-only (never mutates history / prompt cache).

import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";

const MAX_OVERWRITE_BYTES = 4096;

function resolveTargetPath(rawPath: string, cwd?: string): string {
\tconst cleaned = rawPath.replace(/^@/, "");
\tif (isAbsolute(cleaned)) return cleaned;
\treturn resolve(cwd || process.cwd(), cleaned);
}

export default function trimtokGuard(pi: ExtensionAPI) {
\tpi.on("tool_call", async (event: ToolCallEvent, ctx: { cwd?: string }) => {
\t\ttry {
\t\t\tif (event.toolName !== "write") return;
\t\t\tconst input = event.input as { path?: unknown; content?: unknown } | undefined;
\t\t\tif (!input || typeof input.path !== "string" || typeof input.content !== "string") return;

\t\t\tconst incomingBytes = Buffer.byteLength(input.content, "utf8");
\t\t\tif (incomingBytes <= MAX_OVERWRITE_BYTES) return;

\t\t\tconst fullPath = resolveTargetPath(input.path, ctx?.cwd);
\t\t\tif (fullPath.startsWith("/tmp/") || fullPath.startsWith("/var/tmp/")) return;

\t\t\tlet existingSize = 0;
\t\t\ttry {
\t\t\t\tconst st = statSync(fullPath);
\t\t\t\tif (!st.isFile()) return;
\t\t\t\texistingSize = st.size;
\t\t\t} catch {
\t\t\t\treturn;
\t\t\t}

\t\t\tif (existingSize > MAX_OVERWRITE_BYTES) {
\t\t\t\treturn {
\t\t\t\t\tblock: true,
\t\t\t\t\treason:
\t\t\t\t\t\t\`[trimtok] Blocked full-file \\\`write\\\` overwrite on existing \${(existingSize / 1024).toFixed(1)}KB file (\${input.path}). \` +
\t\t\t\t\t\t\`Use native hashline \\\`edit\\\` instead to save output tokens.\`,
\t\t\t\t};
\t\t\t}
\t\t} catch {
\t\t\treturn;
\t\t}
\t});
}
`;

// --- Helper: find Antigravity config roots (deduplicated by realpath) ---
function findAgyPluginRoots(homeDir: string): string[] {
  const candidates: string[] = [];
  const baseGemini = join(homeDir, ".gemini", "config");
  if (existsSync(join(homeDir, ".gemini"))) {
    candidates.push(join(baseGemini, "plugins"));
  }
  const t3Agy = join(homeDir, ".t3", "userdata", "providers", "antigravity");
  if (existsSync(t3Agy)) {
    try {
      for (const ent of readdirSync(t3Agy, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          const cfgDir = join(t3Agy, ent.name, "config");
          if (existsSync(cfgDir)) {
            candidates.push(join(cfgDir, "plugins"));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Deduplicate symlinked plugins dirs by realpath
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const c of candidates) {
    let key = c;
    try {
      if (existsSync(c)) key = realpathSync(c);
    } catch {
      key = c;
    }
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(c);
    }
  }
  return unique;
}

// --- JSON Hook array helpers (Claude & Codex) ---
type HookBlock = { matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> };

function isTrimtokHookBlock(blk: HookBlock): boolean {
  return Boolean(blk.hooks?.some((h) => typeof h.command === "string" && h.command.includes(HOOK_TAG)));
}

function readJsonObj(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// --- Detection ---

export function detectAll(ctx: AdapterContext): HarnessDetection[] {
  return ALL_HARNESSES.map((id) => detectHarness(id, ctx));
}

export function detectHarness(id: HarnessId, ctx: AdapterContext): HarnessDetection {
  if (id === "claude") {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(ctx.homeDir, ".claude");
    const detected = existsSync(dir);
    const settingsPath = join(dir, "settings.json");
    const claudeMd = join(dir, "CLAUDE.md");
    const settings = readJsonObj(settingsPath);
    const hooks = (settings.hooks as Record<string, HookBlock[]> | undefined) ?? {};
    const hasHook = (hooks.PreToolUse ?? []).some(isTrimtokHookBlock);
    const hasRule = existsSync(claudeMd) && readFileSync(claudeMd, "utf8").includes(MARKER_START);
    return {
      id,
      name: "Claude Code",
      detected,
      installed: hasHook || hasRule,
      paths: [settingsPath, claudeMd],
      summary: "PreToolUse Write/Read guard + CLAUDE.md instructions",
    };
  }

  if (id === "codex") {
    const dir = process.env.CODEX_HOME || join(ctx.homeDir, ".codex");
    const detected = existsSync(dir);
    const agentsMd = join(dir, "AGENTS.md");
    const hooksPath = join(dir, "hooks.json");
    const hasRule = existsSync(agentsMd) && readFileSync(agentsMd, "utf8").includes(MARKER_START);
    const hooksObj = readJsonObj(hooksPath);
    const hooks = (hooksObj.hooks as Record<string, HookBlock[]> | undefined) ?? {};
    const hasHook = (hooks.PreToolUse ?? []).some(isTrimtokHookBlock);
    return {
      id,
      name: "Codex CLI",
      detected,
      installed: hasRule || hasHook,
      paths: [agentsMd, hooksPath],
      summary: "AGENTS.md instructions + PreToolUse guard (when hooks enabled)",
    };
  }

  if (id === "agy") {
    const roots = findAgyPluginRoots(ctx.homeDir);
    const detected = roots.length > 0;
    const installed = roots.some((r) => existsSync(join(r, "trimtok", "hooks.json")));
    return {
      id,
      name: "Antigravity (AGY)",
      detected,
      installed,
      paths: roots.map((r) => join(r, "trimtok")),
      summary: "Native plugin: PreToolUse guard + PostToolUse read-dedup + rule",
    };
  }

  if (id === "pi") {
    const dir = process.env.PI_CODING_AGENT_DIR || join(ctx.homeDir, ".pi", "agent");
    const detected = existsSync(dir);
    const extPath = join(dir, "extensions", "trimtok-guard.ts");
    const agentsMd = join(dir, "AGENTS.md");
    const hasRule = existsSync(agentsMd) && readFileSync(agentsMd, "utf8").includes(MARKER_START);
    return {
      id,
      name: "Pi (pi-coding-agent)",
      detected,
      installed: existsSync(extPath) || hasRule,
      paths: [extPath, agentsMd],
      summary: "write/read guard + read-dedup extension + AGENTS.md rules",
    };
  }

  // omp
  const dir = join(ctx.homeDir, ".omp", "agent");
  const detected = existsSync(dir);
  const extPath = join(dir, "extensions", "trimtok-guard.ts");
  const rulePath = join(dir, "rules", "trimtok.md");
  return {
    id,
    name: "Oh My Pi (OMP)",
    detected,
    installed: existsSync(extPath) || existsSync(rulePath),
    paths: [extPath, rulePath],
    summary: "write-guard extension + ctx/repo-map rule + optional config tune",
  };
}

// --- Install ---

export function installHarness(id: HarnessId, ctx: AdapterContext): ActionResult {
  const changed: string[] = [];
  const notes: string[] = [];

  if (id === "claude") {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(ctx.homeDir, ".claude");
    const settingsPath = join(dir, "settings.json");
    const claudeMd = join(dir, "CLAUDE.md");

    const settings = readJsonObj(settingsPath);
    const hooks = ((settings.hooks as Record<string, HookBlock[]>) ?? {});
    const pre = (hooks.PreToolUse ?? []).filter((b) => !isTrimtokHookBlock(b));
    const cmd = `${ctx.binCmd} hook claude-guard`;
    pre.push(
      { matcher: "Write", hooks: [{ type: "command", command: cmd }] },
      { matcher: "Read", hooks: [{ type: "command", command: cmd }] },
    );
    hooks.PreToolUse = pre;
    settings.hooks = hooks;

    if (!ctx.dryRun) {
      mkdirSync(dir, { recursive: true });
      backupOnce(settingsPath, ctx.dryRun);
      atomicWriteFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
    changed.push(settingsPath);

    const existingMd = existsSync(claudeMd) ? readFileSync(claudeMd, "utf8") : "";
    const nextMd = upsertManagedBlock(existingMd, CLAUDE_RULE);
    if (!ctx.dryRun) {
      backupOnce(claudeMd, ctx.dryRun);
      atomicWriteFile(claudeMd, nextMd);
    }
    changed.push(claudeMd);
    return { id, name: "Claude Code", changed, notes };
  }

  if (id === "codex") {
    const dir = process.env.CODEX_HOME || join(ctx.homeDir, ".codex");
    const agentsMd = join(dir, "AGENTS.md");
    const hooksPath = join(dir, "hooks.json");

    const existingMd = existsSync(agentsMd) ? readFileSync(agentsMd, "utf8") : "";
    const nextMd = upsertManagedBlock(existingMd, CODEX_RULE);
    if (!ctx.dryRun) {
      mkdirSync(dir, { recursive: true });
      backupOnce(agentsMd, ctx.dryRun);
      atomicWriteFile(agentsMd, nextMd);
    }
    changed.push(agentsMd);

    // Wire PreToolUse hook into ~/.codex/hooks.json if Codex hooks file exists or config enables hooks
    const configToml = join(dir, "config.toml");
    const hooksEnabled =
      existsSync(hooksPath) ||
      (existsSync(configToml) && /hooks\s*=\s*true/.test(readFileSync(configToml, "utf8")));
    if (hooksEnabled) {
      const hooksObj = readJsonObj(hooksPath);
      const hooks = ((hooksObj.hooks as Record<string, HookBlock[]>) ?? {});
      const pre = (hooks.PreToolUse ?? []).filter((b) => !isTrimtokHookBlock(b));
      pre.push({
        hooks: [{ type: "command", command: `${ctx.binCmd} hook codex-guard`, timeout: 5 }],
      });
      hooks.PreToolUse = pre;
      hooksObj.hooks = hooks;
      if (!ctx.dryRun) {
        backupOnce(hooksPath, ctx.dryRun);
        atomicWriteFile(hooksPath, `${JSON.stringify(hooksObj, null, 2)}\n`);
      }
      changed.push(hooksPath);
    } else {
      notes.push("Codex hooks not enabled in config.toml; installed AGENTS.md rules only.");
    }
    return { id, name: "Codex CLI", changed, notes };
  }

  if (id === "agy") {
    let roots = findAgyPluginRoots(ctx.homeDir);
    if (roots.length === 0) {
      roots = [join(ctx.homeDir, ".gemini", "config", "plugins")];
    }
    const hooksJson = {
      "trimtok-guard": {
        enabled: true,
        PreToolUse: [
          {
            matcher: "write_file|read_file",
            hooks: [
              {
                type: "command",
                command: `${ctx.binCmd} hook agy-guard`,
                timeout: 5,
              },
            ],
          },
        ],
      },
      "trimtok-dedup": {
        enabled: true,
        PostToolUse: [
          {
            matcher: "read_file|edit_file|write_file",
            hooks: [
              {
                type: "command",
                command: `${ctx.binCmd} hook agy-dedup`,
                timeout: 5,
              },
            ],
          },
        ],
      },
    };
    const pluginManifest = {
      name: "trimtok",
      version: VERSION,
      description: "Token-saving CLI tooling (hedit + ctx), overwrite guard, and compaction-aware read deduplicator.",
    };

    for (const root of roots) {
      const pluginDir = join(root, "trimtok");
      const rulePath = join(pluginDir, "rules", "AGENTS.md");
      const hooksFile = join(pluginDir, "hooks.json");
      const manifestFile = join(pluginDir, "plugin.json");
      if (!ctx.dryRun) {
        atomicWriteFile(manifestFile, `${JSON.stringify(pluginManifest, null, 2)}\n`);
        atomicWriteFile(hooksFile, `${JSON.stringify(hooksJson, null, 2)}\n`);
        atomicWriteFile(rulePath, AGY_RULE);
      }
      changed.push(pluginDir);
    }
    return { id, name: "Antigravity (AGY)", changed, notes };
  }

  if (id === "pi") {
    const dir = process.env.PI_CODING_AGENT_DIR || join(ctx.homeDir, ".pi", "agent");
    const extPath = join(dir, "extensions", "trimtok-guard.ts");
    const agentsMd = join(dir, "AGENTS.md");
    const extBody = PI_GUARD_EXTENSION.replace("__VERSION__", VERSION);
    const existingMd = existsSync(agentsMd) ? readFileSync(agentsMd, "utf8") : "";
    const nextMd = upsertManagedBlock(existingMd, PI_RULE);

    if (!ctx.dryRun) {
      mkdirSync(dir, { recursive: true });
      atomicWriteFile(extPath, extBody);
      backupOnce(agentsMd, ctx.dryRun);
      atomicWriteFile(agentsMd, nextMd);
    }
    changed.push(extPath, agentsMd);
    return { id, name: "Pi (pi-coding-agent)", changed, notes };
  }

  // omp
  const dir = join(ctx.homeDir, ".omp", "agent");
  const extPath = join(dir, "extensions", "trimtok-guard.ts");
  const rulePath = join(dir, "rules", "trimtok.md");
  if (!ctx.dryRun) {
    atomicWriteFile(extPath, OMP_GUARD_EXTENSION);
    atomicWriteFile(rulePath, OMP_RULE);
  }
  changed.push(extPath, rulePath);

  if (ctx.tuneOmp) {
    const tuneNotes = applyOmpTuning(ctx.dryRun);
    notes.push(...tuneNotes);
  }
  return { id, name: "Oh My Pi (OMP)", changed, notes };
}

export const OMP_RECOMMENDED_SETTINGS: Array<[string, string, string]> = [
  ["read.summarize.prose", "true", "Structurally summarize large Markdown/text files"],
  ["tools.artifactSpillThreshold", "10", "Spill tool output >10KB instead of 50KB"],
  ["tools.artifactHeadBytes", "2.5", "Keep 2.5KB inline head on spill (was 20KB)"],
  ["tools.artifactTailBytes", "5", "Keep 5KB inline tail on spill (was 20KB)"],
  ["tools.artifactTailLines", "150", "Cap inline spill tail at 150 lines (was 500)"],
  ["compaction.idleEnabled", "true", "Compact warm before prompt-cache TTL expires"],
  ["compaction.idleThresholdTokens", "100000", "Trigger idle compaction above 100K tokens"],
  ["compaction.idleTimeoutSeconds", "1800", "Compact after 30m idle (before 1h cache cliff)"],
];

export function applyOmpTuning(dryRun?: boolean): string[] {
  const notes: string[] = [];
  const probe = spawnSync("omp", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    notes.push("Skipped OMP config tuning: `omp` CLI not found in PATH.");
    return notes;
  }
  for (const [key, val] of OMP_RECOMMENDED_SETTINGS) {
    if (dryRun) {
      notes.push(`[dry-run] omp config set ${key} ${val}`);
      continue;
    }
    const r = spawnSync("omp", ["config", "set", key, val], { encoding: "utf8" });
    if (r.status === 0) {
      notes.push(`omp config set ${key} = ${val}`);
    } else {
      notes.push(`warn: failed omp config set ${key}: ${(r.stderr || r.stdout).trim()}`);
    }
  }
  return notes;
}

// --- Uninstall ---

export function uninstallHarness(id: HarnessId, ctx: AdapterContext): ActionResult {
  const changed: string[] = [];
  const notes: string[] = [];

  if (id === "claude") {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(ctx.homeDir, ".claude");
    const settingsPath = join(dir, "settings.json");
    const claudeMd = join(dir, "CLAUDE.md");

    if (existsSync(settingsPath)) {
      const settings = readJsonObj(settingsPath);
      const hooks = settings.hooks as Record<string, HookBlock[]> | undefined;
      if (hooks?.PreToolUse) {
        const filtered = hooks.PreToolUse.filter((b) => !isTrimtokHookBlock(b));
        if (filtered.length !== hooks.PreToolUse.length) {
          hooks.PreToolUse = filtered;
          if (!ctx.dryRun) atomicWriteFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
          changed.push(settingsPath);
        }
      }
    }
    if (existsSync(claudeMd)) {
      const { text, removed } = removeManagedBlock(readFileSync(claudeMd, "utf8"));
      if (removed) {
        if (!ctx.dryRun) atomicWriteFile(claudeMd, text);
        changed.push(claudeMd);
      }
    }
    return { id, name: "Claude Code", changed, notes };
  }

  if (id === "codex") {
    const dir = process.env.CODEX_HOME || join(ctx.homeDir, ".codex");
    const agentsMd = join(dir, "AGENTS.md");
    const hooksPath = join(dir, "hooks.json");

    if (existsSync(agentsMd)) {
      const { text, removed } = removeManagedBlock(readFileSync(agentsMd, "utf8"));
      if (removed) {
        if (!ctx.dryRun) atomicWriteFile(agentsMd, text);
        changed.push(agentsMd);
      }
    }
    if (existsSync(hooksPath)) {
      const hooksObj = readJsonObj(hooksPath);
      const hooks = hooksObj.hooks as Record<string, HookBlock[]> | undefined;
      if (hooks?.PreToolUse) {
        const filtered = hooks.PreToolUse.filter((b) => !isTrimtokHookBlock(b));
        if (filtered.length !== hooks.PreToolUse.length) {
          hooks.PreToolUse = filtered;
          if (!ctx.dryRun) atomicWriteFile(hooksPath, `${JSON.stringify(hooksObj, null, 2)}\n`);
          changed.push(hooksPath);
        }
      }
    }
    return { id, name: "Codex CLI", changed, notes };
  }

  if (id === "agy") {
    const roots = findAgyPluginRoots(ctx.homeDir);
    for (const root of roots) {
      const pluginDir = join(root, "trimtok");
      if (existsSync(pluginDir)) {
        if (!ctx.dryRun) rmSync(pluginDir, { recursive: true, force: true });
        changed.push(pluginDir);
      }
    }
    return { id, name: "Antigravity (AGY)", changed, notes };
  }

  if (id === "pi") {
    const dir = process.env.PI_CODING_AGENT_DIR || join(ctx.homeDir, ".pi", "agent");
    const extPath = join(dir, "extensions", "trimtok-guard.ts");
    const agentsMd = join(dir, "AGENTS.md");
    if (existsSync(extPath)) {
      if (!ctx.dryRun) unlinkSync(extPath);
      changed.push(extPath);
    }
    if (existsSync(agentsMd)) {
      const { text, removed } = removeManagedBlock(readFileSync(agentsMd, "utf8"));
      if (removed) {
        if (!ctx.dryRun) atomicWriteFile(agentsMd, text);
        changed.push(agentsMd);
      }
    }
    return { id, name: "Pi (pi-coding-agent)", changed, notes };
  }

  // omp
  const dir = join(ctx.homeDir, ".omp", "agent");
  for (const p of [join(dir, "extensions", "trimtok-guard.ts"), join(dir, "rules", "trimtok.md")]) {
    if (existsSync(p)) {
      if (!ctx.dryRun) unlinkSync(p);
      changed.push(p);
    }
  }
  return { id, name: "Oh My Pi (OMP)", changed, notes };
}

export function defaultHomeDir(): string {
  return homedir();
}

export function isDirWritable(p: string): boolean {
  try {
    mkdirSync(dirname(p), { recursive: true });
    return true;
  } catch {
    return false;
  }
}
