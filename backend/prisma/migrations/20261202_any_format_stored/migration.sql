-- The Data Room now accepts ANY file format. Formats the parsers don't
-- understand are still stored (kept, downloadable, deduped) but skip text
-- extraction entirely — they get the new STORED status instead of QUEUED.
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'STORED';