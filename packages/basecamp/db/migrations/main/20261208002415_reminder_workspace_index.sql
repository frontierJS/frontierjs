-- Litestone migration
-- Created:   2026-12-08T00:24:15.013Z
-- Class:     expand
-- Changes:
--     ~ reminder  [alter]
--         + idx  (workspaceId)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "reminder": add indexes
CREATE INDEX IF NOT EXISTS "idx_reminder_workspaceId" ON "reminder" ("workspaceId");

COMMIT;
PRAGMA foreign_keys = ON;