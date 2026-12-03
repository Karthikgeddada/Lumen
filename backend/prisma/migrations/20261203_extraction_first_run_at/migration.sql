-- First-open run model: record the moment a task's first run actually starts.
-- Null = never run; the task's first open triggers the run (POST /start), and
-- only the explicit Re-extract action runs it again afterwards.
ALTER TABLE "ExtractionTask" ADD COLUMN "firstRunAt" TIMESTAMP(3);
