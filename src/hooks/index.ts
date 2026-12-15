import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  atomicWriteFile,
  countLinesFast,
  getCacheDir,
  isBinaryFile,
  readStdinUtf8,
  resolvePath,
} from "../common.js";

const WRITE_OVERWRITE_MAX_BYTES = 4096;
const READ_UNBOUNDED_MAX_BYTES = 36864;
const READ_UNBOUNDED_MAX_LINES = 800;
const MIN_DEDUP_BYTES = 1500;
const MAX_STEP_AGE = 60;

function isTempPath(resolved: string): boolean {
  return resolved.startsWith("/tmp/") || resolved.startsWith("/var/tmp/");
}

export interface GuardResult {
  blocked: boolean;
  reason?: string;
}

export function evaluateWriteGuard(
  filePath: string,
  opts?: { append?: boolean; cwd?: string; editToolHint?: string; incomingBytes?: number },
): GuardResult {
  if (!filePath || opts?.append) return { blocked: false };
  if (opts?.incomingBytes !== undefined && opts.incomingBytes <= WRITE_OVERWRITE_MAX_BYTES) {
    return { blocked: false };
  }
  const p = resolvePath(filePath, opts?.cwd);
  if (isTempPath(p)) return { blocked: false };

  let size = 0;
  try {
    const st = statSync(p);
    if (!st.isFile()) return { blocked: false };
    size = st.size;
  } catch {
    return { blocked: false };
  }

  if (size <= WRITE_OVERWRITE_MAX_BYTES) return { blocked: false };

  let lineCount = 0;
  try {
    lineCount = countLinesFast(p);
  } catch {
    lineCount = 0;
  }

  const hint = opts?.editToolHint ?? "targeted Edit (small changes) or `hedit e` (large block replacements/deletions)";
  return {
    blocked: true,
    reason:
      `[trimtok] Blocked full-file overwrite on existing ${(size / 1024).toFixed(1)}KB file` +
      (lineCount > 0 ? ` (${lineCount} lines)` : "") +
      `: ${basename(p)}. Use ${hint} instead of rewriting unchanged lines.`,
  };
}

export function evaluateReadGuard(
  filePath: string,
  opts?: { hasRange?: boolean; cwd?: string; rangeHint?: string },
): GuardResult {
  if (!filePath || opts?.hasRange) return { blocked: false };
  const p = resolvePath(filePath, opts?.cwd);
  let size = 0;
  try {
    const st = statSync(p);
    if (!st.isFile()) return { blocked: false };
    size = st.size;
  } catch {
    return { blocked: false };
  }
  if (isBinaryFile(p)) return { blocked: false };

  let lineCount = 0;
  if (size > 8192) {
    try {
      lineCount = countLinesFast(p);
    } catch {
      lineCount = 0;
    }
  }

  if (size > READ_UNBOUNDED_MAX_BYTES || lineCount > READ_UNBOUNDED_MAX_LINES) {
    const rangeHint = opts?.rangeHint ?? "pass a line range";
    return {
      blocked: true,
      reason:
        `[trimtok] ${basename(p)} is ${lineCount} lines (${(size / 1024).toFixed(1)}KB). ` +
        `Locate target lines first (\`hedit g\` / \`hedit o\`) and ${rangeHint}, ` +
        `or query it in one call with \`ctx ask ${filePath} "<terms>"\`.`,
    };
  }
  return { blocked: false };
}

// --- Antigravity PreToolUse hook ---
export async function runAgyGuard(rawInput?: string): Promise<string> {
  const emit = (decision: "allow" | "deny", reason?: string) =>
    JSON.stringify(reason ? { decision, reason } : { decision });

  try {
    const txt = rawInput ?? (await readStdinUtf8());
    const data = JSON.parse(txt) as { toolCall?: { name?: string; args?: Record<string, unknown> } };
    const name = data.toolCall?.name ?? "";
    const args = data.toolCall?.args ?? {};

    if (name === "write_file") {
      const res = evaluateWriteGuard(String(args.Path ?? ""), {
        append: Boolean(args.Append),
        editToolHint: "edit_file (small edits) or `hedit e` via run_command (large block replacements/deletions)",
      });
      return res.blocked ? emit("deny", res.reason) : emit("allow");
    }

    if (name === "read_file") {
      const hasRange = args.StartLine != null || args.EndLine != null;
      const res = evaluateReadGuard(String(args.Path ?? ""), {
        hasRange,
        rangeHint: "pass StartLine/EndLine to read_file",
      });
      return res.blocked ? emit("deny", res.reason) : emit("allow");
    }
  } catch {
    // Fail open
  }
  return emit("allow");
}

// --- Antigravity PostToolUse compaction-aware read deduplicator ---
interface DedupEntry {
  start: number;
  end: number;
  mtimeMs: number;
  size: number;
  step: number;
}

interface DedupState {
  lastCheckpointStep: number;
  reads: Record<string, DedupEntry[]>;
}

function safeConvId(cid: string): string {
  return (cid || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
}

function latestCheckpointStep(transcriptPath: string): number {
  if (!transcriptPath || !existsSync(transcriptPath)) return -1;
  try {
    const raw = readFileSync(transcriptPath, "utf8");
    if (!raw.includes('"CHECKPOINT"')) return -1;
    let last = -1;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('"CHECKPOINT"')) continue;
      try {
        const ev = JSON.parse(line) as { type?: string; step_index?: number };
        if (ev.type === "CHECKPOINT" && typeof ev.step_index === "number") {
          if (ev.step_index > last) last = ev.step_index;
        }
      } catch {
        // ignore malformed line
      }
    }
    return last;
  } catch {
    return -1;
  }
}

export async function runAgyDedup(rawInput?: string): Promise<string> {
  try {
    const txt = rawInput ?? (await readStdinUtf8());
    const data = JSON.parse(txt) as {
      error?: unknown;
      conversationId?: string;
      stepIdx?: number;
      transcriptPath?: string;
      toolCall?: { name?: string; args?: Record<string, unknown> };
    };
    if (data.error) return "{}";

    const dedupDir = join(getCacheDir(), "dedup");
    mkdirSync(dedupDir, { recursive: true, mode: 0o700 });
    const stateFile = join(dedupDir, `${safeConvId(data.conversationId ?? "")}.json`);

    const loadState = (): DedupState => {
      try {
        return JSON.parse(readFileSync(stateFile, "utf8")) as DedupState;
      } catch {
        return { lastCheckpointStep: -1, reads: {} };
      }
    };

    const name = data.toolCall?.name ?? "";
    const args = data.toolCall?.args ?? {};

    if (name === "edit_file" || name === "write_file") {
      const pathS = String(args.Path ?? "");
      if (pathS && existsSync(stateFile)) {
        const resolved = resolvePath(pathS);
        const state = loadState();
        if (state.reads[resolved]) {
          delete state.reads[resolved];
          atomicWriteFile(stateFile, JSON.stringify(state), 0o600);
        }
      }
      return "{}";
    }

    if (name !== "read_file") return "{}";
    if (args.ByteOffset) return "{}";

    const pathS = String(args.Path ?? "");
    if (!pathS) return "{}";
    const resolved = resolvePath(pathS);
    if (isBinaryFile(resolved)) return "{}";

    let st;
    try {
      st = statSync(resolved);
      if (!st.isFile() || st.size < MIN_DEDUP_BYTES) return "{}";
    } catch {
      return "{}";
    }

    const startL = Number(args.StartLine ?? 1) || 1;
    const endL = Number(args.EndLine ?? startL + 799) || startL + 799;
    const stepIdx = Number(data.stepIdx ?? 0) || 0;
    const mtimeMs = Math.trunc(st.mtimeMs);

    let state = loadState();
    const ckptStep = latestCheckpointStep(data.transcriptPath ?? "");
    if (ckptStep > state.lastCheckpointStep) {
      state = { lastCheckpointStep: ckptStep, reads: {} };
    }

    const entries = state.reads[resolved] ?? [];
    const fresh = entries.filter(
      (e) =>
        e.mtimeMs === mtimeMs &&
        e.size === st.size &&
        e.step > ckptStep &&
        stepIdx - e.step <= MAX_STEP_AGE &&
        e.step < stepIdx,
    );

    for (const e of fresh) {
      if (e.start <= startL && e.end >= endL) {
        const rngS = args.StartLine != null || args.EndLine != null ? `lines ${startL}-${endL}` : "full slice";
        return JSON.stringify({
          overwriteResult: `[DEDUP: unchanged since step ${e.step} — ${basename(resolved)} (${rngS}, ${(st.size / 1024).toFixed(1)}KB, mtime unchanged). Already in context above.]`,
        });
      }
    }

    fresh.push({ start: startL, end: endL, mtimeMs, size: st.size, step: stepIdx });
    state.reads[resolved] = fresh.slice(-12);
    atomicWriteFile(stateFile, JSON.stringify(state), 0o600);
    return "{}";
  } catch {
    return "{}";
  }
}

// --- Claude Code PreToolUse hook ---
export async function runClaudeGuard(rawInput?: string): Promise<string> {
  const deny = (reason: string) =>
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });

  try {
    const txt = rawInput ?? (await readStdinUtf8());
    const data = JSON.parse(txt) as {
      tool_name?: string;
      tool_input?: Record<string, unknown>;
      cwd?: string;
    };
    const name = data.tool_name ?? "";
    const input = data.tool_input ?? {};

    if (name === "Write") {
      const content = typeof input.content === "string" ? input.content : undefined;
      const res = evaluateWriteGuard(String(input.file_path ?? input.path ?? ""), {
        cwd: data.cwd,
        incomingBytes: content !== undefined ? Buffer.byteLength(content, "utf8") : undefined,
        editToolHint: "Edit (small edits) or `hedit e` via Bash (large block replacements/deletions)",
      });
      if (res.blocked && res.reason) return deny(res.reason);
    } else if (name === "Read") {
      const hasRange = input.offset != null || input.limit != null;
      const res = evaluateReadGuard(String(input.file_path ?? input.path ?? ""), {
        hasRange,
        cwd: data.cwd,
        rangeHint: "pass offset/limit to Read",
      });
      if (res.blocked && res.reason) return deny(res.reason);
    }
  } catch {
    // Fail open
  }
  return "{}";
}

// --- Codex CLI PreToolUse hook ---
export async function runCodexGuard(rawInput?: string): Promise<string> {
  const deny = (reason: string) =>
    JSON.stringify({
      decision: "block",
      reason,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });

  try {
    const txt = rawInput ?? (await readStdinUtf8());
    const data = JSON.parse(txt) as {
      tool_name?: string;
      tool_input?: Record<string, unknown>;
      cwd?: string;
    };
    const name = (data.tool_name ?? "").toLowerCase();
    const input = data.tool_input ?? {};

    if (name === "write" || name === "write_file") {
      const content = typeof input.content === "string" ? input.content : undefined;
      const res = evaluateWriteGuard(String(input.file_path ?? input.path ?? ""), {
        cwd: data.cwd,
        incomingBytes: content !== undefined ? Buffer.byteLength(content, "utf8") : undefined,
        editToolHint: "apply_patch (small edits) or `hedit e` (large block replacements/deletions)",
      });
      if (res.blocked && res.reason) return deny(res.reason);
    } else if (name === "read" || name === "read_file") {
      const hasRange = input.offset != null || input.limit != null || input.start_line != null || input.end_line != null;
      const res = evaluateReadGuard(String(input.file_path ?? input.path ?? ""), {
        hasRange,
        cwd: data.cwd,
        rangeHint: "pass line bounds",
      });
      if (res.blocked && res.reason) return deny(res.reason);
    }
  } catch {
    // Fail open
  }
  return "{}";
}

export async function runHook(target: string): Promise<number> {
  let out: string;
  if (target === "agy-guard") {
    out = await runAgyGuard();
  } else if (target === "agy-dedup") {
    out = await runAgyDedup();
  } else if (target === "claude-guard") {
    out = await runClaudeGuard();
  } else if (target === "codex-guard") {
    out = await runCodexGuard();
  } else {
    process.stderr.write(`Unknown hook target: ${target}. Use agy-guard|agy-dedup|claude-guard|codex-guard.\n`);
    return 2;
  }
  process.stdout.write(`${out}\n`);
  return 0;
}
