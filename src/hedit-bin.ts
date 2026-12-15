#!/usr/bin/env node
import { runHedit } from "./hedit/index.js";

const code = await runHedit(process.argv.slice(2));
process.exit(code);
