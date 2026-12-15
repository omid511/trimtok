#!/usr/bin/env node
import { runCtx } from "./ctx/index.js";

const code = await runCtx(process.argv.slice(2));
process.exit(code);
