import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isContainedInRoot } from "../checks/instructions";
import { draftReflectiveCandidates } from "../propose/propose";
import type { ProposalCase, ProposalOptions } from "../propose/propose";
import { extractReplayCases, loadReplayCases } from "../replay/cases";
import { loadMatchedTraces } from "./traces";
import type { TracesOptions } from "./traces";

export interface ProposeOptions extends Pick<TracesOptions, "path" | "traceDir" | "cachePath" | "limit" | "harness">,
  Pick<ProposalOptions, "agent" | "model" | "effort" | "seed" | "execute" | "confirmSend" | "transport"> {
  target?: ProposalOptions["target"];
  file?: string;
  candidates?: number;
  cases?: ReadonlyArray<ProposalCase>;
}

function proposalSource(root: string, file: string) {
  const path = resolve(root, file);
  if (isAbsolute(file) || file.split(sep).includes("..") || path === root || !isContainedInRoot(root, path)) {
    throw new Error("Expected a relative --file inside the repository without traversal");
  }
  const realRoot = realpathSync(root);
  const actual = realpathSync(path);
  if (!isContainedInRoot(realRoot, actual) || actual !== resolve(realRoot, relative(root, path)) || !lstatSync(path).isFile()) {
    throw new Error("Expected a regular proposal file inside the repository without symlinks");
  }
  const bytes = readFileSync(actual);
  const content = bytes.toString("utf8");
  if (!Buffer.from(content).equals(bytes)) {throw new Error("Expected a UTF-8 proposal target");}
  return content;
}

function proposalCases(root: string, options: ProposeOptions) {
  if (options.cases !== undefined) {return options.cases;}
  const saved = loadReplayCases(join(root, ".reins", "cases"));
  const cases = saved.length ? saved : extractReplayCases(
    loadMatchedTraces({ ...options, path: root, perHarness: true }).matched, { targetDir: root },
  );
  // A recurring lint failure generates both a fixture and a recovery for the
  // same diagnostic. Represent it once so it cannot appear on both sides.
  const rules = new Set(cases.filter((item) => item.kind === "lint-fixture").map((item) => item.failure_signature));
  return cases.filter((item) => item.kind !== "recovery-regression" || !rules.has(item.failure_signature));
}

export async function runPropose(options: ProposeOptions) {
  const root = resolve(options.path);
  const target = options.target ?? "agents_md";
  const file = options.file ?? (target === "agents_md" ? "AGENTS.md" : undefined);
  if (!file) {throw new Error(`Missing --file for ${target}`);}
  const originalContent = proposalSource(root, file);
  const result = await draftReflectiveCandidates({
    ...options, target, originalContent, cases: proposalCases(root, options), candidateCount: options.candidates,
    execute: options.execute === true, confirmSend: options.confirmSend === true,
  });
  return { command: "propose", schema_version: "1.0", file, ...result };
}
