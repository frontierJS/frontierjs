-- Litestone migration
-- Created:   2026-12-21T20:51:16.439Z
-- Class:     unknown
-- Changes:
--     ~ blueprint  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ blueprint_param  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ flow  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ recipe  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ flag  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ alert_rule  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ monitor  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ maintenance_run  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ app  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ flag_override  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ job  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ dashboard_tile  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ hub_config  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- rebuild "blueprint" — full table reconstruction required
CREATE TABLE "blueprint__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "image" TEXT NOT NULL,
  "icon" TEXT,
  "brandColor" TEXT,
  "appKind" TEXT NOT NULL DEFAULT 'container',
  "port" INTEGER CHECK (("port") >= 1) CHECK (("port") <= 65535),
  "volumePath" TEXT,
  "extraVolumes" TEXT NOT NULL DEFAULT '[]',
  "healthCheck" TEXT,
  "cpuLimit" REAL CHECK (("cpuLimit") > 0) CHECK (("cpuLimit") <= 256),
  "memLimitMb" INTEGER CHECK (("memLimitMb") >= 6),
  "command" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("command") AND json_type("command") = 'array'),
  "composeService" TEXT,
  "dependsOn" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("dependsOn") AND json_type("dependsOn") = 'array'),
  "siblings" TEXT NOT NULL DEFAULT '[]',
  "notes" TEXT,
  "links" TEXT NOT NULL DEFAULT '[]',
  "environment" TEXT NOT NULL DEFAULT '{}',
  "deprecatedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "revision" INTEGER NOT NULL DEFAULT 1,
  CHECK ("appKind" IN ('container', 'worker', 'database', 'daemon', 'cron', 'static', 'function'))
) STRICT;

INSERT INTO "blueprint__new" ("id", "slug", "name", "category", "description", "version", "image", "icon", "brandColor", "appKind", "port", "volumePath", "extraVolumes", "healthCheck", "cpuLimit", "memLimitMb", "command", "composeService", "dependsOn", "siblings", "notes", "links", "environment", "deprecatedAt", "createdAt", "updatedAt", "revision")
  SELECT "id", "slug", "name", "category", "description", "version", "image", "icon", "brandColor", "appKind", "port", "volumePath", "extraVolumes", "healthCheck", "cpuLimit", "memLimitMb", "command", "composeService", "dependsOn", "siblings", "notes", "links", "environment", "deprecatedAt", "createdAt", "updatedAt", "revision" FROM "blueprint";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of blueprint lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "blueprint__new") = (SELECT count(*) FROM "blueprint") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "blueprint";
ALTER TABLE "blueprint__new" RENAME TO "blueprint";

-- recreate indexes for "blueprint"
CREATE INDEX IF NOT EXISTS "idx_blueprint_category" ON "blueprint" ("category");

-- rebuild "blueprint_param" — full table reconstruction required
CREATE TABLE "blueprint_param__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "blueprintId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "hint" TEXT,
  "defaultValue" TEXT,
  "isRequired" INTEGER NOT NULL DEFAULT 0,
  "isSecret" INTEGER NOT NULL DEFAULT 0,
  "generate" TEXT,
  "generateLength" INTEGER CHECK (("generateLength") >= 1) CHECK (("generateLength") <= 256),
  "validRegex" TEXT,
  "position" INTEGER NOT NULL DEFAULT 0,
  CHECK ("generate" IN ('randomHex', 'randomAlphanumeric', 'randomBase64', 'uuid', 'ntfyToken')),
  UNIQUE ("blueprintId", "key"),
  CHECK (generate IS NULL OR generate IN ('uuid', 'ntfyToken') OR generateLength IS NOT NULL),
  CHECK (generate IS NULL OR generate NOT IN ('uuid', 'ntfyToken') OR generateLength IS NULL),
  FOREIGN KEY ("blueprintId") REFERENCES "blueprint" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "blueprint_param__new" ("id", "blueprintId", "key", "label", "hint", "defaultValue", "isRequired", "isSecret", "generate", "generateLength", "validRegex", "position")
  SELECT "id", "blueprintId", "key", "label", "hint", "defaultValue", "isRequired", "isSecret", "generate", "generateLength", "validRegex", "position" FROM "blueprint_param";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of blueprint_param lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "blueprint_param__new") = (SELECT count(*) FROM "blueprint_param") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "blueprint_param";
ALTER TABLE "blueprint_param__new" RENAME TO "blueprint_param";

-- recreate indexes for "blueprint_param"
CREATE INDEX IF NOT EXISTS "idx_blueprint_param_blueprintId" ON "blueprint_param" ("blueprintId");

-- rebuild "flow" — full table reconstruction required
CREATE TABLE "flow__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "currentVersion" INTEGER,
  "ownerId" TEXT NOT NULL,
  "runsPerMinute" INTEGER CHECK (("runsPerMinute") >= 1),
  "maxWrites" INTEGER NOT NULL DEFAULT 1000 CHECK (("maxWrites") >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "workspaceId" TEXT NOT NULL,
  "deletedAt" TEXT,
  CHECK ("status" IN ('draft', 'active', 'paused', 'archived')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "flow__new" ("id", "name", "description", "status", "currentVersion", "ownerId", "runsPerMinute", "maxWrites", "createdAt", "updatedAt", "workspaceId", "deletedAt")
  SELECT "id", "name", "description", "status", "currentVersion", "ownerId", "runsPerMinute", "maxWrites", "createdAt", "updatedAt", "workspaceId", "deletedAt" FROM "flow";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of flow lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "flow__new") = (SELECT count(*) FROM "flow") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "flow";
ALTER TABLE "flow__new" RENAME TO "flow";

-- recreate indexes for "flow"
CREATE INDEX IF NOT EXISTS "idx_flow_status" ON "flow" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_ownerId" ON "flow" ("ownerId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_workspaceId" ON "flow" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_deletedAt" ON "flow" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "recipe" — full table reconstruction required
CREATE TABLE "recipe__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "script" TEXT NOT NULL,
  "timeoutSeconds" INTEGER NOT NULL DEFAULT 300 CHECK (("timeoutSeconds") >= 5) CHECK (("timeoutSeconds") <= 3600),
  "lastRunAt" TEXT,
  "runCount" INTEGER NOT NULL DEFAULT 0,
  "createdBy" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  UNIQUE ("workspaceId", "slug"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "recipe__new" ("id", "workspaceId", "name", "slug", "description", "script", "timeoutSeconds", "lastRunAt", "runCount", "createdBy", "createdAt", "updatedAt", "deletedAt")
  SELECT "id", "workspaceId", "name", "slug", "description", "script", "timeoutSeconds", "lastRunAt", "runCount", "createdBy", "createdAt", "updatedAt", "deletedAt" FROM "recipe";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of recipe lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "recipe__new") = (SELECT count(*) FROM "recipe") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "recipe";
ALTER TABLE "recipe__new" RENAME TO "recipe";

-- recreate indexes for "recipe"
CREATE INDEX IF NOT EXISTS "idx_recipe_workspaceId" ON "recipe" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_recipe_deletedAt" ON "recipe" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "flag" — full table reconstruction required
CREATE TABLE "flag__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "description" TEXT,
  "type" TEXT NOT NULL DEFAULT 'boolean',
  "tags" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("tags") AND json_type("tags") = 'array'),
  "variants" TEXT NOT NULL DEFAULT '[]',
  "isEnabled" INTEGER NOT NULL DEFAULT 0,
  "rollout" INTEGER NOT NULL DEFAULT 100 CHECK (("rollout") >= 0) CHECK (("rollout") <= 100),
  "createdBy" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("type" IN ('boolean', 'variant')),
  UNIQUE ("workspaceId", "key"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "flag__new" ("id", "workspaceId", "key", "description", "type", "tags", "variants", "isEnabled", "rollout", "createdBy", "version", "createdAt", "updatedAt", "deletedAt")
  SELECT "id", "workspaceId", "key", "description", "type", "tags", "variants", "isEnabled", "rollout", "createdBy", "version", "createdAt", "updatedAt", "deletedAt" FROM "flag";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of flag lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "flag__new") = (SELECT count(*) FROM "flag") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "flag";
ALTER TABLE "flag__new" RENAME TO "flag";

-- recreate indexes for "flag"
CREATE INDEX IF NOT EXISTS "idx_flag_workspaceId" ON "flag" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flag_deletedAt" ON "flag" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "alert_rule" — full table reconstruction required
CREATE TABLE "alert_rule__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "severity" TEXT NOT NULL DEFAULT 'warning',
  "metricName" TEXT NOT NULL,
  "operator" TEXT NOT NULL DEFAULT 'gt',
  "threshold" REAL NOT NULL,
  "forMinutes" INTEGER NOT NULL DEFAULT 0 CHECK (("forMinutes") >= 0) CHECK (("forMinutes") <= 1440),
  "clearForMinutes" INTEGER NOT NULL DEFAULT 0 CHECK (("clearForMinutes") >= 0) CHECK (("clearForMinutes") <= 1440),
  "refireAfterMinutes" INTEGER NOT NULL DEFAULT 0 CHECK (("refireAfterMinutes") >= 0) CHECK (("refireAfterMinutes") <= 10080),
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "snoozedUntil" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("severity" IN ('info', 'warning', 'critical')),
  CHECK ("operator" IN ('gt', 'gte', 'lt', 'lte')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "alert_rule__new" ("id", "workspaceId", "name", "description", "severity", "metricName", "operator", "threshold", "forMinutes", "clearForMinutes", "refireAfterMinutes", "isActive", "snoozedUntil", "version", "createdAt", "updatedAt")
  SELECT "id", "workspaceId", "name", "description", "severity", "metricName", "operator", "threshold", "forMinutes", "clearForMinutes", "refireAfterMinutes", "isActive", "snoozedUntil", "version", "createdAt", "updatedAt" FROM "alert_rule";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of alert_rule lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "alert_rule__new") = (SELECT count(*) FROM "alert_rule") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "alert_rule";
ALTER TABLE "alert_rule__new" RENAME TO "alert_rule";

-- recreate indexes for "alert_rule"
CREATE INDEX IF NOT EXISTS "idx_alert_rule_workspaceId" ON "alert_rule" ("workspaceId");

-- rebuild "monitor" — full table reconstruction required
CREATE TABLE "monitor__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "appId" TEXT,
  "isManaged" INTEGER NOT NULL DEFAULT 0,
  "url" TEXT NOT NULL,
  "method" TEXT NOT NULL DEFAULT 'GET',
  "headers" TEXT NOT NULL DEFAULT '{}',
  "body" TEXT,
  "intervalSeconds" INTEGER NOT NULL DEFAULT 120 CHECK (("intervalSeconds") >= 60) CHECK (("intervalSeconds") <= 86400),
  "retries" INTEGER NOT NULL DEFAULT 2 CHECK (("retries") >= 0) CHECK (("retries") <= 10),
  "retryIntervalSeconds" INTEGER NOT NULL DEFAULT 120 CHECK (("retryIntervalSeconds") >= 60),
  "timeoutMs" INTEGER NOT NULL DEFAULT 10000 CHECK (("timeoutMs") >= 1000) CHECK (("timeoutMs") <= 60000),
  "acceptedStatus" TEXT NOT NULL DEFAULT '200-299',
  "maxRedirects" INTEGER NOT NULL DEFAULT 10 CHECK (("maxRedirects") >= 0) CHECK (("maxRedirects") <= 20),
  "isTlsIgnored" INTEGER NOT NULL DEFAULT 0,
  "isInverted" INTEGER NOT NULL DEFAULT 0,
  "resendEvery" INTEGER NOT NULL DEFAULT 0 CHECK (("resendEvery") >= 0),
  "tags" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("tags") AND json_type("tags") = 'array'),
  "status" TEXT NOT NULL DEFAULT 'pending',
  "failStreak" INTEGER NOT NULL DEFAULT 0,
  "lastCheckedAt" TEXT,
  "nextCheckAt" TEXT,
  "lastLatencyMs" INTEGER,
  "certExpiresAt" TEXT,
  "certWarnedDays" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("method" IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE')),
  CHECK ("status" IN ('pending', 'up', 'down', 'paused')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "monitor__new" ("id", "workspaceId", "name", "appId", "isManaged", "url", "method", "headers", "body", "intervalSeconds", "retries", "retryIntervalSeconds", "timeoutMs", "acceptedStatus", "maxRedirects", "isTlsIgnored", "isInverted", "resendEvery", "tags", "status", "failStreak", "lastCheckedAt", "nextCheckAt", "lastLatencyMs", "certExpiresAt", "certWarnedDays", "createdAt", "updatedAt")
  SELECT "id", "workspaceId", "name", "appId", "isManaged", "url", "method", "headers", "body", "intervalSeconds", "retries", "retryIntervalSeconds", "timeoutMs", "acceptedStatus", "maxRedirects", "isTlsIgnored", "isInverted", "resendEvery", "tags", "status", "failStreak", "lastCheckedAt", "nextCheckAt", "lastLatencyMs", "certExpiresAt", "certWarnedDays", "createdAt", "updatedAt" FROM "monitor";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of monitor lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "monitor__new") = (SELECT count(*) FROM "monitor") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "monitor";
ALTER TABLE "monitor__new" RENAME TO "monitor";

-- recreate indexes for "monitor"
CREATE INDEX IF NOT EXISTS "idx_monitor_workspaceId" ON "monitor" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_monitor_status_nextCheckAt" ON "monitor" ("status", "nextCheckAt");
CREATE INDEX IF NOT EXISTS "idx_monitor_appId_isManaged" ON "monitor" ("appId", "isManaged");

-- rebuild "maintenance_run" — full table reconstruction required
CREATE TABLE "maintenance_run__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "targets" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("targets") AND json_type("targets") = 'array'),
  "keepImages" INTEGER NOT NULL DEFAULT 3 CHECK (("keepImages") >= 0) CHECK (("keepImages") <= 50),
  "requestedBy" TEXT,
  "freedBytes" INTEGER NOT NULL DEFAULT 0,
  "upgrades" TEXT NOT NULL DEFAULT '[]',
  "detail" TEXT NOT NULL DEFAULT '{}',
  "error" TEXT,
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('cleanup', 'patch')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "maintenance_run__new" ("id", "serverId", "kind", "status", "targets", "keepImages", "requestedBy", "freedBytes", "upgrades", "detail", "error", "startedAt", "finishedAt", "durationMs", "createdAt")
  SELECT "id", "serverId", "kind", "status", "targets", "keepImages", "requestedBy", "freedBytes", "upgrades", "detail", "error", "startedAt", "finishedAt", "durationMs", "createdAt" FROM "maintenance_run";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of maintenance_run lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "maintenance_run__new") = (SELECT count(*) FROM "maintenance_run") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "maintenance_run";
ALTER TABLE "maintenance_run__new" RENAME TO "maintenance_run";

-- recreate indexes for "maintenance_run"
CREATE INDEX IF NOT EXISTS "idx_maintenance_run_serverId" ON "maintenance_run" ("serverId");

-- rebuild "app" — full table reconstruction required
CREATE TABLE "app__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "environmentId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'container',
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "source" TEXT NOT NULL DEFAULT '{}',
  "port" INTEGER CHECK (("port") >= 1) CHECK (("port") <= 65535),
  "containerPort" INTEGER CHECK (("containerPort") >= 1) CHECK (("containerPort") <= 65535),
  "volumePath" TEXT,
  "extraVolumes" TEXT NOT NULL DEFAULT '[]',
  "healthCheck" TEXT,
  "cpuLimit" REAL CHECK (("cpuLimit") > 0) CHECK (("cpuLimit") <= 256),
  "memLimitMb" INTEGER CHECK (("memLimitMb") >= 6),
  "stopGraceSeconds" INTEGER CHECK (("stopGraceSeconds") >= 2),
  "healthTimeoutSeconds" INTEGER CHECK (("healthTimeoutSeconds") >= 5) CHECK (("healthTimeoutSeconds") <= 600),
  "command" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("command") AND json_type("command") = 'array'),
  "hasExposedPort" INTEGER NOT NULL DEFAULT 0,
  "isIngressNamePublished" INTEGER NOT NULL DEFAULT 1,
  "swap" TEXT NOT NULL DEFAULT 'stopFirst',
  "isCrashAlerted" INTEGER NOT NULL DEFAULT 1,
  "isDeployedOnPush" INTEGER NOT NULL DEFAULT 0,
  "pushSecret" TEXT,
  "pushTokenHash" TEXT,
  "pushActorId" TEXT,
  "deployPublicKey" TEXT,
  "blueprintId" TEXT,
  "groupId" TEXT,
  "composeService" TEXT,
  "dependsOn" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("dependsOn") AND json_type("dependsOn") = 'array'),
  "backupCron" TEXT,
  "backupDestinationId" TEXT,
  "replicaDestinationId" TEXT UNIQUE,
  "drillCron" TEXT,
  "replicaFoundAt" TEXT,
  "replicaSyncedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('container', 'worker', 'database', 'daemon', 'cron', 'static', 'function')),
  CHECK ("status" IN ('unknown', 'stopped', 'starting', 'running', 'stopping', 'deploying', 'error')),
  CHECK ("swap" IN ('startFirst', 'stopFirst')),
  UNIQUE ("environmentId", "slug"),
  FOREIGN KEY ("environmentId") REFERENCES "environment" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("projectId") REFERENCES "project" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("blueprintId") REFERENCES "blueprint" ("id") ON DELETE SET NULL,
  FOREIGN KEY ("backupDestinationId") REFERENCES "backup_destination" ("id") ON DELETE SET NULL,
  FOREIGN KEY ("replicaDestinationId") REFERENCES "backup_destination" ("id") ON DELETE SET NULL
) STRICT;

INSERT INTO "app__new" ("id", "workspaceId", "environmentId", "projectId", "name", "slug", "kind", "status", "source", "port", "containerPort", "volumePath", "extraVolumes", "healthCheck", "cpuLimit", "memLimitMb", "stopGraceSeconds", "healthTimeoutSeconds", "command", "hasExposedPort", "isIngressNamePublished", "swap", "isCrashAlerted", "isDeployedOnPush", "pushSecret", "pushTokenHash", "pushActorId", "deployPublicKey", "blueprintId", "groupId", "composeService", "dependsOn", "backupCron", "backupDestinationId", "replicaDestinationId", "drillCron", "replicaFoundAt", "replicaSyncedAt", "createdAt", "updatedAt", "deletedAt")
  SELECT "id", "workspaceId", "environmentId", "projectId", "name", "slug", "kind", "status", "source", "port", "containerPort", "volumePath", "extraVolumes", "healthCheck", "cpuLimit", "memLimitMb", "stopGraceSeconds", "healthTimeoutSeconds", "command", "hasExposedPort", "isIngressNamePublished", "swap", "isCrashAlerted", "isDeployedOnPush", "pushSecret", "pushTokenHash", "pushActorId", "deployPublicKey", "blueprintId", "groupId", "composeService", "dependsOn", "backupCron", "backupDestinationId", "replicaDestinationId", "drillCron", "replicaFoundAt", "replicaSyncedAt", "createdAt", "updatedAt", "deletedAt" FROM "app";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of app lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "app__new") = (SELECT count(*) FROM "app") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "app";
ALTER TABLE "app__new" RENAME TO "app";

-- recreate indexes for "app"
CREATE INDEX IF NOT EXISTS "idx_app_workspaceId" ON "app" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_environmentId" ON "app" ("environmentId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_projectId" ON "app" ("projectId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_status" ON "app" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_blueprintId" ON "app" ("blueprintId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_groupId" ON "app" ("groupId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_backupDestinationId" ON "app" ("backupDestinationId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_deletedAt" ON "app" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "flag_override" — full table reconstruction required
CREATE TABLE "flag_override__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "flagId" TEXT NOT NULL,
  "environmentId" TEXT NOT NULL,
  "isEnabled" INTEGER NOT NULL DEFAULT 0,
  "rollout" INTEGER NOT NULL DEFAULT 100 CHECK (("rollout") >= 0) CHECK (("rollout") <= 100),
  "variantKey" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("flagId", "environmentId"),
  FOREIGN KEY ("flagId") REFERENCES "flag" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("environmentId") REFERENCES "environment" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "flag_override__new" ("id", "flagId", "environmentId", "isEnabled", "rollout", "variantKey", "createdAt", "updatedAt")
  SELECT "id", "flagId", "environmentId", "isEnabled", "rollout", "variantKey", "createdAt", "updatedAt" FROM "flag_override";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of flag_override lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "flag_override__new") = (SELECT count(*) FROM "flag_override") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "flag_override";
ALTER TABLE "flag_override__new" RENAME TO "flag_override";

-- recreate indexes for "flag_override"
CREATE INDEX IF NOT EXISTS "idx_flag_override_environmentId" ON "flag_override" ("environmentId");

-- rebuild "job" — full table reconstruction required
CREATE TABLE "job__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "appId" TEXT,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'oneShot',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "command" TEXT,
  "cronExpression" TEXT,
  "timeoutSeconds" INTEGER NOT NULL DEFAULT 300 CHECK (("timeoutSeconds") >= 5) CHECK (("timeoutSeconds") <= 3600),
  "retryLimit" INTEGER NOT NULL DEFAULT 3,
  "retryCount" INTEGER NOT NULL DEFAULT 0,
  "lastRunAt" TEXT,
  "lastRunStatus" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('oneShot', 'scheduled')),
  CHECK ("status" IN ('pending', 'running', 'failed', 'cancelled')),
  CHECK ("lastRunStatus" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("appId") REFERENCES "app" ("id")
) STRICT;

INSERT INTO "job__new" ("id", "workspaceId", "appId", "name", "kind", "status", "command", "cronExpression", "timeoutSeconds", "retryLimit", "retryCount", "lastRunAt", "lastRunStatus", "createdAt", "updatedAt", "deletedAt")
  SELECT "id", "workspaceId", "appId", "name", "kind", "status", "command", "cronExpression", "timeoutSeconds", "retryLimit", "retryCount", "lastRunAt", "lastRunStatus", "createdAt", "updatedAt", "deletedAt" FROM "job";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of job lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "job__new") = (SELECT count(*) FROM "job") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "job";
ALTER TABLE "job__new" RENAME TO "job";

-- recreate indexes for "job"
CREATE INDEX IF NOT EXISTS "idx_job_workspaceId" ON "job" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_job_appId" ON "job" ("appId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_job_deletedAt" ON "job" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "dashboard_tile" — full table reconstruction required
CREATE TABLE "dashboard_tile__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "dashboardId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "serverId" TEXT,
  "appId" TEXT,
  "config" TEXT NOT NULL DEFAULT '{}',
  "cols" INTEGER NOT NULL DEFAULT 1 CHECK (("cols") >= 1) CHECK (("cols") <= 3),
  "position" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('serverFleet', 'serverHealth', 'appStatus', 'deployFeed', 'jobHistory', 'activityFeed', 'alertStatus', 'serviceHealth', 'statCounter')),
  FOREIGN KEY ("dashboardId") REFERENCES "dashboard" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE SET NULL,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE SET NULL
) STRICT;

INSERT INTO "dashboard_tile__new" ("id", "dashboardId", "kind", "serverId", "appId", "config", "cols", "position", "createdAt", "updatedAt")
  SELECT "id", "dashboardId", "kind", "serverId", "appId", "config", "cols", "position", "createdAt", "updatedAt" FROM "dashboard_tile";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of dashboard_tile lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "dashboard_tile__new") = (SELECT count(*) FROM "dashboard_tile") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "dashboard_tile";
ALTER TABLE "dashboard_tile__new" RENAME TO "dashboard_tile";

-- recreate indexes for "dashboard_tile"
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_dashboardId" ON "dashboard_tile" ("dashboardId");
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_serverId" ON "dashboard_tile" ("serverId");
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_appId" ON "dashboard_tile" ("appId");

-- rebuild "hub_config" — full table reconstruction required
CREATE TABLE "hub_config__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'hub',
  "installId" TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "logoUrl" TEXT,
  "heartbeatTimeoutSeconds" INTEGER NOT NULL DEFAULT 120 CHECK (("heartbeatTimeoutSeconds") >= 30) CHECK (("heartbeatTimeoutSeconds") <= 3600),
  "isTwoFactorRequiredForOwners" INTEGER NOT NULL DEFAULT 0,
  "isApiKeyAuthAllowed" INTEGER NOT NULL DEFAULT 1,
  "isBotUserAllowed" INTEGER NOT NULL DEFAULT 1,
  "backupKeepLocalCount" INTEGER NOT NULL DEFAULT 7 CHECK (("backupKeepLocalCount") >= 1) CHECK (("backupKeepLocalCount") <= 1000),
  "backupKeepLocalDays" INTEGER CHECK (("backupKeepLocalDays") >= 1) CHECK (("backupKeepLocalDays") <= 3650),
  "backupKeepRemoteCount" INTEGER NOT NULL DEFAULT 7 CHECK (("backupKeepRemoteCount") >= 1) CHECK (("backupKeepRemoteCount") <= 1000),
  "backupKeepRemoteDays" INTEGER CHECK (("backupKeepRemoteDays") >= 1) CHECK (("backupKeepRemoteDays") <= 3650),
  "retentionCheckDays" INTEGER NOT NULL DEFAULT 30 CHECK (("retentionCheckDays") >= 1) CHECK (("retentionCheckDays") <= 3650),
  "retentionEventDays" INTEGER NOT NULL DEFAULT 90 CHECK (("retentionEventDays") >= 1) CHECK (("retentionEventDays") <= 3650),
  "retentionAlertDays" INTEGER NOT NULL DEFAULT 90 CHECK (("retentionAlertDays") >= 1) CHECK (("retentionAlertDays") <= 3650),
  "retentionNotificationDays" INTEGER NOT NULL DEFAULT 90 CHECK (("retentionNotificationDays") >= 1) CHECK (("retentionNotificationDays") <= 3650),
  "encryptionKeyEscrowedAt" TEXT,
  "encryptionKeyFingerprint" TEXT,
  "appId" TEXT UNIQUE,
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "version" INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE SET NULL
) STRICT;

INSERT INTO "hub_config__new" ("id", "installId", "logoUrl", "heartbeatTimeoutSeconds", "isTwoFactorRequiredForOwners", "isApiKeyAuthAllowed", "isBotUserAllowed", "backupKeepLocalCount", "backupKeepLocalDays", "backupKeepRemoteCount", "backupKeepRemoteDays", "retentionCheckDays", "retentionEventDays", "retentionAlertDays", "retentionNotificationDays", "encryptionKeyEscrowedAt", "encryptionKeyFingerprint", "appId", "updatedAt", "version")
  SELECT "id", "installId", "logoUrl", "heartbeatTimeoutSeconds", "isTwoFactorRequiredForOwners", "isApiKeyAuthAllowed", "isBotUserAllowed", "backupKeepLocalCount", "backupKeepLocalDays", "backupKeepRemoteCount", "backupKeepRemoteDays", "retentionCheckDays", "retentionEventDays", "retentionAlertDays", "retentionNotificationDays", "encryptionKeyEscrowedAt", "encryptionKeyFingerprint", "appId", "updatedAt", "version" FROM "hub_config";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of hub_config lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "hub_config__new") = (SELECT count(*) FROM "hub_config") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "hub_config";
ALTER TABLE "hub_config__new" RENAME TO "hub_config";

COMMIT;
PRAGMA foreign_keys = ON;