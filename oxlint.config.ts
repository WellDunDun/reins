import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "cli/reins/dist/**", "cli/reins/bin/**"],
  overrides: [
    {
      // CLI commands, pilot, and offline benchmark scripts intentionally emit JSON/Markdown to stdout/stderr.
      files: [
        "cli/reins/src/index.ts",
        "cli/reins/src/lib/commands/**/*.ts",
        "cli/reins/scripts/**/*.ts",
        "cli/reins/pilot/**/*.ts",
      ],
      rules: {
        "no-console": "off",
      },
    },
  ],
});
