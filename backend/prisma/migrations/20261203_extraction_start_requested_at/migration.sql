-- First-open run model: when the user opens a never-run task whose source
-- documents are still processing, remember the intent. The extraction gate
-- fires the run the moment every document completes — no reopen required.
ALTER TABLE "ExtractionTask" ADD COLUMN "startRequestedAt" TIMESTAMP(3);