"""Stream full public Arena messages locally into arena-benchmark.ts via stdin."""
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq

root = Path(sys.argv[1])
with (root / "eval_public.jsonl").open() as source:
    public = {row["session_id"]: row for row in map(json.loads, source)}
columns = ["session_id", "messages", "tasks"]
for batch in pq.ParquetFile(root / "sessions.parquet").iter_batches(8, columns=columns):
    for row in batch.to_pylist():
        original = public.pop(row["session_id"], None)
        if original is None:
            continue
        for message in row["messages"]:
            message["tool_calls"] = [
                {"id": call["id"], **call["function"]}
                for call in message["tool_calls"] or []
            ]
            for key in ("files", "reasoning_content"):
                message.pop(key, None)
        print(json.dumps({**original, **row}, ensure_ascii=False))
if public:
    raise ValueError("Missing public sessions")
