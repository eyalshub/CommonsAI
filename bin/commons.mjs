#!/usr/bin/env node
// In a checkout the TypeScript runs directly; the npm package ships only the compiled dist/, since Node strips no types under node_modules.
import { existsSync } from "node:fs";

const src = new URL("../src/cli.ts", import.meta.url);
await import(existsSync(src) ? src : new URL("../dist/cli.js", import.meta.url));
