-- Litestone migration
-- Created:   2026-12-23T00:02:01.087Z
-- Class:     expand
-- Changes:
--     ~ outbox_message  [alter]
--         + col  delegateId TEXT


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "outbox_message": add columns
ALTER TABLE "outbox_message" ADD COLUMN "delegateId" TEXT;

COMMIT;
PRAGMA foreign_keys = ON;