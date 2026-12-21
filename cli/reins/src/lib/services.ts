import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Context, Effect, Layer, Schedule, Schema } from "effect";
import { runFix } from "./commands/fix";
import { runInterventions } from "./commands/interventions";
import { runPropose } from "./commands/propose";
import type { ProposeOptions } from "./commands/propose";
import { runProof } from "./commands/prove";
import { runReplay } from "./commands/replay";
import { exportHarborTasks, runHarborAb } from "./replay/harbor";
import type { HarborAbOptions, HarborExportOptions } from "./replay/harbor";
import { buildDoctorReport } from './commands/doctor';
import { scaffoldRepo } from './commands/init';
import type { InitOptions, InitResult } from './commands/init';
import { buildRecallReport } from './commands/recall';
import type { RecallOptions, RecallReport } from './commands/recall';
import { buildVisualReport, buildVisualReportAsync } from "./commands/report";
import type { ReportOptions } from "./commands/report";
import { collectTracesReport, collectTracesReportAsync } from './commands/traces';
import type { TracesOptions } from './commands/traces';
import { PrivacyGateError, MissingApiKeyError, DirectoryNotFoundError, ExternalApiError, FileIoError, ResponseDecodeError } from './errors';
import type { ReinsError } from './errors';
import { RavenDecisionResponseSchema } from './schemas';
import type { RavenDecisionResponse } from './schemas';
import { loadTraceCache, syncTraceIndex } from './traces/index-store';
import type { SyncTraceOptions } from './traces/index-store';
import type { DeepStateMessage } from "./traces/scrub";
import type { TraceEpisode, TracesReport } from "./types";

const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/v1/decisions";
const decodeRavenResponse = Schema.decodeUnknownEffect(RavenDecisionResponseSchema);

export type DeepFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RavenDecisionCallInput {
  readonly model: string;
  readonly apiKey: string;
  readonly state: ReadonlyArray<DeepStateMessage>;
  readonly questions: object;
}

export class RavenClient extends Context.Service<
  RavenClient,
  {
    readonly decide: (
      input: RavenDecisionCallInput,
    ) => Effect.Effect<{ readonly data: RavenDecisionResponse; readonly latencyMs: number }, ExternalApiError | ResponseDecodeError>;
  }
>()("@reins/RavenClient") {
  static makeLayer(fetchFn: DeepFetchFn = fetch): Layer.Layer<RavenClient> {
    return Layer.succeed(RavenClient, {
      decide: Effect.fn("RavenClient.decide")(function* (input: RavenDecisionCallInput) {
        const singleAttempt = Effect.gen(function* () {
          const startedAt = performance.now();
          const response = yield* Effect.tryPromise({
            try: () =>
              fetchFn(OPENROUTER_DECISIONS_URL, {
                method: "POST",
                redirect: "error",
                headers: {
                  Authorization: `Bearer ${input.apiKey}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  model: input.model,
                  state: input.state,
                  questions: input.questions,
                }),
                signal: AbortSignal.timeout(60_000),
              }),
            catch: (error) =>
              new ExternalApiError({
                status: 0,
                detail: error instanceof Error ? error.message : String(error),
                retryable: false,
              }),
          });

          if (!response.ok) {
            const detail = yield* Effect.tryPromise({
              try: () => response.text(),
              catch: () => "",
            }).pipe(Effect.orElseSucceed(() => ""));
            return yield* new ExternalApiError({
              status: response.status,
              detail: detail.slice(0, 220),
              retryable: response.status === 429 || response.status >= 500,
            });
          }

          const rawJson = yield* Effect.tryPromise({
            try: () => response.json(),
            catch: (error) =>
              new ResponseDecodeError({
                detail: error instanceof Error ? error.message : String(error),
              }),
          });

          const data = yield* decodeRavenResponse(rawJson).pipe(
            Effect.mapError((error) => new ResponseDecodeError({ detail: String(error) })),
          );

          return {
            data,
            latencyMs: Math.round(performance.now() - startedAt),
          };
        });

        return yield* singleAttempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1500 millis"),
            times: 2,
            while: (error) => error._tag === "ExternalApiError" && error.retryable,
          }),
        );
      }),
    });
  }

  static readonly layer: Layer.Layer<RavenClient> = RavenClient.makeLayer(fetch);
}

export class TraceStore extends Context.Service<
  TraceStore,
  {
    readonly sync: (
      options?: SyncTraceOptions,
    ) => Effect.Effect<{ readonly episodes: Array<TraceEpisode>; readonly scanned: number; readonly newlyIndexed: number }>;
    readonly loadCached: (cachePath?: string) => Effect.Effect<Array<TraceEpisode>>;
  }
>()("@reins/TraceStore") {
  static readonly layer: Layer.Layer<TraceStore> = Layer.succeed(TraceStore, {
    sync: Effect.fn("TraceStore.sync")(function* (options?: SyncTraceOptions) {
      return yield* Effect.sync(() => syncTraceIndex(options));
    }),
    loadCached: Effect.fn("TraceStore.loadCached")(function* (cachePath?: string) {
      return yield* Effect.sync(() => Object.values(loadTraceCache(cachePath).episodes));
    }),
  });
}

function repoCommand<T extends { path: string }, R>(name: string, run: (options: T) => R) {
  return (options: T) => Effect.try({
    try: () => {
      const path = resolve(options.path);
      if (!existsSync(path)) {throw new DirectoryNotFoundError({ path });}
      return run(options);
    },
    catch: (error) => error instanceof DirectoryNotFoundError ? error : new FileIoError({
      path: options.path, operation: name, detail: error instanceof Error ? error.message : String(error),
    }),
  });
}

const commands = {
  propose: (options: ProposeOptions) => Effect.tryPromise({
    try: async () => {
      const path = resolve(options.path);
      if (!existsSync(path)) {throw new DirectoryNotFoundError({ path });}
      return runPropose(options);
    },
    catch: (error) => error instanceof DirectoryNotFoundError ? error : new FileIoError({
      path: options.path, operation: "draft proposals for", detail: error instanceof Error ? error.message : String(error),
    }),
  }),
  prove: repoCommand("prove", runProof),
  fix: repoCommand("fix", runFix),
  interventions: repoCommand("manage interventions in", runInterventions),
  replay: repoCommand("replay", runReplay),
  harborExport: repoCommand("export Harbor tasks for", (opts: Omit<HarborExportOptions, "targetDir"> & { path: string }) =>
    exportHarborTasks({ ...opts, targetDir: opts.path }),
  ),
  harborAb: repoCommand("run Harbor A/B replay in", (opts: Omit<HarborAbOptions, "targetDir"> & { path: string }) =>
    runHarborAb({ ...opts, targetDir: opts.path }),
  ),
  doctor: repoCommand("check", buildDoctorReport),
};

export class HarnessEngine extends Context.Service<
  HarnessEngine,
  typeof commands & {
    readonly init: (options: InitOptions) => Effect.Effect<InitResult, DirectoryNotFoundError | FileIoError>;
    readonly recall: (options: RecallOptions) => Effect.Effect<RecallReport>;
    readonly report: (options: ReportOptions) => Effect.Effect<ReturnType<typeof buildVisualReport>, ReinsError>;
    readonly traces: (options: TracesOptions) => Effect.Effect<TracesReport, ReinsError>;
    readonly writeOutput: (filePath: string, content: string) => Effect.Effect<string, FileIoError>;
  }
>()("@reins/HarnessEngine") {
  static readonly layer: Layer.Layer<HarnessEngine> = Layer.succeed(HarnessEngine, {
    ...commands,
    init: Effect.fn("HarnessEngine.init")(function* (options: InitOptions) {
      const targetDir = resolve(options.path);
      if (!existsSync(targetDir)) {
        return yield* new DirectoryNotFoundError({ path: targetDir });
      }
      return yield* Effect.try({
        try: () => scaffoldRepo(options),
        catch: (error) =>
          new FileIoError({
            path: targetDir,
            operation: "scaffold",
            detail: error instanceof Error ? error.message : String(error),
          }),
      });
    }),
    recall: Effect.fn("HarnessEngine.recall")(function* (options: RecallOptions) {
      return yield* Effect.sync(() => buildRecallReport(options));
    }),
    report: Effect.fn("HarnessEngine.report")(function* (options: ReportOptions) {
      const targetDir = resolve(options.path);
      if (!options.all && !existsSync(targetDir)) {
        return yield* new DirectoryNotFoundError({ path: targetDir });
      }
      if (!options.deep || options.noTraces) {
        return yield* Effect.try({
          try: () => buildVisualReport(options),
          catch: (error) =>
            new FileIoError({
              path: targetDir,
              operation: "build visual report for",
              detail: error instanceof Error ? error.message : String(error),
            }),
        });
      }
      return yield* Effect.tryPromise({
        try: () => buildVisualReportAsync(options),
        catch: (error) => {
          if (
            error instanceof DirectoryNotFoundError ||
            error instanceof ExternalApiError ||
            error instanceof ResponseDecodeError ||
            error instanceof FileIoError ||
            error instanceof PrivacyGateError ||
            error instanceof MissingApiKeyError
          ) {
            return error;
          }
          return new ExternalApiError({
            status: 0,
            detail: error instanceof Error ? error.message : String(error),
            retryable: false,
          });
        },
      });
    }),
    traces: Effect.fn("HarnessEngine.traces")(function* (options: TracesOptions) {
      const targetDir = resolve(options.path);
      if (!options.all && !existsSync(targetDir)) {
        return yield* new DirectoryNotFoundError({ path: targetDir });
      }
      if (!options.deep) {
        return yield* Effect.try({
          try: () => collectTracesReport(options),
          catch: (error) =>
            new FileIoError({
              path: targetDir,
              operation: "read traces in",
              detail: error instanceof Error ? error.message : String(error),
            }),
        });
      }
      return yield* Effect.tryPromise({
        try: () => collectTracesReportAsync(options),
        catch: (error) => {
          if (
            error instanceof DirectoryNotFoundError ||
            error instanceof ExternalApiError ||
            error instanceof ResponseDecodeError ||
            error instanceof FileIoError
          ) {
            return error;
          }
          if (error instanceof PrivacyGateError || error instanceof MissingApiKeyError) {return error;}
          return new ExternalApiError({
            status: 0,
            detail: error instanceof Error ? error.message : String(error),
            retryable: false,
          });
        },
      });
    }),
    writeOutput: Effect.fn("HarnessEngine.writeOutput")(function* (filePath: string, content: string) {
      const outPath = resolve(filePath);
      return yield* Effect.try({
        try: () => {
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, content, "utf8");
          return outPath;
        },
        catch: (error) =>
          new FileIoError({
            path: outPath,
            operation: "write",
            detail: error instanceof Error ? error.message : String(error),
          }),
      });
    }),
  });
}

export const ReinsLiveLayer = Layer.mergeAll(TraceStore.layer, RavenClient.layer, HarnessEngine.layer);
