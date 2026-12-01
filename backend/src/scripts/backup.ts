// Nightly logical backup of the production database (Neon) to object storage
// (Supabase Storage, S3-compatible). See docs/INFRASTRUCTURE.md §6.2.
//
//   pg_dump (direct connection) → gzip → PUT backups/lumen/<YYYY-MM-DD>.sql.gz
//   → prune to the last BACKUP_KEEP nights.
//
// Cross-provider by design: Neon's history retention is only ~6 hours, so the
// dump living on a different provider is the real disaster-recovery net.
// Scheduled by GitHub Actions (.github/workflows/backup.yml); also runnable:
//   npm run backup
//
// Deliberately standalone: reads process.env directly instead of importing
// config.ts (which throws without DATABASE_URL) or prisma — the job needs a
// dump of the database, not a client connection to it, and stays easy to run
// in CI without a prisma generate step.

import { spawn } from 'child_process';
import { readFile, rm } from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import os from 'os';
import path from 'path';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { gzipSync } from 'zlib';

const KEEP = parseInt(process.env.BACKUP_KEEP || '30', 10);
const PREFIX = process.env.BACKUP_PREFIX || 'backups/lumen';

function required(name: string): string {
  const v = process.env[name] || '';
  if (!v) {
    console.error(`backup: missing ${name} — see docs/INFRASTRUCTURE.md §6.2 for the env vars`);
    process.exit(1);
  }
  return v;
}

const dbUrl = process.env.DIRECT_URL || process.env.DATABASE_URL || '';
if (!dbUrl) {
  console.error('backup: missing DIRECT_URL (preferred) or DATABASE_URL');
  process.exit(1);
}
if (!process.env.DIRECT_URL && process.env.DATABASE_URL) {
  console.warn(
    'backup: using DATABASE_URL without DIRECT_URL — if that host is pooled (PgBouncer) the dump may fail; set DIRECT_URL to the unpooled connection string',
  );
}

const bucket = required('STORAGE_BUCKET');
const accessKey = required('STORAGE_ACCESS_KEY');
const secretKey = required('STORAGE_SECRET_KEY');
const endpoint = process.env.STORAGE_ENDPOINT || undefined;
const region = process.env.STORAGE_REGION || 'us-east-1';

const s3 = new S3Client({
  region,
  endpoint,
  forcePathStyle: Boolean(endpoint && !endpoint.includes('amazonaws.com')),
  credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
});

function runPgDump(url: string, outFile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Plain SQL, no ownership/privilege statements: restorable anywhere, and
    // human-inspectable — an honest backup you can grep during an incident.
    const child = spawn('pg_dump', ['--no-owner', '--no-privileges', url], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (d: Buffer) => stderr.push(d));
    child.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error('pg_dump not found — install the PostgreSQL client tools (e.g. apt-get install postgresql-client)'));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (code !== 0 && code !== null) {
        reject(new Error(`pg_dump exited ${code}: ${Buffer.concat(stderr).toString().slice(-2000)}`));
      }
    });
    // pipeline() resolves only after the write stream is flushed and closed,
    // so readFile below never races the dump; pg_dump exits once stdout is
    // drained and its non-zero exit code is caught by the 'close' handler.
    pipeline(child.stdout, createWriteStream(outFile))
      .then(() => resolve())
      .catch(reject);
  });
}

async function main(): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${PREFIX}/${day}.sql.gz`;
  const tmp = path.join(os.tmpdir(), `lumen-backup-${day}.sql`);

  console.log(`backup: dumping database to ${tmp} …`);
  await runPgDump(dbUrl, tmp);
  const raw = await readFile(tmp);
  await rm(tmp, { force: true });
  const gz = gzipSync(raw, { level: 6 });
  console.log(`backup: ${(raw.length / 1024 / 1024).toFixed(1)} MB raw → ${(gz.length / 1024 / 1024).toFixed(1)} MB gzipped`);

  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: gz,
    ContentType: 'application/gzip',
  }));
  console.log(`backup: uploaded ${key}`);

  // Prune: keep the newest BACKUP_KEEP objects under the prefix.
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${PREFIX}/` }));
  const objects = (listed.Contents ?? [])
    .slice()
    .sort((a, b) => (b.LastModified?.getTime() ?? 0) - (a.LastModified?.getTime() ?? 0));
  const stale = objects.slice(KEEP).map((o) => ({ Key: o.Key as string }));
  if (stale.length > 0) {
    await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: stale } }));
    console.log(`backup: pruned ${stale.length} old backup(s), keeping ${Math.min(objects.length, KEEP)}`);
  }
  console.log('backup: done');
}

main().catch((err) => {
  console.error(`backup: FAILED — ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
