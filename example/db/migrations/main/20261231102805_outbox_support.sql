-- Litestone migration
-- Created:   2026-12-31T10:28:05.620Z
-- Class:     expand
-- Changes:
--     ~ outbox_message  [alter]
--         + col  support TEXT


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "outbox_message": add columns
ALTER TABLE "outbox_message" ADD COLUMN "support" TEXT;

COMMIT;
PRAGMA foreign_keys = ON;