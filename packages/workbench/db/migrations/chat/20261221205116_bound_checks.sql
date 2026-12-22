-- Litestone migration (database: chat)
-- Created:   2026-12-21T20:51:16.016Z
-- Class:     unknown
-- Changes:
--     ~ quiet_schedule  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- rebuild "quiet_schedule" — full table reconstruction required
CREATE TABLE "quiet_schedule__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "profileExternalId" TEXT NOT NULL UNIQUE,
  "isEnabled" INTEGER NOT NULL DEFAULT 1,
  "days" TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
  "fromMinute" INTEGER NOT NULL CHECK (("fromMinute") >= 0) CHECK (("fromMinute") <= 1439),
  "toMinute" INTEGER NOT NULL CHECK (("toMinute") >= 0) CHECK (("toMinute") <= 1439),
  "timezone" TEXT NOT NULL
) STRICT;

INSERT INTO "quiet_schedule__new" ("id", "profileExternalId", "isEnabled", "days", "fromMinute", "toMinute", "timezone")
  SELECT "id", "profileExternalId", "isEnabled", "days", "fromMinute", "toMinute", "timezone" FROM "quiet_schedule";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of quiet_schedule lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "quiet_schedule__new") = (SELECT count(*) FROM "quiet_schedule") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "quiet_schedule";
ALTER TABLE "quiet_schedule__new" RENAME TO "quiet_schedule";

COMMIT;
PRAGMA foreign_keys = ON;