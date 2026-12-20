import type { sessionSignals } from "../src/lib/traces/signals";
export type Row = {
  session_id: string;
  tasks?: { node_ids: string[] }[];
  messages: {
    node_id?: string;
    role: string;
    content: string | null;
    tool_call_id: string;
    tool_calls?: { id: string; name: string; arguments: string }[];
  }[];
  alignment: { signal: string; subclass: string }[];
  outcomes: { signal: string; score: number; label: string; node_id: string }[];
};
// The public export may cut JSON in the middle of a string. Decode the
// available prefix without treating envelope metadata as file contents.
function field(raw: string, key: string) {
  const value = raw.match(new RegExp(`(?:^\\{|, )"${key}":\\s*"((?:[^"\\\\]|\\\\.)*)`))?.[1];
  if (value === undefined) return;
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return;
  }
}
export function decodeSession(messages: Row["messages"]) {
  const events: Parameters<typeof sessionSignals>[0] = [];
  const answers: { seq: number; text: string }[] = [];
  const users: typeof answers = [];
  const outputs = new Map(messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content ?? ""]));
  const nodes = new Map<number, string>();
  let seq = 0;
  for (const m of messages) {
    const text = m.content ?? "";
    if (m.role === "user") users.push({ seq: ++seq, text });
    if (m.role === "assistant" && text) answers.push({ seq: ++seq, text });
    for (const t of m.tool_calls ?? []) {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(t.arguments);
      } catch {
        const path = field(t.arguments, "path");
        if (!path || !["write_file", "edit_file"].includes(t.name)) continue;
        args = { path };
      }
      if (!args) continue;
      const output = outputs.get(t.id);
      let body = output;
      let binaryBytes: number | undefined;
      if (output && (t.name === "read_file" || t.name === "bash")) {
        const key = t.name === "bash" ? "stdout" : "content";
        try {
          const envelope = JSON.parse(output);
          // Image envelopes contain metadata and a data key, not file text.
          if (envelope?.kind === "image" || envelope?.mediaType?.startsWith("image/")) {
            binaryBytes = Number.isSafeInteger(envelope.size) && envelope.size >= 0 ? envelope.size : undefined;
            body = undefined;
          } else body = envelope?.[key] ?? output;
        } catch {
          body = field(output, key) ?? output;
        }
      }
      if (m.node_id) nodes.set(seq + 1, m.node_id);
      if (binaryBytes !== undefined && !process.env.ARENA_INCLUDE_BINARY) continue;
      events.push({
        seq: ++seq,
        toolName:
          ({ bash: "Bash", edit_file: "Edit", write_file: "Write" } as Record<string, string>)[t.name] ?? t.name,
        binaryBytes,
        outputText: typeof body === "string" ? body : undefined,
        inputText: String(args.command ?? args.path ?? ""),
        args: { ...args, workdir: args.cwd },
        status:
          output === undefined
            ? "pending"
            : /^(?:error:|traceback|command failed)|exit code[: ]+[1-9]/im.test(output)
              ? "failed"
              : "succeeded",
      });
    }
  }
  return { events, answers, users, nodes };
}
