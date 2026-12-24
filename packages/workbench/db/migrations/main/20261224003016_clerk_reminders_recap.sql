-- Litestone migration
-- Created:   2026-12-24T00:30:16.393Z
-- Class:     expand
-- Changes:
--     + Reminder  (new table)
--     + Recap  (new table)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── new tables ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "reminder" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "memberId" INTEGER NOT NULL,
  "note" TEXT NOT NULL,
  "remindAt" TEXT NOT NULL,
  "actionItemId" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('pending', 'raised', 'cleared', 'cancelled')),
  FOREIGN KEY ("actionItemId") REFERENCES "action_item" ("id")
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_reminder_status_remindAt" ON "reminder" ("status", "remindAt");

CREATE TABLE IF NOT EXISTS "recap" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "text" TEXT NOT NULL,
  "writtenAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

COMMIT;
PRAGMA foreign_keys = ON;