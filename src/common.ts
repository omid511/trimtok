import { chmodSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

export const VERSION = "0.1.0";

export const BINARY_OR_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
  ".pdf", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".mov",
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".wasm", ".bin", ".exe", ".so", ".dylib",
]);

export function expandHome(p: string): string {
  const cleaned = p.replace(/^@/, "");
  if (cleaned === "~") return homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return join(homedir(), cleaned.slice(2));
  }
  return cleaned;
}

export function resolvePath(p: string, cwd = process.cwd()): string {
  return resolve(cwd, expandHome(p));
}

export function getCacheDir(): string {
  const override = process.env.TRIMTOK_CACHE_DIR;
  const base = override
    ? resolvePath(override)
    : process.env.XDG_CACHE_HOME
      ? join(resolvePath(process.env.XDG_CACHE_HOME), "trimtok")
      : join(homedir(), ".cache", "trimtok");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

export function isBinaryFile(filePath: string): boolean {
  if (BINARY_OR_MEDIA_EXTS.has(extname(filePath).toLowerCase())) return true;
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const n = readSyncSafe(fd, buf);
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

import { readSync } from "node:fs";
function readSyncSafe(fd: number, buf: Buffer): number {
  return readSync(fd, buf, 0, buf.length, 0);
}

export function countLinesFast(filePath: string): number {
  const buf = readFileSync(filePath);
  if (buf.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) count++;
  }
  if (buf[buf.length - 1] !== 10) count++;
  return count;
}

/**
 * Atomic file write in the same parent directory (safe against EXDEV and partial writes).
 * Preserves existing file permissions when overwriting.
 */
export function atomicWriteFile(filePath: string, content: string, fallbackMode = 0o644): void {
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true });
  let mode = fallbackMode;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    // New file
  }
  const tmpName = join(parent, `.trimtok_${process.pid}_${randomBytes(6).toString("hex")}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmpName, "wx", mode);
    writeSync(fd, content, 0, "utf8");
    closeSync(fd);
    fd = -1;
    chmodSync(tmpName, mode);
    renameSync(tmpName, filePath);
  } catch (err) {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpName); } catch { /* ignore */ }
    throw err;
  }
}

export function readStdinUtf8(): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

export function splitLinesPreserve(raw: string): { lines: string[]; eol: string; trailingNl: boolean } {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const trailingNl = raw.endsWith("\n");
  if (raw.length === 0) return { lines: [], eol, trailingNl: false };
  const normalized = raw.endsWith("\r\n")
    ? raw.slice(0, -2)
    : raw.endsWith("\n")
      ? raw.slice(0, -1)
      : raw;
  const lines = normalized.length === 0 && trailingNl ? [""] : normalized.split(/\r?\n/);
  return { lines, eol, trailingNl };
}
