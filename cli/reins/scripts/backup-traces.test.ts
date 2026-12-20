import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "./backup-traces";

test("only closed files, incremental snapshots, authenticated restore", () => {
  const home = fs.mkdtempSync(join(tmpdir(), "backup-test-"));
  const old = process.env.REINS_BACKUP_PASSWORD;
  try {
    const dest = join(home, "backup");
    const rel = ".codex/sessions";
    const root = join(home, rel);
    fs.mkdirSync(root, { recursive: true });
    const save = (name: string, data: Buffer) => {
      const path = join(root, name);
      fs.writeFileSync(path, data);
      fs.utimesSync(path, 1, 1);
    };
    const a = randomBytes(4000);
    const b = randomBytes(65 * 1024 ** 2);
    save("a", a);
    save("b", b);
    fs.writeFileSync(join(root, "recent"), "synthetic");
    fs.symlinkSync(join(root, "a"), join(root, "link"));
    const args = ["--target", "dir", "--dest", dest];
    expect(backup(args, home)).toMatchObject({ changed: 2, recent: 1, bytes: a.length + b.length });
    expect(fs.existsSync(dest)).toBeFalse();
    expect(fs.existsSync(join(home, ".reins"))).toBeFalse();
    process.env.REINS_BACKUP_PASSWORD = randomBytes(32).toString("hex");
    const apply = () => backup([...args, "--apply"], home) as { archive: string };
    const first = apply();
    expect(backup([...args, "--dry-run"], home)).toMatchObject({ changed: 0 });
    expect(apply().archive).toBe(first.archive);
    const next = randomBytes(111);
    save("a", next);
    expect(backup(args, home)).toMatchObject({ changed: 1, bytes: 111 });
    const second = apply();
    const restore = (archive: string, out: string) =>
      backup(["--restore", join(dest, archive), "--dest", join(home, out), "--apply"], home);
    for (const [archive, out, expected] of [
      [first.archive, "one", a],
      [second.archive, "two", next],
    ] as const) {
      expect(restore(archive, out)).toEqual({ verified: 2 });
      expect(fs.readFileSync(join(home, out, rel, "a")).equals(expected)).toBeTrue();
      expect(fs.readFileSync(join(home, out, rel, "b")).equals(b)).toBeTrue();
      expect(fs.readdirSync(join(home, out, rel)).sort()).toEqual(["a", "b"]);
    }
    expect(() => restore(first.archive, "one")).toThrow();
    expect(() => restore(first.archive, ".codex/output")).toThrow();
    for (const file of fs.readdirSync(dest).filter((x) => x.endsWith(".pack")))
      fs.appendFileSync(join(dest, file), "x");
    expect(() => restore(second.archive, "broken")).toThrow();
    process.env.REINS_BACKUP_PASSWORD += "x";
    expect(() => restore(first.archive, "wrong")).toThrow();
    expect(() => apply()).toThrow();
  } finally {
    if (old === undefined) Reflect.deleteProperty(process.env, "REINS_BACKUP_PASSWORD");
    else process.env.REINS_BACKUP_PASSWORD = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("R2 uses explicit remote operations with ciphertext only", () => {
  const home = fs.mkdtempSync(join(tmpdir(), "mock-backup-"));
  const keys = ["PATH", "CLOUDFLARE_ACCOUNT_ID", "REINS_BACKUP_PASSWORD"];
  const old = keys.map((key) => process.env[key]);
  try {
    const root = join(home, ".claude/projects");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(join(home, "bucket"));
    const path = join(root, "fixture");
    fs.writeFileSync(path, "synthetic fixture");
    fs.utimesSync(path, 1, 1);
    fs.writeFileSync(
      join(home, "wrangler"),
      `#!/bin/sh
set -eu
test "$1 $2 $5 $6" = "r2 object --remote --file"
test -z "\${REINS_BACKUP_PASSWORD-}"
cd "$(dirname "$0")"
case "$3" in
put) ! grep -q 'synthetic fixture' "$7" || exit 1; cp "$7" "$4";;
get) cp "$4" "$7";;
*) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${home}:/usr/bin:/bin:/opt/homebrew/bin`;
    process.env.CLOUDFLARE_ACCOUNT_ID = "synthetic";
    process.env.REINS_BACKUP_PASSWORD = randomBytes(32).toString("hex");
    const args = ["--target", "r2", "--bucket", "bucket", "--apply"];
    const { archive } = backup(args, home) as { archive: string };
    expect(backup([...args, "--restore", archive, "--dest", join(home, "restored")], home)).toEqual({ verified: 1 });
  } finally {
    keys.forEach((key, i) => {
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
