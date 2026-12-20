import { resolve } from "node:path";
import { proveAllRepoRules, proveEnforcementRule } from "../enforcement/proof";
import type { ProofRuleKind } from "../enforcement/proof";

export function runProof(options: { path: string; rule?: ProofRuleKind; trustConfig?: boolean }) {
  const targetDir = resolve(options.path);
  const proofs = options.rule
    ? [proveEnforcementRule({ targetDir, ruleKind: options.rule, trustConfig: options.trustConfig })]
    : proveAllRepoRules(targetDir, { trustConfig: options.trustConfig });
  return { command: "prove", total: proofs.length, proven: proofs.filter((p) => p.proven).length, proofs };
}
