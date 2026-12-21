-- Litestone migration
-- Created:   2026-12-21T18:35:00.000Z
-- Class:     expand
-- Changes:
--     ~ ActionCheck  (+ readToId)


BEGIN;

ALTER TABLE "action_check" ADD COLUMN "readToId" INTEGER;

COMMIT;
