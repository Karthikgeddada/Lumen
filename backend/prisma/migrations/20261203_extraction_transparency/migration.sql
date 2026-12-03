-- Extraction & Review transparency upgrades:
-- 1. ExtractionResult.quote — the verbatim span of the cited evidence the
--    extracted value came from, stored ONLY after the backend verified it
--    appears in the evidence chunk (guards against fabricated quotes).
-- 2. ExtractionTask.runStats — what every run actually did, visible in the
--    UI: {model, aiCalls, fields, documents, durationMs, at}.
ALTER TABLE "ExtractionResult" ADD COLUMN "quote" TEXT;
ALTER TABLE "ExtractionTask" ADD COLUMN "runStats" JSONB;