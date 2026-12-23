-- Litestone migration
-- Created:   2026-12-23T01:25:01.469Z
-- Class:     unknown
-- Changes:
--     ~ lead  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── implicit m2m join tables (idempotent) ────────────────────────
CREATE TABLE IF NOT EXISTS "_lead_tag" (
  "leadId" INTEGER NOT NULL REFERENCES "lead"("id") ON DELETE CASCADE,
  "tagId" INTEGER NOT NULL REFERENCES "tag"("id") ON DELETE CASCADE,
  PRIMARY KEY ("leadId", "tagId")
) STRICT;
CREATE INDEX IF NOT EXISTS "_lead_tag_tagId_idx" ON "_lead_tag"("tagId");

-- ─── modified tables ───────────────────────────────────────────────

-- rebuild "lead" — full table reconstruction required
CREATE TABLE "lead__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "value" REAL NOT NULL DEFAULT 0 CHECK (("value") >= 0),
  "slug" TEXT UNIQUE,
  "notes" TEXT,
  "accountId" INTEGER NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("stage" IN ('new', 'contacted', 'qualified', 'won', 'lost')),
  FOREIGN KEY ("accountId") REFERENCES "account" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "lead__new" ("id", "name", "email", "stage", "value", "slug", "notes", "accountId", "createdAt")
  SELECT "id", "name", "email", "stage", "value", "slug", "notes", "accountId", "createdAt" FROM "lead";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of lead lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "lead__new") = (SELECT count(*) FROM "lead") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "lead";
ALTER TABLE "lead__new" RENAME TO "lead";

COMMIT;
PRAGMA foreign_keys = ON;