// npm pack/publish only (prepack): compiles src/ to dist/ with the same depth, so every import.meta path still resolves. The repo itself never builds.
import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { createRequire } from "node:module";

rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"], { stdio: "inherit" });
cpSync("src/models/model-prices.json", "dist/models/model-prices.json");
