#!/usr/bin/env node

const { existsSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const bundledEntry = join(__dirname, "..", "dist", "index.mjs");
const sourceEntry = join(__dirname, "..", "src", "index.ts");

// Prefer the pre-bundled ESM entrypoint so `npx reins-cli` runs natively on Node 22+ and Bun with zero tsx cold start.
if (existsSync(bundledEntry)) {
  import(pathToFileURL(bundledEntry).href).catch((err) => {
    console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
} else {
  const runners = [
    ["bun", [sourceEntry, ...process.argv.slice(2)]],
    ["npx", ["tsx", sourceEntry, ...process.argv.slice(2)]],
  ];

  for (const [cmd, args] of runners) {
    try {
      execFileSync(cmd, args, { stdio: "inherit" });
      process.exit(0);
    } catch (e) {
      if (e && typeof e === "object" && "status" in e && e.status !== undefined) {
        process.exit(e.status);
      }
    }
  }

  console.error(
    JSON.stringify({
      error: "No TypeScript runtime found. Run 'bun run build' or install bun (https://bun.sh).",
    }),
  );
  process.exit(1);
}
