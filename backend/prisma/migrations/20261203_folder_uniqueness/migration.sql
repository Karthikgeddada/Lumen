-- Folder names become unique among SIBLINGS (same parent), not across the
-- whole workspace: two companies may both have a "Q3 2026" folder, and a
-- folder-import creating "Acme/2026" must not collide with "Globex/2026".
-- The old @@unique([workspaceId, name]) made all of those illegal and
-- aborted folder-import confirm mid-way.
--
-- Two partial unique indexes (Prisma cannot express these in schema.prisma):
--   * one level under a parent — (workspaceId, parentId, name)
--   * at the root — (workspaceId, name) where parentId IS NULL
-- Soft-deleted folders (deletedAt set) never block a name's reuse.
-- The old index guaranteed workspace-wide uniqueness, so no existing data
-- can violate the narrower sibling rule.

DROP INDEX IF EXISTS "Collection_workspaceId_name_key";

CREATE UNIQUE INDEX "Collection_sibling_name_key"
  ON "Collection"("workspaceId", "parentId", "name")
  WHERE "parentId" IS NOT NULL AND "deletedAt" IS NULL;

CREATE UNIQUE INDEX "Collection_root_name_key"
  ON "Collection"("workspaceId", "name")
  WHERE "parentId" IS NULL AND "deletedAt" IS NULL;