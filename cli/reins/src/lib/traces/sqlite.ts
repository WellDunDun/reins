import { createRequire } from "node:module";
import { asRecord } from "../schemas";
import type { JsonObject } from "../schemas";

export interface ReadonlySqliteStatement {
  all(...params: Array<string | number>): Array<JsonObject>;
  get(...params: Array<string | number>): JsonObject | null | undefined;
}

export interface ReadonlySqliteDatabase {
  prepare(sql: string): ReadonlySqliteStatement;
  close(): void;
}

interface BunSqliteInstance {
  query(sql: string): ReadonlySqliteStatement;
  close(): void;
}

type DynamicCtor = new (...args: Array<never>) => object;

const runtimeRequire = createRequire(import.meta.url);

function isConstructable(value: unknown): value is DynamicCtor {
  return typeof value === "function";
}

function isBunSqliteInstance(value: unknown): value is BunSqliteInstance {
  const rec = asRecord(value);
  return Boolean(rec && typeof rec.query === "function" && typeof rec.close === "function");
}

function isNodeSqliteInstance(value: unknown): value is ReadonlySqliteDatabase {
  const rec = asRecord(value);
  return Boolean(rec && typeof rec.prepare === "function" && typeof rec.close === "function");
}

/**
 * Zero-dependency read-only SQLite opener compatible with both Bun (`bun:sqlite`)
 * and Node >= 22.5 (`node:sqlite`). Uses computed module specifiers so `bun build --target node`
 * leaves both built-in loaders external without bundling errors.
 */
export function openReadonlySqlite(dbPath: string): ReadonlySqliteDatabase | null {
  try {
    if ("Bun" in globalThis) {
      const mod = asRecord(runtimeRequire(`bun:${"sqlite"}`));
      const ctor = mod?.Database;
      if (isConstructable(ctor)) {
        const instance: unknown = Reflect.construct(ctor, [dbPath, { readonly: true, create: false }]);
        if (isBunSqliteInstance(instance)) {
          return {
            prepare: (sql) => instance.query(sql),
            close: () => {
              instance.close();
            },
          };
        }
      }
    }

    const mod = asRecord(runtimeRequire(`node:${"sqlite"}`));
    const ctor = mod?.DatabaseSync;
    if (isConstructable(ctor)) {
      const instance: unknown = Reflect.construct(ctor, [dbPath, { readOnly: true }]);
      if (isNodeSqliteInstance(instance)) {
        return instance;
      }
    }
  } catch {
    return null;
  }
  return null;
}
