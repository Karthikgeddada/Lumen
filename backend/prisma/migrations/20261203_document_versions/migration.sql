-- Document versioning (supersede chains): uploading a same-named file into
-- the same folder retires the old row instead of leaving two “Q3
-- financials.pdf” side by side. A superseded document points at its
-- replacement, keeps its entityId and extracted analysis for history, is
-- excluded from Data Room lists/counts while retired, and can be promoted
-- back with “make current” (which re-points the chain the other way).

ALTER TABLE "Document" ADD COLUMN "supersededById" TEXT;

CREATE INDEX "Document_supersededById_idx" ON "Document"("supersededById");

ALTER TABLE "Document"
  ADD CONSTRAINT "Document_supersededById_fkey"
  FOREIGN KEY ("supersededById") REFERENCES "Document"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;