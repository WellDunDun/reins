# Recall Workflow

Use `reins recall` (or the `reins_recall_fix` MCP tool) when hitting an unfamiliar repo error or checking for prior developer corrections.

## Steps

1. Query with the specific error line or failing command: `reins recall "Cannot find module './mcp-connection.cjs'" --kind fixes`.
2. Prefer hits with `evidence_state: "verified"` and confirm `recovery_outcome` succeeded in a past session.
3. For live agent integration, run `reins mcp` as a local stdio MCP server so agents can call `reins_recall_fix` and `reins_recall_corrections` directly.
