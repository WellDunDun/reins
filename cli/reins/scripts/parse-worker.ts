import { type SteeringConfig, type TraceFileEntry, parseTraceFile } from "../src/lib/traces/parser";

type Batch = { files: TraceFileEntry[]; config: SteeringConfig };
self.onmessage = ({ data }: MessageEvent<Batch>) =>
  self.postMessage(data.files.map((f) => parseTraceFile(f, true, data.config)));
