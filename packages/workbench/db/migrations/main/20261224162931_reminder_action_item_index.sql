-- Litestone migration
-- Created:   2026-12-24T16:29:31.804Z
-- Class:     expand
-- Changes:
--     ~ reminder  [alter]
--         + idx  (actionItemId)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "reminder": add indexes
CREATE INDEX IF NOT EXISTS "idx_reminder_actionItemId" ON "reminder" ("actionItemId");

COMMIT;
PRAGMA foreign_keys = ON;