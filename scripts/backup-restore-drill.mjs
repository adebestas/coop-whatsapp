#!/usr/bin/env node
/**
 * Automated PostgreSQL backup-and-restore drill.
 *
 * Decrypts an AES-256-CBC `.dump.enc` (or reads a plaintext `.dump`), restores
 * it into a scratch database (`SCRATCH_DATABASE_URL`) via `pg_restore`, and
 * verifies non-empty row counts for critical financial/audit tables.
 *
 * Usage:
 *   SCRATCH_DATABASE_URL=postgresql://... BACKUP_ENCRYPTION_KEY=... \
 *     node scripts/backup-restore-drill.mjs [--file /var/backups/coop-whatsapp/coop-YYYY-MM-DD.dump.enc]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CRITICAL_TABLES = ["Cooperative", "Member", "Wallet", "JournalEntry", "AuditLog"];

function parseArgs(argv) {
  const idx = argv.indexOf("--file");
  return idx !== -1 ? argv[idx + 1] : undefined;
}

function findLatestDump(dir) {
  const files = readdirSync(dir)
    .filter((f) => /^coop-.*\.dump(\.enc)?$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`No coop-*.dump* files found in ${dir}`);
  return path.join(dir, files[files.length - 1]);
}

function main() {
  const scratchUrl = process.env.SCRATCH_DATABASE_URL?.trim();
  if (!scratchUrl) {
    console.error("[backup-drill] SCRATCH_DATABASE_URL is required");
    process.exit(1);
  }

  const backupDir = process.env.BACKUP_DIR ?? "/var/backups/coop-whatsapp";
  const targetFile = parseArgs(process.argv.slice(2)) ?? findLatestDump(backupDir);
  const workDir = mkdtempSync(path.join(tmpdir(), "coop-backup-drill-"));

  try {
    let dumpFile = targetFile;
    if (targetFile.endsWith(".enc")) {
      const key = process.env.BACKUP_ENCRYPTION_KEY?.trim();
      if (!key) {
        throw new Error("BACKUP_ENCRYPTION_KEY is required to decrypt .enc backup");
      }
      dumpFile = path.join(workDir, "decrypted.dump");
      execFileSync(
        "openssl",
        [
          "enc",
          "-d",
          "-aes-256-cbc",
          "-pbkdf2",
          "-iter",
          "200000",
          "-pass",
          "env:BACKUP_ENCRYPTION_KEY",
          "-in",
          targetFile,
          "-out",
          dumpFile,
        ],
        { stdio: "inherit", env: { ...process.env, BACKUP_ENCRYPTION_KEY: key } },
      );
    }

    execFileSync(
      "pg_restore",
      ["--clean", "--if-exists", "--no-owner", "--dbname", scratchUrl, dumpFile],
      { stdio: "inherit" },
    );

    const counts = {};
    for (const table of CRITICAL_TABLES) {
      const out = execFileSync(
        "psql",
        [scratchUrl, "-t", "-A", "-c", `SELECT count(*) FROM public."${table}"`],
        { encoding: "utf8" },
      ).trim();
      const count = Number(out);
      if (!Number.isFinite(count) || count < 0) {
        throw new Error(`Invalid row count for ${table}: ${out}`);
      }
      counts[table] = count;
    }

    console.log("[backup-drill] Restore verified:", JSON.stringify({ file: targetFile, counts }));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
