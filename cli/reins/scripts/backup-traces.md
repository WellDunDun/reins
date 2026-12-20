# Trace snapshots

Run from cli/reins with Bun and zstd on PATH. The default scan only reads metadata. It covers regular files in Claude projects and both Codex session trees, excluding symlinks and files modified within ten minutes. It compares file identity, size, mtime and ctime. Quiet files can still be open. A change detected during reading aborts the snapshot.

```zsh
bun scripts/backup-traces.ts --dry-run
# For writes, use a long random password saved separately in a password manager.
read -rs 'REINS_BACKUP_PASSWORD?Backup password (16+ characters) '
export REINS_BACKUP_PASSWORD
```

Choose one existing destination. Review the estimate, then repeat the chosen backup command with --apply. For R2, set CLOUDFLARE_ACCOUNT_ID to the intended account and use authenticated Wrangler. For a mounted drive verify it is mounted first.

```zsh
bun scripts/backup-traces.ts --target dir --dest "$HOME/Library/Mobile Documents/com~apple~CloudDocs/TraceBackup"
bun scripts/backup-traces.ts --target r2 --bucket "$BUCKET"
```

Keep the returned archive name and every pack. Restore into a new directory with an existing parent. Replace the snapshot placeholder with the returned name. Keep the password available until finished.

```zsh
bun scripts/backup-traces.ts --restore "$HOME/Library/Mobile Documents/com~apple~CloudDocs/TraceBackup/NAME.snapshot" --dest "$HOME/restored-traces" --apply
bun scripts/backup-traces.ts --target r2 --bucket "$BUCKET" --restore NAME.snapshot --dest "$HOME/restored-traces" --apply
unset REINS_BACKUP_PASSWORD
```

Each snapshot contains a full encrypted index. Packs contain up to 64 MiB of input compressed with zstd level 3. Both use AES-256-GCM with random nonces and a scrypt-derived key. Verify the returned file count after restore. Failed restores can leave partial plaintext. Use a private local destination and never merge directly into live traces.

The mode-0600 local cache at ~/.reins/backup-manifest.json includes plaintext paths, sizes and checksums. It tracks one target. Switching targets starts a full backup. Old snapshots and deleted source files are retained. A changed file is backed up in full. No pruning or remote existence checks are performed. Failed runs may leave unreferenced objects. After a crash remove the adjacent .lock directory only after confirming no backup is running. Test restores periodically, including after cloud sync completes.

Estimates use sampled ratios from December 2026, decimal GB, and $0.015/GB-month, excluding snapshot overhead, interrupted uploads, other usage and operations. They are not billing data. Allow room for growth and a full restore.
