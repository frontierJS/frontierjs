-- Litestone migration
-- Created:   2026-12-23T01:25:34.769Z
-- Class:     contract
-- Operations:
--   rename ActionCheck.more → hasMore  (the values stay)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── operations ────────────────────────────────────────────────────
ALTER TABLE "action_check" RENAME COLUMN "more" TO "hasMore";

COMMIT;
PRAGMA foreign_keys = ON;