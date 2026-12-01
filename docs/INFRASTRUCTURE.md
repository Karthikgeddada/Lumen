# Infrastructure — Neon + Supabase, one architecture, two engines

Lumen's data plane is deliberately built on **two free-tier providers used together, not instead of each other**. Every day, in production, both carry real traffic. This document defines the roles, the guardrails, and the failure modes — it is the review artifact for the infrastructure work; no code is written against it until it is agreed.

Related: [`ENVIRONMENT.md`](../ENVIRONMENT.md) (full env-var reference) · [`DEPLOYMENT.md`](./DEPLOYMENT.md) (deploy walkthrough) · [`ARCHITECTURE.md`](./ARCHITECTURE.md) (application design).

## 1. The two-engine architecture

```
LUMEN DATA PLANE
 ┌──────────────────────────┬──────────────────────────┐
 │        NEON              │       SUPABASE           │
 │      "the brain"         │    "the vault + lab"     │
 ├──────────────────────────┼──────────────────────────┤
 │ • All relational data    │ • Document files         │
 │   (evidence, covenants,  │   (Supabase Storage,     │
 │   extractions, metrics)  │   S3-compatible API)     │
 │ • Job queue (SKIP LOCKED)│ • Nightly pg_dump of     │
 │ • pgvector RAG + trgm    │   Neon — cross-provider  │
 │   search                 │   backups                │
 │                          │ • Staging Postgres       │
 │                          │   (migrations prove here)│
 └──────────────────────────┴──────────────────────────┘
        structured state        binaries + safety copies
```

* **Neon is the brain** — the only home of truth for structured state: workspaces, users, document metadata, extraction evidence, covenant math, the background-job queue, and the pgvector/trgm indexes. The app cannot serve a single request without it.
* **Supabase is the vault and the lab** — the permanent home of uploaded file bytes (Supabase Storage), the target of Neon's nightly logical backups, and the staging database where every migration and every new feature proves itself before touching Neon.

A document upload touches **both engines in one flow**: bytes land in Supabase Storage; metadata, evidence links, and quota accounting land in Neon. The nightly backup reads Neon and writes Supabase. Both are load-bearing simultaneously — that is the point.

## 2. What lives where

| Concern | Home | Never on |
| --- | --- | --- |
| All Prisma tables (~30 models) | Neon | Supabase |
| Background job queue (`Job` + SKIP LOCKED) | Neon | Supabase |
| Chunk embeddings (pgvector, HNSW) + trgm search | Neon | Supabase |
| Uploaded document bytes | Supabase Storage | Neon (only as legacy/fallback rows) |
| Nightly `pg_dump` of Neon | Supabase Storage bucket | Neon (useless there) |
| Staging database (pre-prod test bed) | Supabase Postgres | Neon |
| Secrets / connection strings | Render env tabs, local `.env` only | git, chat, issue trackers |

**The one hard rule:** a single environment's relational data is never split across both providers. Postgres has no cross-database joins; splitting would break the evidence chains (document → extraction → figure → covenant) and create two sources of truth. One provider per environment, always. The only cross-engine link is a storage key string.

## 3. Why this is safe (failure modes)

| Failure | Effect | Why recovery works |
| --- | --- | --- |
| Supabase Storage down / paused | Files unopenable for the duration | The brain is intact: sign-in, covenants, queue, search all work. `getObject` errors surface honestly, never as fake data. |
| Neon outage | App down (expected — it is the brain) | Nightly dump lives on a *different provider*; restore path is proven weekly on staging. Loss window ≤ 24 h. |
| Neon free-tier history (6 h) | Point-in-time recovery is short | The cross-provider dump is the real safety net — this is why the backup job is a launch item, not a nice-to-have. |
| One provider changes free-tier terms | Only that engine is affected | Both storage drivers (db / S3-compatible) already exist; exit cost is env vars, not a rewrite. |

Two structural guarantees make this work: `storage.ts` speaks **any S3-compatible endpoint** (Supabase Storage included — no AWS account involved, just the protocol), and **db-mode remains the zero-config fallback** (`StoredObject` in Postgres) so a missing `STORAGE_*` var degrades gracefully instead of breaking uploads.

## 4. Free-tier guardrails

| Limit | Value | Mitigation |
| --- | --- | --- |
| Neon storage cap | ~0.5 GB / project | Soft-deleted documents are purged (object + chunks + evidence) after 30 days; per-workspace quotas already enforced at every intake point. Watch `Workspace.storageUsedBytes`. |
| Neon compute | Autosuspend when idle; ~6 h history retention | 4-minute keep-alive ping in `prisma.ts`; nightly backup compensates short history. |
| Neon connections | Pooled endpoint for runtime, direct for migrations | Already configured (`DATABASE_URL` vs `DIRECT_URL`). |
| Supabase DB cap | ~500 MB | Staging only — production data never lands there. |
| Supabase Storage | ~1 GB | Backups pruned to the last 30 nights; document files can move to a paid tier or another S3-compatible provider via env vars if ever exceeded. |
| Supabase inactivity pause | ~1 week idle | Nightly backup traffic keeps the project awake; staging is one click to restore if paused. |
| Supabase extensions | `vector`, `pg_trgm` not enabled by default | Run `CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;` in the Supabase SQL editor before the first staging migration. |
| Supabase migrations | Must use the direct connection (`db.<ref>.supabase.co:5432`), not pooled `:6543` | Same PgBouncer rule as Neon; Prisma `directUrl` handles it. |

Region note: Neon is us-east-1, Supabase is ap-northeast-2 (Seoul). Irrelevant for staging and backups; it **would** matter if both ever served one environment's runtime — one more reason the per-environment rule in §2 is hard.

## 5. Deliberately NOT used from Supabase

Supabase Auth, Realtime, Edge Functions, and Row-Level Security are out. Lumen has its own auth (JWT + sessions), its own queue, and Prisma as the single schema owner. One ORM, one migration path, one source of truth per environment — adopting Supabase's platform extras would fork all three. Supabase is used as *Postgres + S3-compatible storage*, nothing more.

## 6. Planned work (review before code)

Ordered; each item is independently shippable.

1. **Files → Supabase Storage (config only).** Create a private bucket + S3 access keys in the Supabase dashboard, then set on the Render service: `STORAGE_DRIVER=s3`, `STORAGE_ENDPOINT=https://<project-ref>.supabase.co/storage/v1/s3`, `STORAGE_BUCKET=lumen-docs`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_REGION`. Existing DB-mode files self-migrate: `getObject()` serves legacy rows from Neon and lazily copies them to the bucket on first access — no migration job needed.
2. **Nightly backup job.** New `backend/src/scripts/backup.ts`: `pg_dump "$DIRECT_URL"` → gzip → PUT to the same Supabase bucket under `backups/lumen/<date>.sql.gz`, prune to the last 30. Scheduled by GitHub Actions cron (free; Render cron jobs are a paid feature). npm script: `npm run backup`. A restore checklist goes in this doc once the job exists.

   *Restore drill — run before trusting the backup, then quarterly:*
   1. Download a dump: Supabase Storage → `backups/lumen/<date>.sql.gz`.
   2. Restore into an empty scratch database (local Postgres or a fresh Neon branch): `gunzip -c <date>.sql.gz | psql "$SCRATCH_DATABASE_URL"`.
   3. Spot-check row counts against production (`SELECT COUNT(*) FROM "Workspace"`, `"Document"`, `"CovenantDefinition"`) and open one document's extraction in a staging app pointed at the scratch database.
   4. Drop the scratch database. Record the drill date in `docs/PROGRESS.md`.
3. **Soft-delete purge sweep.** A daily tick in the worker loop: hard-delete documents with `deletedAt` older than 30 days — storage object, chunks, sections, tables, extractions, and the row itself — inside a transaction, with quota bytes reclaimed. Without it, deleted files haunt Neon's 0.5 GB cap forever.
4. **`render.yaml` alignment.** Promote the `STORAGE_*` vars from a comment to real `sync: false` keys so the blueprint matches this architecture. Optional: an `api-staging` service block pointed at Supabase Postgres with its own `AUTH_SECRET`, SMTP disabled, inbound-email disabled.
5. **Docs cross-links.** Update `ENVIRONMENT.md` and `DEPLOYMENT.md` to reference this file; DEPLOYMENT gets a Supabase Storage setup section mirroring §6.1.

### Verification plan (per item)

* §6.1 — upload a document in production; confirm the byte lands in the Supabase bucket (not Neon), the presigned download opens, and a legacy DB-mode file still opens and self-copies.
* §6.2 — run the job once manually; restore the dump into a scratch Postgres; confirm row counts match production's. Then confirm the nightly schedule fires without manual steps.
* §6.3 — soft-delete a test document, run the sweep, confirm the object is gone from both engines and `storageUsedBytes` drops.
* §6.4 — blueprint diff review before applying; staging smoke test per `LAUNCH.md`.

## 7. Environment map (after §6 ships)

| | Production | Staging |
| --- | --- | --- |
| Render service | `lumen-api` | `api-staging` (optional block) |
| Database (Neon / Supabase) | Neon `production` branch | Supabase Postgres |
| File storage | Supabase Storage bucket | Same bucket, `staging/` prefix (or its own bucket) |
| Backups | Supabase Storage `backups/lumen/` | none (disposable) |
| Migrations | Applied only after passing staging | First runner of every migration |
| Email ingestion / SMTP | Enabled | Disabled |

*Source: agreed in the Dec 2026 architecture review — Neon (Lumen/production, us-east-1) and Supabase (Lumen project, Seoul) on free tiers; Amazon/S3 is explicitly out of scope.*
