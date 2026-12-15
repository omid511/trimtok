#!/usr/bin/env node
import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const bins = ["dist/cli.js", "dist/hedit-bin.js", "dist/ctx-bin.js"];
for (const rel of bins) {
  const full = resolve(rel);
  if (existsSync(full)) {
    chmodSync(full, 0o755);
  }
}
