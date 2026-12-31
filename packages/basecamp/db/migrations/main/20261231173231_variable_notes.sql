-- Litestone migration
-- Created:   2026-12-31T17:32:31.361Z
-- Class:     expand
-- Changes:
--     ~ variable  [alter]
--         + col  notes TEXT


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "variable": add columns
ALTER TABLE "variable" ADD COLUMN "notes" TEXT;

COMMIT;
PRAGMA foreign_keys = ON;