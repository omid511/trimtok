import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import {
  atomicWriteFile,
  isBinaryFile,
  readStdinUtf8,
  resolvePath,
  splitLinesPreserve,
  VERSION,
} from "../common.js";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const MAX_READ_LINES = 250;
const MAX_READ_BYTES = 20480;
const MAX_GREP_MATCHES = 40;
const MAX_FILE_BYTES_MAP = 512 * 1024;
const MAX_FILE_BYTES_GREP = 2 * 1024 * 1024;

const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build",
  "target", ".next", ".nuxt", ".cache", ".pytest_cache", ".mypy_cache", "coverage",
]);

const CODE_EXTS = new Set([
  ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".go", ".rs", ".java", ".kt", ".c", ".cc", ".cpp", ".h", ".hpp", ".md",
]);

export interface SymbolEntry {
  start: number;
  end: number;
  kind: "class" | "method" | "fn" | "const" | "heading" | "sym" | "marker";
  label: string;
}

export interface PatchOp {
  kind: "replace" | "delete" | "insert_after" | "insert_before";
  startLine: number;
  startHash: string;
  endLine: number;
  endHash: string;
  body: string[];
}

export function lineHash(text: string): string {
  const cleaned = text.replace(/\r?\n$/, "");
  const digest = createHash("sha256").update(cleaned, "utf8").digest();
  const v = ((digest[0] ?? 0) << 8) | (digest[1] ?? 0);
  const c1 = ALPHABET[Math.floor(v / 36) % 36] ?? "0";
  const c2 = ALPHABET[v % 36] ?? "0";
  return c1 + c2;
}

export function anchorFor(lines: string[], lno: number): string {
  return `${lno}#${lineHash(lines[lno - 1] ?? "")}`;
}

function leadingIndent(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") n++;
    else if (line[i] === "\t") n += 4;
    else break;
  }
  return n;
}

function findPythonBlockEnd(lines: string[], startIdx: number, baseIndent: number): number {
  let lastNonEmpty = startIdx;
  for (let j = startIdx + 1; j < lines.length; j++) {
    const ln = lines[j] ?? "";
    const trimmed = ln.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const ind = leadingIndent(ln);
    if (ind <= baseIndent) {
      return lastNonEmpty + 1;
    }
    lastNonEmpty = j;
  }
  return lastNonEmpty + 1;
}

function extractPythonSymbols(lines: string[]): SymbolEntry[] {
  const out: SymbolEntry[] = [];
  const classRe = /^(\s*)class\s+([A-Za-z0-9_]+)(?:\(([^)]*)\))?\s*:/;
  const defRe = /^(\s*)(async\s+)?def\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)?/;
  const constRe = /^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=\s*(.+)$/;

  let currentClassIndent = -1;
  let currentClassEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i] ?? "";
    const lno = i + 1;
    if (lno > currentClassEnd) {
      currentClassIndent = -1;
      currentClassEnd = -1;
    }

    const cm = classRe.exec(ln);
    if (cm) {
      const ind = leadingIndent(ln);
      const end = findPythonBlockEnd(lines, i, ind);
      const name = cm[2] ?? "";
      const bases = (cm[3] ?? "").trim();
      out.push({
        start: lno,
        end,
        kind: "class",
        label: bases ? `class ${name}(${bases.slice(0, 40)})` : `class ${name}`,
      });
      if (ind === 0) {
        currentClassIndent = ind;
        currentClassEnd = end;
      }
      continue;
    }

    const dm = defRe.exec(ln);
    if (dm) {
      const ind = leadingIndent(ln);
      const end = findPythonBlockEnd(lines, i, ind);
      const isAsync = Boolean(dm[2]);
      const name = dm[3] ?? "";
      const rawArgs = (dm[4] ?? "")
        .split(",")
        .map((a) => a.trim().split(/[:=]/)[0]?.trim() ?? "")
        .filter(Boolean);
      const argsStr = rawArgs.length > 5 ? [...rawArgs.slice(0, 5), "..."].join(", ") : rawArgs.join(", ");
      const pfx = isAsync ? "async def" : "def";
      const isMethod = currentClassIndent >= 0 && lno <= currentClassEnd && ind > currentClassIndent;
      if (ind === 0 || isMethod) {
        out.push({
          start: lno,
          end,
          kind: isMethod ? "method" : "fn",
          label: isMethod ? `  ${pfx} ${name}(${argsStr})` : `${pfx} ${name}(${argsStr})`,
        });
      }
      continue;
    }

    if (leadingIndent(ln) === 0) {
      const km = constRe.exec(ln);
      if (km) {
        out.push({
          start: lno,
          end: lno,
          kind: "const",
          label: `${km[1]} = ${(km[2] ?? "").trim().slice(0, 40)}`,
        });
      }
    }
  }
  return out;
}

const JS_TS_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:(?:class|interface|type|enum)\s+[A-Za-z0-9_$]+|(?:async\s+)?function\s+[A-Za-z0-9_$]+\s*\([^)]*\)|(?:const|let)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>)/;
const GO_RE = /^(?:func\s+(?:\([^)]+\)\s*)?[A-Za-z0-9_]+\s*\([^)]*\)|type\s+[A-Za-z0-9_]+\s+(?:struct|interface))/;
const RS_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+[A-Za-z0-9_<>:]+/;
const C_JAVA_RE = /^\s*(?:(?:public|private|protected|static|final|abstract|virtual|inline|extern)\s+)*(?:class|struct|enum|interface)\s+[A-Za-z0-9_]+/;
const MD_RE = /^(#{1,4})\s+(.+)/;

function findBraceEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let seen = false;
  for (let j = startIdx; j < lines.length; j++) {
    const ln = lines[j] ?? "";
    for (let k = 0; k < ln.length; k++) {
      const ch = ln[k];
      if (ch === "{") {
        depth++;
        seen = true;
      } else if (ch === "}") {
        depth--;
        if (seen && depth <= 0) return j + 1;
      }
    }
  }
  return startIdx + 1;
}

export function extractSymbols(filePath: string, lines: string[]): SymbolEntry[] {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".py") return extractPythonSymbols(lines);

  if (ext === ".md") {
    const heads: Array<{ lno: number; lvl: number; text: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = MD_RE.exec(lines[i] ?? "");
      if (m) heads.push({ lno: i + 1, lvl: (m[1] ?? "#").length, text: (m[0] ?? "").slice(0, 80) });
    }
    return heads.map((h, idx) => {
      let end = lines.length;
      for (let j = idx + 1; j < heads.length; j++) {
        const next = heads[j];
        if (next && next.lvl <= h.lvl) {
          end = next.lno - 1;
          break;
        }
      }
      return { start: h.lno, end, kind: "heading", label: h.text };
    });
  }

  const rx =
    ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs"
      ? JS_TS_RE
      : ext === ".go"
        ? GO_RE
        : ext === ".rs"
          ? RS_RE
          : C_JAVA_RE;

  const out: SymbolEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i] ?? "";
    if (rx.test(ln)) {
      const end = findBraceEnd(lines, i);
      out.push({ start: i + 1, end, kind: "sym", label: ln.trim().slice(0, 90) });
    }
  }
  return out;
}

function walkFiles(rootDir: string, filterFn: (fullPath: string) => boolean): string[] {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) break;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    const subdirs: string[] = [];
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) subdirs.push(full);
      } else if (ent.isFile() && filterFn(full)) {
        results.push(full);
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      const d = subdirs[i];
      if (d) stack.push(d);
    }
  }
  return results;
}

export function cmdOutline(args: string[]): number {
  const targetArg = args[0];
  if (!targetArg) {
    process.stderr.write("Usage: hedit o <file> [max_items]\n");
    return 2;
  }
  const p = resolvePath(targetArg);
  let st;
  try {
    st = statSync(p);
    if (!st.isFile()) throw new Error("not a file");
  } catch {
    process.stderr.write(`Error: file not found: ${p}\n`);
    return 1;
  }
  if (isBinaryFile(p)) {
    process.stderr.write(`Error: binary file cannot be outlined: ${p}\n`);
    return 1;
  }

  const maxItems = args[1] ? Math.max(1, parseInt(args[1], 10) || 120) : 120;
  const { lines } = splitLinesPreserve(readFileSync(p, "utf8"));
  const syms = extractSymbols(p, lines);
  const markers: SymbolEntry[] = [];
  const markerRe = /(?:BEGIN|END)\s+[A-Z0-9 _-]{3,}/;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i] ?? "";
    if (markerRe.test(ln)) {
      markers.push({ start: i + 1, end: i + 1, kind: "marker", label: ln.trim().slice(0, 80) });
    }
  }

  process.stdout.write(`# ${p} (${lines.length} lines, ${(st.size / 1024).toFixed(1)}KB) — ${syms.length} symbols\n`);
  const combined = [...syms, ...markers].sort(
    (a, b) => a.start - b.start || (a.kind === "marker" ? -1 : b.kind === "marker" ? 1 : 0),
  );
  if (combined.length === 0) {
    process.stdout.write("  (no structured symbols; use hedit r or hedit g)\n");
    return 0;
  }
  for (let i = 0; i < combined.length; i++) {
    if (i >= maxItems) {
      process.stdout.write(`# ... ${combined.length - i} more symbols omitted\n`);
      break;
    }
    const item = combined[i];
    if (!item) continue;
    const sa = anchorFor(lines, item.start);
    const span = item.end > item.start ? `${sa}..${anchorFor(lines, item.end)}` : sa;
    const nlines = item.end > item.start ? `(${item.end - item.start + 1}L)` : "";
    process.stdout.write(`${span.padEnd(16)} ${nlines.padEnd(6)} ${item.label}\n`);
  }
  return 0;
}

export function cmdMap(args: string[]): number {
  const target = resolvePath(args[0] ?? ".");
  const maxLines = args[1] ? Math.max(1, parseInt(args[1], 10) || 80) : 80;
  let st;
  try {
    st = statSync(target);
  } catch {
    process.stderr.write(`Error: path not found: ${target}\n`);
    return 1;
  }

  const files = st.isFile()
    ? [target]
    : walkFiles(target, (fp) => {
        if (!CODE_EXTS.has(extname(fp).toLowerCase())) return false;
        try {
          return statSync(fp).size <= MAX_FILE_BYTES_MAP;
        } catch {
          return false;
        }
      });

  process.stdout.write(`# Repo map: ${target} (${files.length} files)\n`);
  const out: string[] = [];
  for (const fp of files) {
    if (out.length >= maxLines) {
      out.push(`# ... ${files.length - out.length} more files omitted`);
      break;
    }
    let lines: string[];
    try {
      lines = splitLinesPreserve(readFileSync(fp, "utf8")).lines;
    } catch {
      continue;
    }
    const rel = st.isFile() ? basename(fp) : relative(target, fp);
    const syms = extractSymbols(fp, lines);
    const ordered = [...syms].sort((a, b) => (a.kind === "const" ? 1 : 0) - (b.kind === "const" ? 1 : 0));
    const top = ordered.filter((s) => s.kind !== "method").slice(0, 6).map((s) => s.label.trim());
    const extra = syms.length > top.length ? ` (+${syms.length - top.length} more)` : "";
    const summary = top.length > 0 ? `${top.join("; ")}${extra}`.slice(0, 150) : "(no symbols)";
    out.push(`${rel} (${lines.length}L): ${summary}`);
  }
  if (out.length > 0) process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

export function parseRanges(spec: string, total: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const rawPart of spec.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    let s: number;
    let e: number;
    if (part.includes("-")) {
      const [a, b] = part.split("-", 2);
      s = a ? Math.max(1, parseInt(a, 10) || 1) : 1;
      e = b ? Math.min(total, parseInt(b, 10) || total) : total;
    } else {
      s = Math.max(1, parseInt(part, 10) || 1);
      e = Math.min(total, s + MAX_READ_LINES - 1);
    }
    if (s <= e) ranges.push([s, e]);
  }
  return ranges;
}

export function cmdRead(args: string[]): number {
  const targetArg = args[0];
  if (!targetArg) {
    process.stderr.write("Usage: hedit r <file> [start-end[,start2-end2,...]]\n");
    return 2;
  }
  const p = resolvePath(targetArg);
  try {
    if (!statSync(p).isFile()) throw new Error("not file");
  } catch {
    process.stderr.write(`Error: file not found: ${p}\n`);
    return 1;
  }
  if (isBinaryFile(p)) {
    process.stderr.write(`Error: binary file cannot be read with hedit: ${p}\n`);
    return 1;
  }

  const { lines } = splitLinesPreserve(readFileSync(p, "utf8"));
  const total = lines.length;
  if (total === 0) {
    process.stdout.write(`# ${p} (0 lines, empty)\n`);
    return 0;
  }

  let ranges = args[1] ? parseRanges(args[1], total) : [[1, Math.min(total, MAX_READ_LINES)] as [number, number]];
  if (ranges.length === 0) ranges = [[1, Math.min(total, MAX_READ_LINES)]];

  const out: string[] = [];
  let nbytes = 0;
  let emitted = 0;
  let capped = false;
  let lastEnd = 0;

  for (let ridx = 0; ridx < ranges.length; ridx++) {
    const range = ranges[ridx];
    if (!range) continue;
    const [s, e] = range;
    if (ridx > 0 && out.length > 0) out.push("---");
    for (let i = s; i <= e; i++) {
      if (emitted >= MAX_READ_LINES) {
        capped = true;
        break;
      }
      const lineText = lines[i - 1] ?? "";
      const row = `${i}#${lineHash(lineText)}|${lineText}`;
      const blen = Buffer.byteLength(row, "utf8") + 1;
      if (nbytes + blen > MAX_READ_BYTES && out.length > 0) {
        capped = true;
        break;
      }
      out.push(row);
      nbytes += blen;
      emitted++;
      lastEnd = i;
    }
    if (capped) break;
  }

  const specLabel = args[1] ?? `1-${lastEnd}`;
  process.stdout.write(`# ${p} (${specLabel} of ${total} lines)\n`);
  process.stdout.write(`${out.join("\n")}\n`);
  if ((capped || ranges.length === 1) && lastEnd < total) {
    const nextEnd = Math.min(total, lastEnd + MAX_READ_LINES);
    process.stdout.write(`# ... ${total - lastEnd} more lines (next: hedit r ${targetArg} ${lastEnd + 1}-${nextEnd})\n`);
  }
  return 0;
}

export function cmdGrep(args: string[]): number {
  let caseInsensitive = false;
  let ctxLines = 0;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === "-i") {
      caseInsensitive = true;
    } else if (a === "-C" && i + 1 < args.length) {
      ctxLines = Math.max(0, Math.min(3, parseInt(args[i + 1] ?? "0", 10) || 0));
      i++;
    } else {
      pos.push(a);
    }
  }
  const pattern = pos[0];
  const targetArg = pos[1];
  if (!pattern || !targetArg) {
    process.stderr.write("Usage: hedit g [-i] [-C N] <regex> <path>\n");
    return 2;
  }

  let rx: RegExp;
  try {
    rx = new RegExp(pattern, caseInsensitive ? "i" : "");
  } catch (err) {
    process.stderr.write(`Error: invalid regex /${pattern}/: ${String(err)}\n`);
    return 2;
  }

  const target = resolvePath(targetArg);
  let st;
  try {
    st = statSync(target);
  } catch {
    process.stderr.write(`Error: path not found: ${target}\n`);
    return 1;
  }

  const files = st.isFile()
    ? [target]
    : walkFiles(target, (fp) => {
        try {
          return statSync(fp).size <= MAX_FILE_BYTES_GREP;
        } catch {
          return false;
        }
      });

  let found = 0;
  let truncated = false;
  const out: string[] = [];

  for (const fp of files) {
    if (isBinaryFile(fp)) continue;
    let lines: string[];
    try {
      lines = splitLinesPreserve(readFileSync(fp, "utf8")).lines;
    } catch {
      continue;
    }
    const rel = st.isFile() ? basename(fp) : relative(target, fp);
    for (let idx = 1; idx <= lines.length; idx++) {
      const text = lines[idx - 1] ?? "";
      if (rx.test(text)) {
        found++;
        if (found > MAX_GREP_MATCHES) {
          truncated = true;
          break;
        }
        if (ctxLines > 0) {
          const lo = Math.max(1, idx - ctxLines);
          const hi = Math.min(lines.length, idx + ctxLines);
          for (let k = lo; k <= hi; k++) {
            const sep = k === idx ? "|" : ":";
            const kText = lines[k - 1] ?? "";
            out.push(`${rel}:${k}#${lineHash(kText)}${sep}${kText.slice(0, 220)}`);
          }
          out.push("--");
        } else {
          out.push(`${rel}:${idx}#${lineHash(text)}|${text.slice(0, 220)}`);
        }
      }
    }
    if (truncated) break;
  }

  if (out.length === 0) {
    process.stdout.write(`No matches for /${pattern}/\n`);
    return 1;
  }
  process.stdout.write(`${out.join("\n")}\n`);
  if (truncated) {
    process.stdout.write(`# ... capped at ${MAX_GREP_MATCHES} matches\n`);
  }
  return 0;
}

const HEADER_RE = /^@(\d+)#([0-9a-zA-Z]{2})(?:(?:\.\.|-)(\d+)#([0-9a-zA-Z]{2}))?([!+^])?\s*$/;

export function parsePatch(patchText: string): PatchOp[] {
  const ops: PatchOp[] = [];
  const rawLines = patchText.split(/\r?\n/);
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i] ?? "";
    if (!line.trim() || line.trim() === "@@") {
      i++;
      continue;
    }
    const m = HEADER_RE.exec(line);
    if (!m) {
      throw new Error(`Invalid patch header at patch line ${i + 1}: ${JSON.stringify(line)}`);
    }
    const startLine = parseInt(m[1] ?? "0", 10);
    const startHash = (m[2] ?? "").toLowerCase();
    const endLine = m[3] ? parseInt(m[3], 10) : startLine;
    const endHash = m[4] ? m[4].toLowerCase() : startHash;
    const flag = m[5] ?? "";
    i++;

    if (flag === "!") {
      if (i < rawLines.length && (rawLines[i] ?? "").trim() === "@@") i++;
      ops.push({ kind: "delete", startLine, startHash, endLine, endHash, body: [] });
      continue;
    }

    const body: string[] = [];
    while (i < rawLines.length && rawLines[i] !== "@@") {
      body.push(rawLines[i] ?? "");
      i++;
    }
    // Strip single trailing empty line caused by final newline when no explicit @@ terminated EOF
    if (i === rawLines.length && body.length > 0 && body[body.length - 1] === "" && patchText.endsWith("\n")) {
      body.pop();
    }
    if (i < rawLines.length && rawLines[i] === "@@") i++;
    const kind = flag === "+" ? "insert_after" : flag === "^" ? "insert_before" : "replace";
    ops.push({ kind, startLine, startHash, endLine, endHash, body });
  }
  if (ops.length === 0) {
    throw new Error("Empty patch: no @LINE#HH directives found on stdin.");
  }
  return ops;
}

export function applyPatchText(filePath: string, patchText: string): { ops: number; added: number; removed: number; total: number } {
  const p = resolvePath(filePath);
  if (!statSync(p).isFile()) {
    throw new Error(`File not found: ${p}`);
  }
  const ops = parsePatch(patchText);
  const { lines, eol, trailingNl } = splitLinesPreserve(readFileSync(p, "utf8"));
  const total = lines.length;

  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (!op) continue;
    if (op.startLine < 1 || op.endLine > total || op.startLine > op.endLine) {
      throw new Error(`Error op[${idx}]: line range ${op.startLine}..${op.endLine} out of bounds (file has ${total} lines)`);
    }
    const checks: Array<[number, string, string]> = [
      [op.startLine, op.startHash, "start"],
      [op.endLine, op.endHash, "end"],
    ];
    for (const [lno, expectedHash, label] of checks) {
      const actualHash = lineHash(lines[lno - 1] ?? "");
      if (actualHash !== expectedHash) {
        const lo = Math.max(1, lno - 2);
        const hi = Math.min(total, lno + 2);
        const ctx: string[] = [];
        for (let k = lo; k <= hi; k++) {
          const text = lines[k - 1] ?? "";
          ctx.push(`  ${k}#${lineHash(text)}|${text}`);
        }
        throw new Error(
          `Hash mismatch op[${idx}] ${label} ${lno}#${expectedHash} (disk has ${lno}#${actualHash}). Current lines:\n${ctx.join("\n")}`,
        );
      }
    }
  }

  // Overlap check for replace/delete
  const spans = ops
    .filter((o) => o.kind === "replace" || o.kind === "delete")
    .map((o) => [o.startLine, o.endLine] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  for (let j = 1; j < spans.length; j++) {
    const prev = spans[j - 1];
    const curr = spans[j];
    if (prev && curr && curr[0] <= prev[1]) {
      throw new Error(`Error: overlapping ranges ${prev[0]}..${prev[1]} and ${curr[0]}..${curr[1]}`);
    }
  }

  const rank: Record<PatchOp["kind"], number> = {
    insert_after: 2,
    replace: 1,
    delete: 1,
    insert_before: 0,
  };
  const sortedOps = [...ops].sort((a, b) => b.startLine - a.startLine || rank[b.kind] - rank[a.kind]);

  let added = 0;
  let removed = 0;
  for (const op of sortedOps) {
    if (op.kind === "replace") {
      removed += op.endLine - op.startLine + 1;
      added += op.body.length;
      lines.splice(op.startLine - 1, op.endLine - op.startLine + 1, ...op.body);
    } else if (op.kind === "delete") {
      removed += op.endLine - op.startLine + 1;
      lines.splice(op.startLine - 1, op.endLine - op.startLine + 1);
    } else if (op.kind === "insert_after") {
      added += op.body.length;
      lines.splice(op.startLine, 0, ...op.body);
    } else if (op.kind === "insert_before") {
      added += op.body.length;
      lines.splice(op.startLine - 1, 0, ...op.body);
    }
  }

  const outText = lines.join(eol) + (trailingNl && lines.length > 0 ? eol : "");
  atomicWriteFile(p, outText);
  return { ops: ops.length, added, removed, total: lines.length };
}

export async function cmdEdit(args: string[]): Promise<number> {
  const targetArg = args[0];
  if (!targetArg) {
    process.stderr.write("Usage: hedit e <file> <<'EOF'\n");
    return 2;
  }
  const patchText = await readStdinUtf8();
  try {
    const res = applyPatchText(targetArg, patchText);
    process.stdout.write(`OK: ${basename(resolvePath(targetArg))} | ${res.ops} op(s) | +${res.added}/-${res.removed} lines (total ${res.total})\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const HELP = `hedit v${VERSION} — Hash-anchored code navigation & editing CLI

Usage:
  hedit o <file> [max_items]        Symbol outline with start#hh..end#hh spans
  hedit m [dir] [max_lines]         Compact repo symbol map (default dir=., max_lines=80)
  hedit r <file> [r1,r2,...]        Anchored read (LINE#HH|text), supports multi-range e.g. 1-15,120-145
  hedit g [-i] [-C N] <rx> <path>   Anchored grep (path:LINE#HH|text, max 40 matches)
  hedit e <file> <<'EOF'            Atomic multi-hunk hash-anchored heredoc patcher

Heredoc patch syntax (@@ or EOF ends a block):
  @120#ab..185#cd   Replace lines 120..185 inclusive
  @120#ab           Replace single line 120
  @120#ab..185#cd!  Delete lines 120..185 inclusive (single line: @120#ab!)
  @120#ab+          Insert lines AFTER line 120
  @120#ab^          Insert lines BEFORE line 120
`;

export async function runHedit(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === "-V" || cmd === "--version") {
    process.stdout.write(`hedit ${VERSION}\n`);
    return 0;
  }
  const rest = argv.slice(1);
  if (cmd === "o" || cmd === "outline") return cmdOutline(rest);
  if (cmd === "m" || cmd === "map") return cmdMap(rest);
  if (cmd === "r" || cmd === "read") return cmdRead(rest);
  if (cmd === "g" || cmd === "grep") return cmdGrep(rest);
  if (cmd === "e" || cmd === "edit") return await cmdEdit(rest);
  process.stderr.write(`Unknown subcommand: ${cmd}. Use o|m|r|g|e.\n`);
  return 2;
}
