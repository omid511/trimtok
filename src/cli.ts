#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_HARNESSES,
  applyOmpTuning,
  defaultHomeDir,
  detectAll,
  installHarness,
  OMP_RECOMMENDED_SETTINGS,
  uninstallHarness,
  type HarnessId,
} from "./adapters/index.js";
import { getCacheDir, VERSION } from "./common.js";
import { checkSqliteFts5 } from "./ctx/sqlite.js";
import { runHook } from "./hooks/index.js";
import { promptConfirm, promptMultiSelect } from "./tui.js";

interface CliFlags {
  targets?: HarnessId[];
  all: boolean;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
  tune: boolean;
  homeDir: string;
  linkBinDir?: string;
}

function parseTargets(raw: string): HarnessId[] {
  const out: HarnessId[] = [];
  for (const part of raw.split(",")) {
    const t = part.trim().toLowerCase();
    if (!t) continue;
    if (t === "all") return [...ALL_HARNESSES];
    if (t === "claude" || t === "claude-code") out.push("claude");
    else if (t === "codex") out.push("codex");
    else if (t === "agy" || t === "antigravity") out.push("agy");
    else if (t === "pi" || t === "pi-coding-agent") out.push("pi");
    else if (t === "omp" || t === "oh-my-pi") out.push("omp");
    else throw new Error(`Unknown harness target: ${part}. Valid: claude, codex, agy, pi, omp, all`);
  }
  return [...new Set(out)];
}

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = {
    all: false,
    yes: false,
    dryRun: false,
    json: false,
    tune: false,
    homeDir: defaultHomeDir(),
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if ((a === "--targets" || a === "--harnesses" || a === "-t") && args[i + 1]) {
      flags.targets = parseTargets(args[++i] ?? "");
    } else if (a.startsWith("--targets=")) {
      flags.targets = parseTargets(a.slice("--targets=".length));
    } else if (a.startsWith("--harnesses=")) {
      flags.targets = parseTargets(a.slice("--harnesses=".length));
    } else if (a === "--all" || a === "-a") {
      flags.all = true;
    } else if (a === "--yes" || a === "-y") {
      flags.yes = true;
    } else if (a === "--dry-run") {
      flags.dryRun = true;
    } else if (a === "--json") {
      flags.json = true;
    } else if (a === "--tune" || a === "--tune-omp") {
      flags.tune = true;
    } else if (a === "--home" && args[i + 1]) {
      flags.homeDir = resolve(args[++i] ?? flags.homeDir);
    } else if (a === "--bin-dir" && args[i + 1]) {
      flags.linkBinDir = resolve(args[++i] ?? "");
    }
  }
  return flags;
}

function isCommandOnPath(cmd: string): boolean {
  const checker = process.platform === "win32" ? "where" : "which";
  return spawnSync(checker, [cmd], { encoding: "utf8" }).status === 0;
}

function resolveInstalledBinCmd(homeDir: string, linkBinDir: string | undefined, dryRun: boolean): { binCmd: string; linked: string[] } {
  // If `trimtok`, `hedit`, `ctx` are already globally on PATH, use bare `trimtok` so hooks stay portable
  if (!linkBinDir && isCommandOnPath("trimtok") && isCommandOnPath("hedit") && isCommandOnPath("ctx")) {
    return { binCmd: "trimtok", linked: [] };
  }

  // If invoked from an ephemeral npx/bunx cache dir, copy our zero-dep dist/ into a persistent data dir
  // so symlinks survive npm cache eviction and `npx trimtok install` works in one command.
  let sourceDistDir = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = dirname(sourceDistDir);
  const isEphemeral = sourceDistDir.includes("_npx") || sourceDistDir.includes("/tmp/") || sourceDistDir.includes("bunx");
  if (isEphemeral) {
    const dataBase = process.env.XDG_DATA_HOME ? resolve(process.env.XDG_DATA_HOME) : join(homeDir, ".local", "share");
    const persistRoot = join(dataBase, "trimtok");
    const persistDist = join(persistRoot, "dist");
    if (!dryRun) {
      mkdirSync(persistRoot, { recursive: true });
      cpSync(sourceDistDir, persistDist, { recursive: true, force: true });
      const pkgJson = join(pkgRoot, "package.json");
      if (existsSync(pkgJson)) {
        cpSync(pkgJson, join(persistRoot, "package.json"), { force: true });
      }
    }
    sourceDistDir = persistDist;
  }

  const binDir = linkBinDir ?? join(homeDir, ".local", "bin");
  const mapping: Array<[string, string]> = [
    ["trimtok", join(sourceDistDir, "cli.js")],
    ["hedit", join(sourceDistDir, "hedit-bin.js")],
    ["ctx", join(sourceDistDir, "ctx-bin.js")],
  ];
  const linked: string[] = [];
  if (!dryRun) {
    mkdirSync(binDir, { recursive: true });
    for (const [name, src] of mapping) {
      if (!existsSync(src)) continue;
      chmodSync(src, 0o755);
      const dest = join(binDir, name);
      try { unlinkSync(dest); } catch { /* ignore */ }
      symlinkSync(src, dest);
      linked.push(dest);
    }
  } else {
    for (const [name] of mapping) linked.push(join(binDir, name));
  }

  const binOnPath = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").includes(binDir);
  return { binCmd: binOnPath ? "trimtok" : join(binDir, "trimtok"), linked };
}

async function cmdInstall(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  const detected = detectAll({ homeDir: flags.homeDir, binCmd: "trimtok" });

  let chosen: HarnessId[];
  if (flags.targets && flags.targets.length > 0) {
    chosen = flags.targets;
  } else if (flags.all) {
    const found = detected.filter((d) => d.detected).map((d) => d.id);
    chosen = found.length > 0 ? found : [...ALL_HARNESSES];
  } else if (flags.yes || !process.stdin.isTTY) {
    chosen = detected.filter((d) => d.detected).map((d) => d.id);
    if (chosen.length === 0) {
      process.stderr.write("No harnesses auto-detected. Specify --targets claude,codex,agy,pi,omp\n");
      return 1;
    }
  } else {
    const picked = await promptMultiSelect<HarnessId>(
      "Select coding-agent harnesses to optimize with trimtok:",
      detected.map((d) => ({
        value: d.id,
        label: `${d.name}${d.installed ? " (installed)" : d.detected ? " (detected)" : " (not found)"}`,
        hint: d.summary,
        checked: d.detected,
      })),
    );
    if (!picked || picked.length === 0) {
      process.stdout.write("Cancelled — no changes made.\n");
      return 0;
    }
    chosen = picked;
    if (chosen.includes("omp") && !flags.tune) {
      flags.tune = await promptConfirm(
        "Also apply recommended OMP config optimizations (10KB spill cap, prose summaries, 30m idle compaction)?",
        true,
      );
    }
  }

  const { binCmd, linked } = resolveInstalledBinCmd(flags.homeDir, flags.linkBinDir, flags.dryRun);
  const results = chosen.map((id) =>
    installHarness(id, {
      homeDir: flags.homeDir,
      binCmd,
      dryRun: flags.dryRun,
      tuneOmp: flags.tune,
    }),
  );

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ version: VERSION, dryRun: flags.dryRun, binCmd, linked, results }, null, 2)}\n`,
    );
    return 0;
  }

  const prefix = flags.dryRun ? "[dry-run] " : "";
  process.stdout.write(`\n${prefix}trimtok v${VERSION} installed for ${results.length} harness(es):\n`);
  if (linked.length > 0) {
    process.stdout.write(`  CLIs linked: ${linked.join(", ")}\n`);
  }
  for (const r of results) {
    process.stdout.write(`  ✓ ${r.name}\n`);
    for (const c of r.changed) process.stdout.write(`      ${c}\n`);
    for (const n of r.notes) process.stdout.write(`      note: ${n}\n`);
  }
  if (!isCommandOnPath("hedit") && linked.length > 0) {
    const binDir = dirname(linked[0] ?? "");
    process.stdout.write(`\nTip: add ${binDir} to your PATH (or run \`npm i -g trimtok\`) so agents can call \`hedit\` and \`ctx\` directly.\n`);
  }
  return 0;
}

async function cmdUninstall(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  const detected = detectAll({ homeDir: flags.homeDir, binCmd: "trimtok" });

  let chosen: HarnessId[];
  if (flags.targets && flags.targets.length > 0) {
    chosen = flags.targets;
  } else if (flags.all || flags.yes || !process.stdin.isTTY) {
    chosen = detected.filter((d) => d.installed).map((d) => d.id);
  } else {
    const installed = detected.filter((d) => d.installed);
    if (installed.length === 0) {
      process.stdout.write("trimtok is not currently installed on any detected harness.\n");
      return 0;
    }
    const picked = await promptMultiSelect<HarnessId>(
      "Select harnesses to remove trimtok from:",
      installed.map((d) => ({ value: d.id, label: d.name, hint: d.summary, checked: true })),
    );
    if (!picked || picked.length === 0) {
      process.stdout.write("Cancelled.\n");
      return 0;
    }
    chosen = picked;
  }

  const results = chosen.map((id) =>
    uninstallHarness(id, { homeDir: flags.homeDir, binCmd: "trimtok", dryRun: flags.dryRun }),
  );
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ dryRun: flags.dryRun, results }, null, 2)}\n`);
    return 0;
  }
  const prefix = flags.dryRun ? "[dry-run] " : "";
  for (const r of results) {
    process.stdout.write(`${prefix}✓ ${r.name}: removed ${r.changed.length} managed item(s)\n`);
  }
  return 0;
}

async function cmdStatus(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  const sqlite = await checkSqliteFts5();
  const harnesses = detectAll({ homeDir: flags.homeDir, binCmd: "trimtok" });
  const cliStatus = {
    trimtok: isCommandOnPath("trimtok"),
    hedit: isCommandOnPath("hedit"),
    ctx: isCommandOnPath("ctx"),
    rtk: isCommandOnPath("rtk"),
  };

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ version: VERSION, node: process.version, cacheDir: getCacheDir(), sqlite, cli: cliStatus, harnesses }, null, 2)}\n`,
    );
    return 0;
  }

  process.stdout.write(`trimtok v${VERSION} (runtime: ${process.version}, sqlite: ${sqlite.driver} ${sqlite.ok ? "FTS5 OK" : `ERR: ${sqlite.error}`})\n`);
  process.stdout.write(`Cache dir: ${getCacheDir()}\n`);
  process.stdout.write(
    `CLIs on PATH: trimtok=${cliStatus.trimtok ? "ok" : "missing"}  hedit=${cliStatus.hedit ? "ok" : "missing"}  ctx=${cliStatus.ctx ? "ok" : "missing"}  rtk=${cliStatus.rtk ? "detected" : "not installed"}\n\n`,
  );
  process.stdout.write("Harnesses:\n");
  for (const h of harnesses) {
    const badge = h.installed ? "✓ installed" : h.detected ? "· detected " : "  not found";
    process.stdout.write(`  ${badge}  ${h.name.padEnd(18)} — ${h.summary}\n`);
  }
  return 0;
}

async function cmdTune(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  if (!flags.yes && !flags.dryRun && process.stdin.isTTY) {
    process.stdout.write("Recommended OMP settings:\n");
    for (const [k, v, desc] of OMP_RECOMMENDED_SETTINGS) {
      process.stdout.write(`  ${k} = ${v}  (${desc})\n`);
    }
    const ok = await promptConfirm("Apply these settings via `omp config set`?", true);
    if (!ok) return 0;
  }
  const notes = applyOmpTuning(flags.dryRun);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ dryRun: flags.dryRun, notes }, null, 2)}\n`);
  } else {
    for (const n of notes) process.stdout.write(`  ${n}\n`);
  }
  return 0;
}

const HELP = `trimtok v${VERSION} — Cut coding-agent token usage & cost with lightweight CLI tooling + native hooks

Usage:
  trimtok install [options]      Interactive setup (humans) or flag-driven setup (agents/CI)
  trimtok uninstall [options]    Cleanly remove managed hooks, extensions, and rule blocks
  trimtok status [--json]        Inspect installed harnesses, CLI availability, and SQLite FTS5
  trimtok tune [--dry-run]       Apply recommended Oh My Pi config optimizations
  trimtok hook <target>          Run native harness hook (agy-guard|agy-dedup|claude-guard|codex-guard)

Options:
  --targets, -t <list>   Comma-separated harnesses: claude,codex,agy,pi,omp,all
  --all, -a              Select all detected harnesses (non-interactive)
  --yes, -y              Skip interactive prompts
  --tune                 Also apply recommended OMP config settings when installing OMP
  --dry-run              Preview changes without writing files
  --json                 Machine-readable JSON output
  --bin-dir <dir>        Directory for CLI symlinks (default: ~/.local/bin if not globally installed)
  -V, --version          Print version
  -h, --help             Show this help

Examples:
  npx trimtok install                                  # Interactive multi-select
  npx trimtok install --all --yes                      # Auto-detect & install (agent-friendly)
  npx trimtok install --targets claude,codex --yes     # Install on specific harnesses
  npx trimtok status --json                            # Health check
`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (sub === "-V" || sub === "--version") {
    process.stdout.write(`trimtok ${VERSION}\n`);
    return 0;
  }
  try {
    if (sub === "install" || sub === "init") return await cmdInstall(argv.slice(1));
    if (sub === "uninstall" || sub === "remove") return await cmdUninstall(argv.slice(1));
    if (sub === "status" || sub === "doctor") return await cmdStatus(argv.slice(1));
    if (sub === "tune") return await cmdTune(argv.slice(1));
    if (sub === "hook") {
      const target = argv[1];
      if (!target) {
        process.stderr.write("Usage: trimtok hook <agy-guard|agy-dedup|claude-guard|codex-guard>\n");
        return 2;
      }
      return await runHook(target);
    }
    process.stderr.write(`Unknown command: ${sub}. Run \`trimtok --help\`.\n`);
    return 2;
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const code = await main();
process.exit(code);
