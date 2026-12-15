/**
 * Zero-dependency interactive TTY multi-select & yes/no prompts for human UX.
 * Automatically avoided when running non-interactively (e.g. from an AI agent or CI).
 */

import * as readline from "node:readline";

export interface MultiSelectOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  checked: boolean;
}

export async function promptMultiSelect<T extends string>(
  title: string,
  options: MultiSelectOption<T>[],
): Promise<T[] | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return options.filter((o) => o.checked).map((o) => o.value);
  }

  const selected = new Set<T>(options.filter((o) => o.checked).map((o) => o.value));
  let cursor = 0;

  return new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const render = (initial: boolean) => {
      const totalLines = options.length + 2;
      if (!initial) {
        process.stdout.write(`\x1b[${totalLines}A`);
      }
      process.stdout.write(`\x1b[2K\x1b[1m${title}\x1b[0m\n`);
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        if (!opt) continue;
        const isCur = i === cursor;
        const isChk = selected.has(opt.value);
        const pointer = isCur ? "\x1b[36m❯\x1b[0m" : " ";
        const box = isChk ? "\x1b[32m◉\x1b[0m" : "◯";
        const label = isCur ? `\x1b[1m${opt.label}\x1b[0m` : opt.label;
        const hint = opt.hint ? ` \x1b[2m— ${opt.hint}\x1b[0m` : "";
        process.stdout.write(`\x1b[2K  ${pointer} ${box} ${label}${hint}\n`);
      }
      process.stdout.write(`\x1b[2K\x1b[2m  ↑/↓ move · space toggle · a all/none · enter confirm · q cancel\x1b[0m\n`);
    };

    const cleanup = () => {
      process.stdin.off("keypress", onKey);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };

    const onKey = (_str: string, key: readline.Key) => {
      if (!key) return;
      if (key.name === "q" || (key.ctrl && key.name === "c") || key.name === "escape") {
        cleanup();
        resolve(null);
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        cleanup();
        resolve(options.filter((o) => selected.has(o.value)).map((o) => o.value));
        return;
      }
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + options.length) % options.length;
      } else if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % options.length;
      } else if (key.name === "space") {
        const opt = options[cursor];
        if (opt) {
          if (selected.has(opt.value)) selected.delete(opt.value);
          else selected.add(opt.value);
        }
      } else if (key.name === "a") {
        if (selected.size === options.length) {
          selected.clear();
        } else {
          for (const opt of options) selected.add(opt.value);
        }
      }
      render(false);
    };

    render(true);
    process.stdin.on("keypress", onKey);
  });
}

export async function promptConfirm(question: string, defaultYes = true): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return defaultYes;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const suffix = defaultYes ? "[Y/n]" : "[y/N]";
  return new Promise((resolve) => {
    rl.question(`${question} ${suffix} `, (ans) => {
      rl.close();
      const trimmed = ans.trim().toLowerCase();
      if (!trimmed) resolve(defaultYes);
      else resolve(trimmed === "y" || trimmed === "yes");
    });
  });
}
