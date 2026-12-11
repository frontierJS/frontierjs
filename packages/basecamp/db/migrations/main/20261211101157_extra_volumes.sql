-- Litestone migration
-- Created:   2026-12-11T10:11:57.634Z
-- Class:     expand
-- Changes:
--     ~ blueprint  [alter]
--         + col  extraVolumes TEXT
--     ~ app  [alter]
--         + col  extraVolumes TEXT


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- "blueprint": add columns
ALTER TABLE "blueprint" ADD COLUMN "extraVolumes" TEXT NOT NULL DEFAULT '[]';

-- "app": add columns
ALTER TABLE "app" ADD COLUMN "extraVolumes" TEXT NOT NULL DEFAULT '[]';

COMMIT;
PRAGMA foreign_keys = ON;