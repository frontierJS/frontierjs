-- Litestone migration
-- Created:   2026-12-21T17:59:19.713Z
-- Class:     expand
-- Changes:
--     + ActionItem  (new table)
--     + ActionCheck  (new table)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── new tables ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "action_item" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "source" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  "key" TEXT NOT NULL UNIQUE,
  "person" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "quote" TEXT NOT NULL,
  "place" TEXT NOT NULL,
  "url" TEXT,
  "projectId" INTEGER,
  "saidAt" TEXT NOT NULL,
  "dueOn" TEXT,
  "settledUrl" TEXT,
  "settledAt" TEXT,
  "todoUrl" TEXT,
  "journaledAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("source" IN ('messages', 'basecamp')),
  CHECK ("kind" IN ('asked', 'promised', 'todo')),
  CHECK ("status" IN ('open', 'done', 'dismissed'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_action_item_source_status" ON "action_item" ("source", "status");

CREATE TABLE IF NOT EXISTS "action_check" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "source" TEXT NOT NULL UNIQUE,
  "readTo" TEXT NOT NULL,
  "finishedAt" TEXT NOT NULL,
  "posts" INTEGER NOT NULL,
  "found" INTEGER NOT NULL,
  "more" INTEGER NOT NULL DEFAULT 0,
  CHECK ("source" IN ('messages', 'basecamp'))
) STRICT;

COMMIT;
PRAGMA foreign_keys = ON;