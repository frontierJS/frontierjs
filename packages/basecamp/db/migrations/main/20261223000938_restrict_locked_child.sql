-- Litestone migration
-- Created:   2026-12-23T00:09:38.241Z
-- Class:     unknown
-- Changes:
--     ~ audit_event  [rebuild]
--         ~ foreign keys changed


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- rebuild "audit_event" — full table reconstruction required
CREATE TABLE "audit_event__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT,
  "actorId" TEXT,
  "actorType" TEXT NOT NULL DEFAULT 'user',
  "onBehalfOfId" TEXT,
  "action" TEXT NOT NULL,
  "subjectType" TEXT NOT NULL,
  "subjectId" TEXT NOT NULL,
  "diff" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("actorType" IN ('user', 'apiKey', 'system', 'support')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "audit_event__new" ("id", "workspaceId", "actorId", "actorType", "onBehalfOfId", "action", "subjectType", "subjectId", "diff", "createdAt")
  SELECT "id", "workspaceId", "actorId", "actorType", "onBehalfOfId", "action", "subjectType", "subjectId", "diff", "createdAt" FROM "audit_event";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of audit_event lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "audit_event__new") = (SELECT count(*) FROM "audit_event") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "audit_event";
ALTER TABLE "audit_event__new" RENAME TO "audit_event";

-- recreate indexes for "audit_event"
CREATE INDEX IF NOT EXISTS "idx_audit_event_workspaceId" ON "audit_event" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_audit_event_subjectType_subjectId" ON "audit_event" ("subjectType", "subjectId");

COMMIT;
PRAGMA foreign_keys = ON;