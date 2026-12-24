-- Litestone migration
-- Created:   2026-12-24T01:59:15.141Z
-- Class:     expand
-- Changes:
--     ~ recap  [alter]
--         + col  points TEXT


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "recap": add columns
ALTER TABLE "recap" ADD COLUMN "points" TEXT NOT NULL DEFAULT '[]';

COMMIT;
PRAGMA foreign_keys = ON;