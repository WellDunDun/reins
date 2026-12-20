import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const roots = [".claude/projects", ".codex/sessions", ".codex/archived_sessions"];
const capacity = 64 * 1024 ** 2;
type Entry = { path: string; stamp: string; size: number; sha: string; parts: [string, number, number][] };
type Manifest = { target: string; files: Entry[]; stored: number; archive: string };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("validation failed");
}
function canonical(path: string): string {
  const p = resolve(path);
  if (fs.existsSync(p)) return fs.realpathSync(p);
  check(!fs.lstatSync(p, { throwIfNoEntry: false }));
  return join(canonical(dirname(p)), basename(p));
}
function run(cmd: string, args: string[], input?: Buffer) {
  const env = { ...process.env };
  Reflect.deleteProperty(env, "REINS_BACKUP_PASSWORD");
  const result = spawnSync(cmd, args, { input, env, maxBuffer: capacity * 2 });
  check(result.status === 0);
  return result.stdout;
}
function key(salt: Buffer) {
  const password = process.env.REINS_BACKUP_PASSWORD;
  check(password && password.length >= 16);
  return scryptSync(password, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 ** 2 });
}
function seal(data: Buffer, k: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  return Buffer.concat([iv, c.update(run("zstd", ["-q", "-3", "-c"], data)), c.final(), c.getAuthTag()]);
}
function open(data: Buffer, k: Buffer) {
  const c = createDecipheriv("aes-256-gcm", k, data.subarray(0, 12));
  c.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([c.update(data.subarray(12, -16)), c.final()]);
  return run("zstd", ["-qdc"], plain);
}
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join("/");
function read(path: string, consume: (chunk: Buffer) => void, expected?: string) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    check(before.isFile() && (!expected || expected === stamp(before)));
    const hash = createHash("sha256");
    const buf = Buffer.alloc(1024 ** 2);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      check(total <= before.size);
      const chunk = buf.subarray(0, n);
      hash.update(chunk);
      consume(chunk);
    }
    check(total === before.size && stamp(fs.lstatSync(path)) === stamp(before));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}
export function backup(args: string[], home = homedir()) {
  const { values: v } = parseArgs({
    args,
    options: {
      apply: { type: "boolean" },
      "dry-run": { type: "boolean" },
      target: { type: "string" },
      bucket: { type: "string" },
      dest: { type: "string" },
      restore: { type: "string" },
    },
  });
  check(!(v.apply && v["dry-run"]));
  const dest = v.dest && canonical(v.dest);
  function safe(p: string) {
    for (const folder of [".claude", ".codex", ".reins"]) {
      const root = canonical(join(home, folder));
      check(p !== root && !p.startsWith(`${root}/`));
    }
  }
  if (dest) safe(dest);
  const remote = v.target === "r2";
  if (remote) check(v.bucket && /^[a-z0-9][a-z0-9-]+$/.test(v.bucket) && process.env.CLOUDFLARE_ACCOUNT_ID);
  else check(!v.bucket && (!v.target || v.target === "dir"));
  function transfer(action: "get" | "put", name: string, data?: Buffer) {
    check(/^[a-f0-9-]{36}\.(pack|snapshot)$/.test(name));
    const temp = fs.mkdtempSync(join(tmpdir(), "reins-"));
    const file = join(temp, "object");
    try {
      if (data) fs.writeFileSync(file, data, { mode: 0o600 });
      run("wrangler", ["r2", "object", action, `${v.bucket}/${name}`, "--remote", "--file", file]);
      if (!data) return fs.readFileSync(file);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  if (v.restore) {
    check(v.apply && dest && !fs.existsSync(dest));
    const get = (name: string) => (remote ? transfer("get", name)! : fs.readFileSync(join(dirname(v.restore!), name)));
    const blob = remote ? get(v.restore) : fs.readFileSync(v.restore);
    const k = key(blob.subarray(0, 16));
    const m: Manifest = JSON.parse(open(blob.subarray(16), k).toString());
    fs.mkdirSync(dest, { mode: 0o700 });
    let last = "";
    let pack = Buffer.alloc(0) as Buffer;
    for (const f of m.files) {
      check(
        roots.some((r) => f.path.startsWith(`${r}/`)) && f.path.split("/").every((x) => x && x !== "." && x !== ".."),
      );
      const path = join(dest, f.path);
      fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(path, "wx", 0o600);
      try {
        for (const [id, start, len] of f.parts) {
          check(/^[a-f0-9-]{36}\.pack$/.test(id));
          if (id !== last) {
            pack = open(get(id), k);
            last = id;
          }
          fs.writeFileSync(fd, pack.subarray(start, start + len));
        }
      } finally {
        fs.closeSync(fd);
      }
      check(fs.statSync(path).size === f.size && read(path, () => {}) === f.sha);
    }
    return { verified: m.files.length };
  }
  check(!remote || !dest);
  if (v.apply) check(remote || (v.target === "dir" && dest));
  const state = join(home, ".reins");
  const manifest = join(state, "backup-manifest.json");
  const cache = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : null;
  const target = remote ? `r2/${process.env.CLOUDFLARE_ACCOUNT_ID}/${v.bucket}` : dest || cache?.target || "";
  const prior = cache?.target === target ? cache : null;
  const previous = new Map<string, Entry>((prior?.files || []).map((f: Entry) => [f.path, f]));
  const cutoff = Date.now() - 600000;
  let recent = 0;
  let bytes = 0;
  let estimate = 0;
  const changed: Entry[] = [];
  function scan(path: string, ratio: number) {
    const s = fs.lstatSync(join(home, path));
    if (s.isDirectory()) {
      for (const name of fs.readdirSync(join(home, path))) scan(join(path, name), ratio);
    } else if (s.isFile()) {
      if (s.mtimeMs >= cutoff) {
        recent++;
        return;
      }
      if (previous.get(path)?.stamp === stamp(s)) return;
      changed.push({ path, size: s.size, stamp: stamp(s), sha: "", parts: [] });
      bytes += s.size;
      estimate += s.size * ratio;
    }
  }
  roots.forEach((r, i) => {
    if (fs.existsSync(join(home, r))) scan(r, [0.24, 0.897, 0.698][i]);
  });
  const projectedGB = ((prior?.stored || 0) + estimate) / 1e9;
  const report = {
    changed: changed.length,
    recent,
    bytes,
    estimatedBytes: Math.round(estimate),
    projectedGB,
    monthlyUSDWithFullR2Allowance: Math.max(0, Math.ceil(projectedGB) - 10) * 0.015,
    monthlyUSDWithoutAllowance: Math.ceil(projectedGB) * 0.015,
  };
  if (!v.apply) return report;
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const lock = `${manifest}.lock`;
  fs.mkdirSync(lock);
  try {
    check(
      (fs.existsSync(manifest) ? fs.readFileSync(manifest, "utf8") : null) === (cache ? JSON.stringify(cache) : null),
    );
    const salt = prior ? Buffer.from(prior.salt, "hex") : randomBytes(16);
    const k = key(salt);
    if (prior) {
      const original = open(Buffer.from(prior.encrypted, "base64"), k);
      const { salt, encrypted, ...metadata } = prior;
      check(original.toString() === JSON.stringify(metadata));
      if (dest) {
        for (const id of new Set([...previous.values()].flatMap((f) => f.parts.map((p) => p[0]))))
          check(fs.lstatSync(join(dest, id)).isFile());
      }
    }
    if (!changed.length) return { ...report, archive: prior?.archive };
    if (dest) fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    let stored = prior?.stored || 0;
    function put(name: string, data: Buffer) {
      if (remote) transfer("put", name, data);
      else fs.writeFileSync(join(dest!, name), data, { flag: "wx", mode: 0o600 });
      stored += data.length;
    }
    const buf = Buffer.alloc(capacity);
    let used = 0;
    let id = `${randomUUID()}.pack`;
    function flush() {
      if (used) put(id, seal(buf.subarray(0, used), k));
      used = 0;
      id = `${randomUUID()}.pack`;
    }
    for (const f of changed) {
      f.sha = read(
        join(home, f.path),
        (input) => {
          let chunk = input;
          while (chunk.length) {
            const n = chunk.copy(buf, used);
            f.parts.push([id, used, n]);
            used += n;
            chunk = chunk.subarray(n);
            if (used === capacity) flush();
          }
        },
        f.stamp,
      );
      previous.delete(f.path);
      previous.set(f.path, f);
    }
    flush();
    const m: Manifest = { target, files: [...previous.values()], stored, archive: `${randomUUID()}.snapshot` };
    const encrypted = seal(Buffer.from(JSON.stringify(m)), k);
    put(m.archive, Buffer.concat([salt, encrypted]));
    const temp = join(lock, "manifest");
    fs.writeFileSync(
      temp,
      JSON.stringify({ ...m, salt: salt.toString("hex"), encrypted: encrypted.toString("base64") }),
      { mode: 0o600 },
    );
    fs.renameSync(temp, manifest);
    return { ...report, archive: m.archive, stored };
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(backup(process.argv.slice(2))));
  } catch {
    console.error(
      "Backup or restore failed. Check arguments, password, storage, lock and archive integrity. Treat partial restores as unverified.",
    );
    process.exitCode = 1;
  }
}
