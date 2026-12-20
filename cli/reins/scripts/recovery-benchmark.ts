import { rankRecoveries } from "../src/lib/traces/analyzer";
import { findVerifiedRecovery } from "../src/lib/traces/parser";
type Step = string | [string, string];
const read: Step = ["Read", "a.ts"];
const edit: Step = ["Edit", "a.ts"];
const patch = (file: string, line: string): Step => [
  "apply_patch",
  `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+${line}\n*** End Patch`,
];
const js = (code: string): Step => ["mcp__node_repl__js", code];
const cases: [boolean, ...Step[]][] = [
  [true, "npm test", read, edit, "npm test"],
  [true, "pytest", "cat a.ts", patch("a.ts", "new"), "pytest"],
  [true, "bun test", ...Array<Step>(9).fill(read), edit, "bun test"],
  [true, "npm test", "npm run build", "npm test"],
  [true, "pytest", "npm run build", "pytest"],
  [true, "cargo test", "cargo build", "cargo test"],
  [true, "npm test", "npm install", "npm test"],
  [true, "pytest --bad", "pytest -q"],
  [true, "npm run test --bad", "npm run test -- --verbose"],
  [true, "python check.py bad", "python check.py good"],
  [true, "tsc --project old", "tsc --project new"],
  [true, js("await page.click(old)"), js("await page.snapshot()"), js("await page.click(newSelector)")],
  [true, js("parse(data)"), read, js("parse(clean(data))")],
  [true, patch("a.ts", "bad"), read, patch("a.ts", "good")],
  [true, "go test ./...", edit, "go test ./..."],
  [false, "npm test", "npm run build"],
  [false, "npm test", "npm run lint"],
  [false, "pytest", "echo ok"],
  [false, "bun test", "bun run check", "bun test"],
  [false, "python check.py", "python unrelated.py"],
  [false, "cargo test", "cargo fmt"],
  [false, "npm test", ["wait", "123"], ["write_stdin", '{"chars":""}']],
  [false, "npm test", read, edit],
  [false, "pytest"],
  [false, "pytest", "pytest"],
  [false, "npm test", "git status", "npm test"],
  [false, patch("a.ts", "bad"), read, patch("b.ts", "good")],
  [false, js("await page.click(old)"), js("await page.snapshot()")],
  [false, "npm test", "npm install"],
  [false, "npm test", "npm test --help"],
];
function match(steps: Step[]) {
  return findVerifiedRecovery(
    steps.map((s, seq) => ({
      seq,
      callId: String(seq),
      timestamp: "",
      toolName: typeof s === "string" ? "Bash" : s[0],
      inputText: typeof s === "string" ? s : s[1],
      outputText: seq ? "ok" : "Error: missing dependency",
      status: seq ? "succeeded" : "failed",
    })),
    0,
    "Error: missing dependency",
  );
}
let tp = 0;
let fp = 0;
let fn = 0;
for (const [expected, ...steps] of cases) {
  const hit = match(steps);
  // A diagnostic or prerequisite alone is not the successful retry.
  const last = steps.at(-1)!;
  const correct = hit?.inputText.endsWith(typeof last === "string" ? last : last[1]);
  if (expected && correct) tp++;
  else {
    if (expected) fn++;
    if (hit) fp++;
  }
}
const fixes = ["npm run build", "npm install"].map((step, i) => ({
  session_id: String(i),
  arc_id: String(i),
  project: "repo",
  harness: "claude" as const,
  timestamp: new Date(i * 86400000).toISOString(),
  failed_tool: "Bash",
  failed_input: "npm test",
  error_signature: "Error: missing dependency",
  recovery_tool: "Bash",
  recovery_input: match(["npm test", step, "npm test"])?.inputText ?? step,
  recovery_outcome: "ok",
}));
if (rankRecoveries(fixes).some((r) => r.evidence_state === "verified")) fp++;
console.log({
  cases: cases.length + 1,
  tp,
  fp,
  fn,
  precision: tp / (tp + fp),
  recall: tp / (tp + fn),
  f1: (2 * tp) / (2 * tp + fp + fn),
});
