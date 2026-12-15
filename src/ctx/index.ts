import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, extname, join } from "node:path";
import { getCacheDir, isBinaryFile, resolvePath, splitLinesPreserve, VERSION } from "../common.js";
import { openSqlite, type SqliteDb } from "./sqlite.js";

const TTL_SECONDS = 7 * 86400;
const MAX_RESULT_CHARS = 4200;
const MAX_LINE_CHARS = 260;
const HEADING_RE = /^(#{1,4})\s+(.+)/;

export interface ChunkRow {
  src: string;
  span: string;
  heading: string;
  body: string;
}

export function getDbPath(): string {
  return join(getCacheDir(), "ctx.db");
}

export async function getDb(): Promise<SqliteDb> {
  const db = await openSqlite(getDbPath());
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sources (
      src TEXT PRIMARY KEY,
      path TEXT,
      mtime_ms INTEGER,
      size INTEGER,
      chunks INTEGER,
      created_at INTEGER
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
      src UNINDEXED,
      span UNINDEXED,
      heading,
      body,
      tokenize = 'porter unicode61'
    );
  `);

  const cutoff = Math.floor(Date.now() / 1000) - TTL_SECONDS;
  const expired = db.prepare("SELECT src FROM sources WHERE created_at < ?").all(cutoff);
  if (expired.length > 0) {
    const delChunks = db.prepare("DELETE FROM chunks WHERE src = ?");
    const delSrc = db.prepare("DELETE FROM sources WHERE src = ?");
    for (const row of expired) {
      const s = String(row.src ?? "");
      delChunks.run(s);
      delSrc.run(s);
    }
  }
  return db;
}

export function chunkLines(lines: string[], isMarkdown: boolean): Array<[string, string, string]> {
  const total = lines.length;
  if (total === 0) return [];
  const chunks: Array<[string, string, string]> = [];

  if (isMarkdown) {
    const sections: Array<[number, number, string]> = [];
    let curStart = 1;
    let curHead = "(top)";
    for (let i = 1; i <= total; i++) {
      const ln = lines[i - 1] ?? "";
      if (HEADING_RE.test(ln)) {
        if (i > curStart) sections.push([curStart, i - 1, curHead]);
        curStart = i;
        curHead = ln.trim().slice(0, 120);
      }
    }
    sections.push([curStart, total, curHead]);

    for (const [s, e, head] of sections) {
      let pos = s;
      while (pos <= e) {
        const end = Math.min(e, pos + 44);
        chunks.push([`${pos}-${end}`, head, lines.slice(pos - 1, end).join("\n")]);
        pos = end + 1;
      }
    }
    return chunks;
  }

  const step = 35;
  const win = 40;
  let pos = 1;
  while (pos <= total) {
    const end = Math.min(total, pos + win - 1);
    const body = lines
      .slice(pos - 1, end)
      .map((ln) => ln.slice(0, 320))
      .join("\n");
    chunks.push([`${pos}-${end}`, "", body]);
    if (end >= total) break;
    pos += step;
  }
  return chunks;
}

export function indexFile(
  db: SqliteDb,
  filePath: string,
  alias?: string,
): { src: string; chunks: number; cached: boolean } {
  const p = resolvePath(filePath);
  const st = statSync(p);
  if (!st.isFile()) throw new Error(`File not found: ${p}`);
  if (isBinaryFile(p)) throw new Error(`Binary file cannot be indexed: ${p}`);

  const mtimeMs = Math.trunc(st.mtimeMs);
  const hash = createHash("sha1").update(p).digest("hex").slice(0, 6);
  const src = alias ?? `${basename(p)}:${hash}`;
  const existing = db.prepare("SELECT mtime_ms, size, chunks FROM sources WHERE src = ?").get(src);
  if (existing && Number(existing.mtime_ms) === mtimeMs && Number(existing.size) === st.size) {
    return { src, chunks: Number(existing.chunks ?? 0), cached: true };
  }

  const raw = readFileSync(p, "utf8");
  const { lines } = splitLinesPreserve(raw);
  const ext = extname(p).toLowerCase();
  const chunks = chunkLines(lines, ext === ".md" || ext === ".markdown");

  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM chunks WHERE src = ?").run(src);
    const ins = db.prepare("INSERT INTO chunks(src, span, heading, body) VALUES (?, ?, ?, ?)");
    for (const [sp, hd, bd] of chunks) {
      ins.run(src, sp, hd, bd);
    }
    db.prepare(
      "INSERT OR REPLACE INTO sources(src, path, mtime_ms, size, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(src, p, mtimeMs, st.size, chunks.length, Math.floor(Date.now() / 1000));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { src, chunks: chunks.length, cached: false };
}

export function indexText(db: SqliteDb, src: string, text: string, label = ""): number {
  const { lines } = splitLinesPreserve(text);
  const chunks = chunkLines(lines, false);
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM chunks WHERE src = ?").run(src);
    const ins = db.prepare("INSERT INTO chunks(src, span, heading, body) VALUES (?, ?, ?, ?)");
    for (const [sp, hd, bd] of chunks) {
      ins.run(src, sp, hd, bd);
    }
    db.prepare(
      "INSERT OR REPLACE INTO sources(src, path, mtime_ms, size, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(src, label, 0, Buffer.byteLength(text, "utf8"), chunks.length, Math.floor(Date.now() / 1000));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return chunks.length;
}

export function buildFtsQueries(rawQuery: string): string[] {
  const phrases: string[] = [];
  const rem = rawQuery.replace(/"([^"]+)"/g, (_m, g1: string) => {
    const clean = g1.replace(/"/g, "").trim();
    if (clean) phrases.push(clean);
    return " ";
  });
  const words = (rem.match(/[A-Za-z0-9_]+/g) ?? []).filter(
    (w) => w.length >= 2 && !["AND", "OR", "NOT"].includes(w.toUpperCase()),
  );
  const terms = [...phrases.map((p) => `"${p}"`), ...words.map((w) => `"${w}"`)];
  if (terms.length === 0) return [];
  const qAnd = terms.join(" AND ");
  const qOr = terms.join(" OR ");
  return qAnd === qOr ? [qAnd] : [qAnd, qOr];
}

export function runQuery(db: SqliteDb, query: string, src: string | undefined, limit: number): ChunkRow[] {
  const candidates = buildFtsQueries(query);
  for (const ftsQ of candidates) {
    try {
      const rows = src
        ? db
            .prepare(
              "SELECT src, span, heading, body FROM chunks WHERE chunks MATCH ? AND src = ? ORDER BY bm25(chunks, 3.0, 1.0) LIMIT ?",
            )
            .all(ftsQ, src, limit)
        : db
            .prepare(
              "SELECT src, span, heading, body FROM chunks WHERE chunks MATCH ? ORDER BY bm25(chunks, 3.0, 1.0) LIMIT ?",
            )
            .all(ftsQ, limit);
      if (rows.length > 0) {
        return rows.map((r) => ({
          src: String(r.src ?? ""),
          span: String(r.span ?? ""),
          heading: String(r.heading ?? ""),
          body: String(r.body ?? ""),
        }));
      }
    } catch {
      continue;
    }
  }
  return [];
}

export function formatHits(rows: ChunkRow[], query: string): string {
  if (rows.length === 0) return `No matches for: ${query}`;
  const out: string[] = [];
  let used = 0;
  for (const row of rows) {
    const hdr = `=== ${row.src}:${row.span}${row.heading ? ` | ${row.heading}` : ""} ===`;
    const trimmed = row.body
      .split(/\r?\n/)
      .map((ln) => (ln.length > MAX_LINE_CHARS ? `${ln.slice(0, MAX_LINE_CHARS)}…` : ln));
    const blk = `${hdr}\n${trimmed.join("\n")}`;
    if (used + blk.length > MAX_RESULT_CHARS && out.length > 0) {
      const remBudget = Math.max(250, MAX_RESULT_CHARS - used);
      out.push(`${blk.slice(0, remBudget)}\n... [truncated]`);
      break;
    }
    out.push(blk);
    used += blk.length + 2;
  }
  return out.join("\n\n");
}

function trimLine(ln: string): string {
  return ln.length > MAX_LINE_CHARS ? `${ln.slice(0, MAX_LINE_CHARS)}…` : ln;
}

async function cmdIdx(args: string[]): Promise<number> {
  const pathArg = args[0];
  if (!pathArg) {
    process.stderr.write("Usage: ctx idx <file> [--name <src>]\n");
    return 2;
  }
  let alias: string | undefined;
  const nameIdx = args.indexOf("--name");
  if (nameIdx !== -1 && args[nameIdx + 1]) alias = args[nameIdx + 1];

  const db = await getDb();
  try {
    const res = indexFile(db, pathArg, alias);
    const tag = res.cached ? "cached" : "indexed";
    process.stdout.write(`[${tag}] src=${res.src} (${res.chunks} chunks) -> query with: ctx q "<terms>" --src ${res.src}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    db.close();
  }
}

async function cmdQuery(args: string[]): Promise<number> {
  let src: string | undefined;
  let limit = 5;
  let asJson = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === "--src" && args[i + 1]) {
      src = args[++i];
    } else if ((a === "-n" || a === "--limit") && args[i + 1]) {
      limit = Math.max(1, Math.min(15, parseInt(args[++i] ?? "5", 10) || 5));
    } else if (a === "--json") {
      asJson = true;
    } else {
      pos.push(a);
    }
  }
  if (pos.length === 0) {
    process.stderr.write("Usage: ctx q <query> [--src <src>] [-n 5] [--json]\n");
    return 2;
  }
  const query = pos.join(" ");
  const db = await getDb();
  try {
    const rows = runQuery(db, query, src, limit);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ query, src: src ?? null, hits: rows }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatHits(rows, query)}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function cmdAsk(args: string[]): Promise<number> {
  let limit = 5;
  let asJson = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if ((a === "-n" || a === "--limit") && args[i + 1]) {
      limit = Math.max(1, Math.min(15, parseInt(args[++i] ?? "5", 10) || 5));
    } else if (a === "--json") {
      asJson = true;
    } else {
      pos.push(a);
    }
  }
  const fileArg = pos[0];
  if (!fileArg || pos.length < 2) {
    process.stderr.write("Usage: ctx ask <file> <query> [-n 5] [--json]\n");
    return 2;
  }
  const query = pos.slice(1).join(" ");
  const db = await getDb();
  try {
    const idx = indexFile(db, fileArg);
    const rows = runQuery(db, query, idx.src, limit);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ...idx, query, hits: rows }, null, 2)}\n`);
    } else {
      process.stdout.write(`# ${idx.src} (${idx.chunks} chunks)\n${formatHits(rows, query)}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    db.close();
  }
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

async function cmdRun(args: string[]): Promise<number> {
  let cap = 50;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--cap" && args[i + 1]) {
      cap = Math.max(10, parseInt(args[i + 1] ?? "50", 10) || 50);
      i += 2;
    } else if (a === "--") {
      i++;
      break;
    } else {
      break;
    }
  }
  const cmdParts = args.slice(i);
  if (cmdParts.length === 0) {
    process.stderr.write("Usage: ctx run [--cap 50] -- <cmd...>\n");
    return 2;
  }
  const cmdStr = cmdParts.length === 1 ? (cmdParts[0] ?? "") : cmdParts.map(shellQuote).join(" ");
  const proc = spawnSync(cmdStr, {
    shell: true,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = `${proc.stdout ?? ""}${proc.stderr ?? ""}`;
  const exitCode = proc.status ?? 1;
  const { lines } = splitLinesPreserve(out);

  if (lines.length <= cap && Buffer.byteLength(out, "utf8") <= 4096) {
    if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
    return exitCode;
  }

  const src = `run_${createHash("sha1").update(`${Date.now()}:${Math.random()}:${cmdStr}`).digest("hex").slice(0, 6)}`;
  const db = await getDb();
  let nchunks = 0;
  try {
    nchunks = indexText(db, src, out, cmdStr.slice(0, 120));
  } finally {
    db.close();
  }

  const headN = Math.max(10, Math.floor(cap / 2));
  const tailN = Math.max(8, cap - headN);
  const head = lines.slice(0, headN).map(trimLine);
  const tail = lines.slice(-tailN).map(trimLine);
  const omitted = Math.max(0, lines.length - headN - tailN);

  process.stdout.write(`${head.join("\n")}\n`);
  if (omitted > 0) {
    process.stdout.write(`... [${omitted} lines omitted; ${(Buffer.byteLength(out, "utf8") / 1024).toFixed(1)}KB indexed in ${nchunks} chunks]\n`);
  }
  process.stdout.write(`${tail.join("\n")}\n`);
  process.stdout.write(`[spilled -> ctx q "<terms>" --src ${src} | exit=${exitCode}]\n`);
  return exitCode;
}

async function cmdLs(args: string[]): Promise<number> {
  const asJson = args.includes("--json");
  const db = await getDb();
  try {
    const rows = db.prepare("SELECT src, chunks, size, path FROM sources ORDER BY created_at DESC LIMIT 25").all();
    if (asJson) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      return 0;
    }
    if (rows.length === 0) {
      process.stdout.write("(no indexed sources)\n");
      return 0;
    }
    for (const r of rows) {
      const src = String(r.src ?? "").padEnd(28);
      const ch = String(Number(r.chunks ?? 0)).padStart(4);
      const kb = (Number(r.size ?? 0) / 1024).toFixed(1).padStart(7);
      process.stdout.write(`${src} chunks=${ch} ${kb}KB  ${String(r.path ?? "")}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function cmdPrune(): Promise<number> {
  const db = await getDb();
  try {
    db.exec("DELETE FROM chunks; DELETE FROM sources; VACUUM;");
    process.stdout.write(`Cleared ctx index at ${getDbPath()}\n`);
    return 0;
  } finally {
    db.close();
  }
}

const HELP = `ctx v${VERSION} — SQLite FTS5 BM25 search & command-output spill CLI

Usage:
  ctx ask <file> <query> [-n 5] [--json]   Auto-index file (mtime cached) + BM25 search in 1 call
  ctx run [--cap 50] -- <cmd...>           Run cmd; print head+tail & spill overflow to FTS5 if >cap lines or >4KB
  ctx idx <file> [--name <src>]            Index a large doc/log/JSONL into FTS5
  ctx q <query> [--src <src>] [-n 5]       BM25 search indexed files or spilled outputs
  ctx ls [--json]                          List indexed sources
  ctx prune                                Clear cached FTS5 index
`;

export async function runCtx(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (sub === "-V" || sub === "--version") {
    process.stdout.write(`ctx ${VERSION}\n`);
    return 0;
  }
  const rest = argv.slice(1);
  if (sub === "ask") return await cmdAsk(rest);
  if (sub === "run") return await cmdRun(rest);
  if (sub === "idx" || sub === "index") return await cmdIdx(rest);
  if (sub === "q" || sub === "query" || sub === "search") return await cmdQuery(rest);
  if (sub === "ls" || sub === "list") return await cmdLs(rest);
  if (sub === "prune" || sub === "clear") return await cmdPrune();
  process.stderr.write(`Unknown subcommand: ${sub}. Use ask|run|idx|q|ls|prune.\n`);
  return 2;
}
