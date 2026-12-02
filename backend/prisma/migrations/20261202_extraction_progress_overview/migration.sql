-- Extraction task progress pipeline + AI overview.
-- Both nullable: existing tasks simply have no progress/overview until their
-- next run.
ALTER TABLE "ExtractionTask" ADD COLUMN "progress" JSONB;
ALTER TABLE "ExtractionTask" ADD COLUMN "overview" JSONB;