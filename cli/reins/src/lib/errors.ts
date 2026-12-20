import { Data } from "effect";

export class DirectoryNotFoundError extends Data.TaggedError("DirectoryNotFoundError")<{
  readonly path: string;
}> {
  override get message(): string {
    return `Directory does not exist: ${this.path}`;
  }
}

export class PrivacyGateError extends Data.TaggedError("PrivacyGateError")<{
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export class MissingApiKeyError extends Data.TaggedError("MissingApiKeyError")<{
  readonly envVar: string;
}> {
  override get message(): string {
    return `Missing ${this.envVar} environment variable for '--deep' analysis.`;
  }
}

export class ExternalApiError extends Data.TaggedError("ExternalApiError")<{
  readonly status: number;
  readonly detail: string;
  readonly retryable: boolean;
}> {
  override get message(): string {
    return `OpenRouter Decisions HTTP ${this.status}${this.detail ? `: ${this.detail}` : ""}`;
  }
}

export class ResponseDecodeError extends Data.TaggedError("ResponseDecodeError")<{
  readonly detail: string;
}> {
  override get message(): string {
    return `Invalid external API response: ${this.detail}`;
  }
}

export class FileIoError extends Data.TaggedError("FileIoError")<{
  readonly path: string;
  readonly operation: string;
  readonly detail: string;
}> {
  override get message(): string {
    return `Failed to ${this.operation} ${this.path}: ${this.detail}`;
  }
}

export type ReinsError =
  | DirectoryNotFoundError
  | PrivacyGateError
  | MissingApiKeyError
  | ExternalApiError
  | ResponseDecodeError
  | FileIoError;
