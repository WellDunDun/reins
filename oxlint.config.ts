import cloudflare from "@cloudflare/oxlint-config";
import { recommended as effectRecommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare, effectRecommended],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "cli/reins/dist/**", "cli/reins/bin/**"],
  rules: {
    // effect/cli and @effect/platform-node are marked @unstable in Effect v4.2.x (also off in tsconfig.json).
    "effecttsgo/unstable-api-usage": "off",
  },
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
