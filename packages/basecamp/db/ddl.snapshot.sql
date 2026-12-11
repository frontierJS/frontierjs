-- Schema snapshot — DDL  [32m✓[0m  ddl.snapshot.sql  [2m(85.4kb)[0m
  [2m80 models · 2 databases[0m
s — the tables, indexes, triggers and views a fresh
-- database is given. Do not edit; regenerate and read the diff. Columns are
-- emitted verbatim camelCase and DateTime as ISO-8601 TEXT, so hand-written SQL
-- binds to exactly these names and nothing else in an app can see one move.
-- Fragments an app merges at runtime are not in this file.
--
-- 80 models · 2 databases

-- ─── database main · sqlite ──────────────────────────────────────────────
-- @@external, managed outside litestone: conduit_targets, conduit_receipts
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS "verification" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "purpose" TEXT NOT NULL,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL UNIQUE,
  "provider" TEXT,
  "subject" TEXT,
  "userId" TEXT,
  "secret" TEXT,
  "registrant" TEXT,
  "code" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("purpose" IN ('passwordReset', 'emailVerify', 'oauthLink', 'magicLink', 'emailChange', 'registration', 'invitation'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_verification_purpose_identifier" ON "verification" ("purpose", "identifier");
CREATE INDEX IF NOT EXISTS "idx_verification_expiresAt" ON "verification" ("expiresAt");

-- A login that is half done.
-- 
-- The password was right and there is a second factor, so the caller holds a
-- ticket and no session. It is its own model rather than a fifth
-- `VerificationPurpose` for the reason `OauthFlow` below is not one either:
-- nobody is proving control of an ADDRESS here — there is no `identifier` and
-- the address was settled a step ago. Three answers to what a column means is
-- three tables wearing one name (`FJS-D261`).
-- 
-- `attempts` is the whole of what stands between a six-digit code and a
-- million guesses, so it is counted on the row rather than in a limiter: a
-- process-local count is reset by a redeploy and is not shared by two
-- instances, and this is the one table where both of those are an authorization
-- bypass rather than a slow path.
CREATE TABLE IF NOT EXISTS "login_challenge" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "userId" TEXT NOT NULL,
  "value" TEXT NOT NULL UNIQUE,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_login_challenge_userId" ON "login_challenge" ("userId");
CREATE INDEX IF NOT EXISTS "idx_login_challenge_expiresAt" ON "login_challenge" ("expiresAt");

-- An authorization in flight.
-- 
-- `Oauth` and not `OAuth`, for the reason basecamp's `ThreeCX` is not `3CX`:
-- the accessor is the model name with its first character lowered and nothing
-- else, so `OAuthFlow` would be reached as `db.oAuthFlow`.
-- 
-- NOT a Verification, and the reuse was the mistake: nobody is proving
-- anything here, there is no address yet and there may be no account at the
-- end of it. `state` is a CSRF token echoed back by a redirect rather than a
-- secret sent to a person, its life is minutes rather than hours, and it
-- carries a PKCE verifier that no other row in this schema has a use for.
-- Three different answers to what a column means is three tables wearing one
-- name.
CREATE TABLE IF NOT EXISTS "oauth_flow" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "state" TEXT NOT NULL UNIQUE,
  "provider" TEXT NOT NULL,
  "verifier" TEXT NOT NULL,
  "returnTo" TEXT,
  "invitation" TEXT,
  "grant" TEXT,
  "initiator" TEXT,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_oauth_flow_expiresAt" ON "oauth_flow" ("expiresAt");

CREATE TABLE IF NOT EXISTS "metric_series" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "labels" TEXT NOT NULL DEFAULT '{}',
  "labelsKey" TEXT NOT NULL UNIQUE,
  "type" TEXT NOT NULL DEFAULT 'gauge',
  "unit" TEXT,
  "lastSeenAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("type" IN ('counter', 'gauge', 'histogram'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_metric_series_name" ON "metric_series" ("name");
CREATE INDEX IF NOT EXISTS "idx_metric_series_lastSeenAt" ON "metric_series" ("lastSeenAt");

CREATE TABLE IF NOT EXISTS "account" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "kind" TEXT NOT NULL DEFAULT 'organization',
  "status" TEXT NOT NULL DEFAULT 'active',
  "slug" TEXT NOT NULL UNIQUE,
  "displayName" TEXT NOT NULL,
  "avatarUrl" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('individual', 'organization')),
  CHECK ("status" IN ('active', 'suspended'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_account_deletedAt" ON "account" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "outpost_nonce" (
  "nonce" TEXT NOT NULL PRIMARY KEY,
  "seenAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_outpost_nonce_seenAt" ON "outpost_nonce" ("seenAt");

CREATE TABLE IF NOT EXISTS "network" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'mesh',
  "cidr" TEXT NOT NULL DEFAULT '10.0.0.0/16',
  "providerKind" TEXT NOT NULL DEFAULT 'netbird',
  "config" TEXT NOT NULL DEFAULT '{}',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('mesh', 'vpc')),
  CHECK ("providerKind" IN ('netbird', 'tailscale', 'wireguard')),
  UNIQUE ("workspaceId", "slug")
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_network_deletedAt" ON "network" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "blueprint" (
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
  "port" INTEGER,
  "volumePath" TEXT,
  "extraVolumes" TEXT NOT NULL DEFAULT '[]',
  "healthCheck" TEXT,
  "cpuLimit" REAL,
  "memLimitMb" INTEGER,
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
CREATE INDEX IF NOT EXISTS "idx_blueprint_category" ON "blueprint" ("category");

CREATE TABLE IF NOT EXISTS "metric_point" (
  "seriesId" TEXT NOT NULL,
  "at" INTEGER NOT NULL,
  "value" REAL NOT NULL,
  PRIMARY KEY ("seriesId", "at"),
  FOREIGN KEY ("seriesId") REFERENCES "metric_series" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "metric_hour" (
  "seriesId" TEXT NOT NULL,
  "hour" INTEGER NOT NULL,
  "min" REAL NOT NULL,
  "max" REAL NOT NULL,
  "sum" REAL NOT NULL,
  "count" INTEGER NOT NULL,
  "increase" REAL,
  PRIMARY KEY ("seriesId", "hour"),
  FOREIGN KEY ("seriesId") REFERENCES "metric_series" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "user" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "email" TEXT NOT NULL UNIQUE,
  "name" TEXT,
  "isEmailVerified" INTEGER NOT NULL DEFAULT 0,
  "accountId" TEXT,
  "kind" TEXT NOT NULL DEFAULT 'user',
  "status" TEXT NOT NULL DEFAULT 'pendingVerification',
  "username" TEXT,
  "nickname" TEXT,
  "avatarUrl" TEXT,
  "isSystemAdmin" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('user', 'bot', 'peer')),
  CHECK ("status" IN ('pendingVerification', 'active', 'suspended')),
  UNIQUE ("accountId", "username"),
  FOREIGN KEY ("accountId") REFERENCES "account" ("id")
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_user_accountId" ON "user" ("accountId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_user_email" ON "user" ("email") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_user_deletedAt" ON "user" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "workspace" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "accountId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "kind" TEXT NOT NULL DEFAULT 'team',
  "settings" TEXT NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'active',
  "expiresAt" TEXT,
  "ingressSecretId" TEXT,
  "ingressZoneId" TEXT,
  "ingressZone" TEXT,
  "ingressCertSecretId" TEXT,
  "ingressCertExpiresAt" TEXT,
  "pushTopic" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('personal', 'team', 'enterprise', 'demo')),
  CHECK ("status" IN ('active', 'suspended')),
  CHECK ((ingressSecretId IS NULL) = (ingressZoneId IS NULL)),
  CHECK ((ingressSecretId IS NULL) = (ingressZone IS NULL)),
  CHECK ((ingressCertSecretId IS NULL) = (ingressCertExpiresAt IS NULL)),
  CHECK ((kind = 'demo') = (expiresAt IS NOT NULL)),
  FOREIGN KEY ("accountId") REFERENCES "account" ("id")
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_workspace_accountId" ON "workspace" ("accountId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_workspace_deletedAt" ON "workspace" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "blueprint_param" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "blueprintId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "hint" TEXT,
  "defaultValue" TEXT,
  "isRequired" INTEGER NOT NULL DEFAULT 0,
  "isSecret" INTEGER NOT NULL DEFAULT 0,
  "generate" TEXT,
  "generateLength" INTEGER,
  "validRegex" TEXT,
  "position" INTEGER NOT NULL DEFAULT 0,
  CHECK ("generate" IN ('randomHex', 'randomAlphanumeric', 'randomBase64', 'uuid', 'ntfyToken')),
  UNIQUE ("blueprintId", "key"),
  CHECK (generate IS NULL OR generate IN ('uuid', 'ntfyToken') OR generateLength IS NOT NULL),
  CHECK (generate IS NULL OR generate NOT IN ('uuid', 'ntfyToken') OR generateLength IS NULL),
  FOREIGN KEY ("blueprintId") REFERENCES "blueprint" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_blueprint_param_blueprintId" ON "blueprint_param" ("blueprintId");

CREATE TABLE IF NOT EXISTS "credential" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "label" TEXT,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "tokenExpiresAt" TEXT,
  "scope" TEXT,
  "totpLastStep" INTEGER,
  "isLinked" INTEGER,
  "clientId" TEXT,
  "redirectUri" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_credential_userId_type" ON "credential" ("userId", "type");
CREATE INDEX IF NOT EXISTS "idx_credential_type_value" ON "credential" ("type", "value");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_credential_type_value" ON "credential" ("type", "value") WHERE ((("type" != 'password' AND "type" != 'totp') AND "type" != 'totpPending') AND "type" != 'recoveryCode');

CREATE TABLE IF NOT EXISTS "session" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "userId" TEXT NOT NULL,
  "token" TEXT UNIQUE,
  "expiresAt" TEXT NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "isEnrollmentOnly" INTEGER NOT NULL DEFAULT 0,
  "reauthenticatedAt" TEXT,
  "impersonatingUserId" TEXT,
  "impersonationReason" TEXT,
  "impersonationEndsAt" TEXT,
  "clientId" TEXT,
  "refreshToken" TEXT UNIQUE,
  "previousRefreshToken" TEXT,
  "rotatedAt" TEXT,
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_session_userId" ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "idx_session_expiresAt" ON "session" ("expiresAt");

CREATE TABLE IF NOT EXISTS "notification" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "data" TEXT NOT NULL,
  "subjectType" TEXT,
  "subjectId" TEXT,
  "deliveryKey" TEXT,
  "readAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("subjectType" IN ('Deployment', 'Alert', 'JobRun', 'Server', 'Workspace', 'Monitor', 'App')),
  UNIQUE ("userId", "type", "deliveryKey"),
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_notification_userId_readAt" ON "notification" ("userId", "readAt");
CREATE INDEX IF NOT EXISTS "idx_notification_createdAt" ON "notification" ("createdAt");

CREATE TABLE IF NOT EXISTS "notification_preference" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "userId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "email" INTEGER NOT NULL DEFAULT 0,
  "inApp" INTEGER NOT NULL DEFAULT 1,
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('DeploySuccess', 'DeployFailed', 'AlertFiring', 'AlertResolved', 'ServerUnreachable', 'MonitorDown', 'MonitorUp', 'PostureFailed', 'HubPostureFailed', 'DependencyVulnerable', 'MemberJoined', 'JobFailed', 'WeeklyDigest', 'ReplicaFound', 'MonitorCertExpiring', 'AppBackupFailed', 'AppCrashed', 'Reminder')),
  UNIQUE ("userId", "kind"),
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_notification_preference_userId" ON "notification_preference" ("userId");

CREATE TABLE IF NOT EXISTS "flow" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "currentVersion" INTEGER,
  "ownerId" TEXT NOT NULL,
  "runsPerMinute" INTEGER,
  "maxWrites" INTEGER NOT NULL DEFAULT 1000,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "workspaceId" TEXT NOT NULL,
  "deletedAt" TEXT,
  CHECK ("status" IN ('draft', 'active', 'paused', 'archived')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_flow_status" ON "flow" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_ownerId" ON "flow" ("ownerId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_workspaceId" ON "flow" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flow_deletedAt" ON "flow" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "flow_credential" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "auth" TEXT NOT NULL DEFAULT 'none',
  "header" TEXT,
  "encoding" TEXT DEFAULT 'json',
  "secret" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "workspaceId" TEXT NOT NULL,
  CHECK ("auth" IN ('none', 'bearer', 'apiKey', 'hmac')),
  UNIQUE ("workspaceId", "name"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "kv_entry" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "scope" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" TEXT,
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "workspaceId" TEXT NOT NULL,
  UNIQUE ("workspaceId", "scope", "key"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_kv_entry_expiresAt" ON "kv_entry" ("expiresAt");

CREATE TABLE IF NOT EXISTS "workspace_member" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'viewer',
  "capabilities" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("capabilities") AND json_type("capabilities") = 'array'),
  "invitedBy" TEXT,
  "invitedAt" TEXT,
  "acceptedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("role" IN ('viewer', 'billing', 'developer', 'admin', 'owner')),
  UNIQUE ("workspaceId", "userId"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_workspace_member_userId" ON "workspace_member" ("userId");

CREATE TABLE IF NOT EXISTS "invitation" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'developer',
  "token" TEXT NOT NULL UNIQUE,
  "expiresAt" TEXT NOT NULL,
  "invitedBy" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("role" IN ('viewer', 'billing', 'developer', 'admin', 'owner')),
  UNIQUE ("workspaceId", "email"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_invitation_workspaceId" ON "invitation" ("workspaceId");

CREATE TABLE IF NOT EXISTS "secret" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'generic',
  "data" TEXT NOT NULL DEFAULT '{}',
  "verifiedAt" TEXT,
  "verifyError" TEXT,
  "createdBy" TEXT,
  "providerKind" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('sshKey', 'providerKey', 'registryAuth', 'tlsCert', 'notification', 'backup', 'generic')),
  CHECK ("providerKind" IN ('custom', 'hetzner', 'digitalocean', 'cloudflare', 'github', 'anthropic')),
  UNIQUE ("workspaceId", "name"),
  CHECK (kind != 'providerKey' OR providerKind IS NOT NULL),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_secret_workspaceId_providerKind" ON "secret" ("workspaceId", "providerKind") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_secret_deletedAt" ON "secret" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "api_key" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "credentialId" TEXT,
  "publicKey" TEXT,
  "name" TEXT NOT NULL,
  "tokenHint" TEXT NOT NULL,
  "scopes" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("scopes") AND json_type("scopes") = 'array'),
  "expiresAt" TEXT,
  "revokedAt" TEXT,
  "lastUsedAt" TEXT,
  "totalUses" INTEGER NOT NULL DEFAULT 0,
  "usageDate" TEXT,
  "usesOnDate" INTEGER NOT NULL DEFAULT 0,
  "createdBy" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("workspaceId", "name"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_api_key_credentialId" ON "api_key" ("credentialId");
CREATE INDEX IF NOT EXISTS "idx_api_key_userId" ON "api_key" ("userId");

CREATE TABLE IF NOT EXISTS "server" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "role" TEXT NOT NULL DEFAULT 'general',
  "providerKind" TEXT NOT NULL DEFAULT 'custom',
  "providerSecretId" TEXT,
  "providerServerId" TEXT,
  "registerMethod" TEXT NOT NULL DEFAULT 'imported',
  "region" TEXT NOT NULL DEFAULT 'custom',
  "ipAddress" TEXT,
  "ipv6Address" TEXT,
  "sshPort" INTEGER NOT NULL DEFAULT 22,
  "sshUser" TEXT NOT NULL DEFAULT 'root',
  "sshKeyId" TEXT,
  "outpostVersion" TEXT,
  "lastHeartbeatAt" TEXT,
  "enrollTokenHash" TEXT,
  "enrollExpiresAt" TEXT,
  "outpostPublicKey" TEXT,
  "outpostCert" TEXT,
  "plan" TEXT NOT NULL DEFAULT '{}',
  "actualSpecs" TEXT,
  "health" TEXT,
  "dockerState" TEXT,
  "replication" TEXT,
  "runtime" TEXT,
  "backupPolicy" TEXT,
  "backupReading" TEXT,
  "labels" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("status" IN ('pending', 'provisioning', 'installing', 'online', 'unreachable', 'draining', 'stopped', 'destroying', 'destroyed')),
  CHECK ("role" IN ('general', 'build', 'database', 'gateway', 'worker')),
  CHECK ("providerKind" IN ('custom', 'hetzner', 'digitalocean')),
  CHECK ("registerMethod" IN ('imported', 'provisioned', 'adopted')),
  UNIQUE ("workspaceId", "slug"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_server_workspaceId" ON "server" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_server_status" ON "server" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_server_lastHeartbeatAt" ON "server" ("lastHeartbeatAt") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_server_deletedAt" ON "server" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "project" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active',
  "tags" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("tags") AND json_type("tags") = 'array'),
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("status" IN ('active', 'archived')),
  UNIQUE ("workspaceId", "slug"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_project_workspaceId" ON "project" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_project_deletedAt" ON "project" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "recipe" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "script" TEXT NOT NULL,
  "timeoutSeconds" INTEGER NOT NULL DEFAULT 300,
  "lastRunAt" TEXT,
  "runCount" INTEGER NOT NULL DEFAULT 0,
  "createdBy" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  UNIQUE ("workspaceId", "slug"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_recipe_workspaceId" ON "recipe" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_recipe_deletedAt" ON "recipe" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "flag" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "description" TEXT,
  "type" TEXT NOT NULL DEFAULT 'boolean',
  "tags" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("tags") AND json_type("tags") = 'array'),
  "variants" TEXT NOT NULL DEFAULT '[]',
  "isEnabled" INTEGER NOT NULL DEFAULT 0,
  "rollout" INTEGER NOT NULL DEFAULT 100,
  "createdBy" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("type" IN ('boolean', 'variant')),
  UNIQUE ("workspaceId", "key"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_flag_workspaceId" ON "flag" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_flag_deletedAt" ON "flag" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "notification_channel" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "config" TEXT NOT NULL DEFAULT '{}',
  "secretId" TEXT,
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "isPagedForFleet" INTEGER NOT NULL DEFAULT 1,
  "lastTestAt" TEXT,
  "lastDeliveryAt" TEXT,
  "lastError" TEXT,
  "lastErrorAt" TEXT,
  "createdBy" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("kind" IN ('slack', 'pagerduty', 'email', 'webhook', 'chat')),
  UNIQUE ("workspaceId", "name"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_notification_channel_workspaceId" ON "notification_channel" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_notification_channel_deletedAt" ON "notification_channel" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "backup_destination" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "region" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "prefix" TEXT NOT NULL DEFAULT '',
  "secretId" TEXT,
  "lastTestAt" TEXT,
  "lockDays" INTEGER,
  "lockAttestedAt" TEXT,
  "createdBy" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  UNIQUE ("workspaceId", "name"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_backup_destination_workspaceId" ON "backup_destination" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_backup_destination_deletedAt" ON "backup_destination" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "alert_rule" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "severity" TEXT NOT NULL DEFAULT 'warning',
  "metricName" TEXT NOT NULL,
  "operator" TEXT NOT NULL DEFAULT 'gt',
  "threshold" REAL NOT NULL,
  "forMinutes" INTEGER NOT NULL DEFAULT 0,
  "clearForMinutes" INTEGER NOT NULL DEFAULT 0,
  "refireAfterMinutes" INTEGER NOT NULL DEFAULT 0,
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "snoozedUntil" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("severity" IN ('info', 'warning', 'critical')),
  CHECK ("operator" IN ('gt', 'gte', 'lt', 'lte')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_alert_rule_workspaceId" ON "alert_rule" ("workspaceId");

CREATE TABLE IF NOT EXISTS "monitor" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "appId" TEXT,
  "isManaged" INTEGER NOT NULL DEFAULT 0,
  "url" TEXT NOT NULL,
  "method" TEXT NOT NULL DEFAULT 'GET',
  "headers" TEXT NOT NULL DEFAULT '{}',
  "body" TEXT,
  "intervalSeconds" INTEGER NOT NULL DEFAULT 120,
  "retries" INTEGER NOT NULL DEFAULT 2,
  "retryIntervalSeconds" INTEGER NOT NULL DEFAULT 120,
  "timeoutMs" INTEGER NOT NULL DEFAULT 10000,
  "acceptedStatus" TEXT NOT NULL DEFAULT '200-299',
  "maxRedirects" INTEGER NOT NULL DEFAULT 10,
  "isTlsIgnored" INTEGER NOT NULL DEFAULT 0,
  "isInverted" INTEGER NOT NULL DEFAULT 0,
  "resendEvery" INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS "idx_monitor_workspaceId" ON "monitor" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_monitor_status_nextCheckAt" ON "monitor" ("status", "nextCheckAt");
CREATE INDEX IF NOT EXISTS "idx_monitor_appId_isManaged" ON "monitor" ("appId", "isManaged");

CREATE TABLE IF NOT EXISTS "dashboard" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "icon" TEXT,
  "isPinned" INTEGER NOT NULL DEFAULT 0,
  "createdBy" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  UNIQUE ("workspaceId", "slug"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_dashboard_workspaceId" ON "dashboard" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_dashboard_deletedAt" ON "dashboard" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "audit_event" (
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
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_audit_event_workspaceId" ON "audit_event" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_audit_event_subjectType_subjectId" ON "audit_event" ("subjectType", "subjectId");

CREATE TABLE IF NOT EXISTS "registry_image" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "repository" TEXT NOT NULL,
  "tag" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL DEFAULT 0,
  "isInUse" INTEGER NOT NULL DEFAULT 0,
  "pushedAt" TEXT,
  "pushedBy" TEXT,
  "observedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("workspaceId", "repository", "tag"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_registry_image_workspaceId" ON "registry_image" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_registry_image_workspaceId_repository" ON "registry_image" ("workspaceId", "repository");

CREATE TABLE IF NOT EXISTS "dependency" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "latest" TEXT,
  "deprecation" TEXT,
  "advisories" TEXT NOT NULL DEFAULT '{}',
  "checkedAt" TEXT,
  "checkError" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("workspaceId", "name"),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_dependency_workspaceId" ON "dependency" ("workspaceId");

CREATE TABLE IF NOT EXISTS "reminder" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "subjectType" TEXT,
  "subjectId" TEXT,
  "note" TEXT NOT NULL,
  "at" TEXT NOT NULL,
  "firedAt" TEXT,
  "cancelledAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("subjectType" IN ('Deployment', 'Alert', 'JobRun', 'Server', 'Workspace', 'Monitor', 'App')),
  FOREIGN KEY ("workspaceId") REFERENCES "workspace" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_reminder_workspaceId" ON "reminder" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_reminder_userId_at" ON "reminder" ("userId", "at");
CREATE INDEX IF NOT EXISTS "idx_reminder_firedAt_cancelledAt_at" ON "reminder" ("firedAt", "cancelledAt", "at");

CREATE TABLE IF NOT EXISTS "flow_version" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "flowId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "definition" TEXT NOT NULL,
  "authorId" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("flowId", "version"),
  FOREIGN KEY ("flowId") REFERENCES "flow" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "flow_layout" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "flowId" TEXT NOT NULL UNIQUE,
  "layout" TEXT NOT NULL DEFAULT '{}',
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY ("flowId") REFERENCES "flow" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "server_event" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "noticeOwedAt" TEXT,
  CHECK ("kind" IN ('created', 'removed', 'drainStarted', 'drainCancelled', 'provisionRequested', 'provisionCreated', 'provisionReady', 'provisionTimeout', 'destroyRequested', 'destroyFinished', 'enrollmentIssued', 'syncRequested', 'statusSynced', 'statusSyncIgnored', 'syncFailed', 'syncNoAccount', 'syncUnsupported', 'syncUnrecognized', 'backupsReadFailed', 'backupsSet', 'backupsRestored', 'backupsRestoreFailed', 'adopted', 'cameOnline', 'unreachable', 'rebooted', 'containerCrashLooping', 'containerRecovered', 'unitFailed', 'unitRestored', 'recipeRan', 'recipeFailed', 'cleanupQueued', 'cleanupRan', 'cleanupFailed', 'patchQueued', 'patchUpgraded', 'patchRebooting', 'patchFailed', 'patchFinished', 'volumeRemoved', 'volumesPruned', 'appRetired', 'archiveDiscarded', 'postureFailed', 'postureRestored')),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_server_event_serverId" ON "server_event" ("serverId");
CREATE INDEX IF NOT EXISTS "idx_server_event_noticeOwedAt" ON "server_event" ("noticeOwedAt");

CREATE TABLE IF NOT EXISTS "volume" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'volume',
  "driver" TEXT NOT NULL DEFAULT 'local',
  "mountPoint" TEXT,
  "sizeBytes" INTEGER NOT NULL DEFAULT 0,
  "isInUse" INTEGER NOT NULL DEFAULT 0,
  "containers" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("containers") AND json_type("containers") = 'array'),
  "dockerCreatedAt" TEXT,
  "discoveredAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "lastSeenAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('volume', 'bind')),
  UNIQUE ("serverId", "name"),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_volume_serverId" ON "volume" ("serverId");

CREATE TABLE IF NOT EXISTS "server_network" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "networkId" TEXT NOT NULL,
  "ipAddress" TEXT,
  "joinedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("serverId", "networkId"),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("networkId") REFERENCES "network" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_server_network_networkId" ON "server_network" ("networkId");

CREATE TABLE IF NOT EXISTS "disk_usage" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "imagesTotal" INTEGER NOT NULL DEFAULT 0,
  "imagesUnused" INTEGER NOT NULL DEFAULT 0,
  "imagesDangling" INTEGER NOT NULL DEFAULT 0,
  "imageBytes" INTEGER NOT NULL DEFAULT 0,
  "imagesReclaimableBytes" INTEGER NOT NULL DEFAULT 0,
  "containersRunning" INTEGER NOT NULL DEFAULT 0,
  "containersStopped" INTEGER NOT NULL DEFAULT 0,
  "containersReclaimableBytes" INTEGER NOT NULL DEFAULT 0,
  "buildCacheBytes" INTEGER NOT NULL DEFAULT 0,
  "buildCacheReclaimableBytes" INTEGER NOT NULL DEFAULT 0,
  "reportedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("serverId"),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "server_posture" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "at" TEXT NOT NULL,
  "readings" TEXT NOT NULL DEFAULT '{}',
  "controls" TEXT NOT NULL DEFAULT '[]',
  "failing" INTEGER NOT NULL DEFAULT 0,
  "unknown" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_server_posture_serverId_at" ON "server_posture" ("serverId", "at");

CREATE TABLE IF NOT EXISTS "maintenance_run" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "serverId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "targets" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("targets") AND json_type("targets") = 'array'),
  "keepImages" INTEGER NOT NULL DEFAULT 3,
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
CREATE INDEX IF NOT EXISTS "idx_maintenance_run_serverId" ON "maintenance_run" ("serverId");

CREATE TABLE IF NOT EXISTS "environment" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "projectId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "tier" TEXT NOT NULL DEFAULT 'development',
  "isProtected" INTEGER NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("tier" IN ('development', 'test', 'preview', 'staging', 'production')),
  UNIQUE ("projectId", "slug"),
  FOREIGN KEY ("projectId") REFERENCES "project" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_environment_projectId" ON "environment" ("projectId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_environment_deletedAt" ON "environment" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "recipe_run" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "recipeId" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "script" TEXT NOT NULL,
  "requestedBy" TEXT,
  "exitCode" INTEGER,
  "stdout" TEXT,
  "stderr" TEXT,
  "error" TEXT,
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("recipeId") REFERENCES "recipe" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_recipe_run_recipeId" ON "recipe_run" ("recipeId");
CREATE INDEX IF NOT EXISTS "idx_recipe_run_serverId" ON "recipe_run" ("serverId");

CREATE TABLE IF NOT EXISTS "alert_rule_channel" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "ruleId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("ruleId", "channelId"),
  FOREIGN KEY ("ruleId") REFERENCES "alert_rule" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("channelId") REFERENCES "notification_channel" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_alert_rule_channel_channelId" ON "alert_rule_channel" ("channelId");

CREATE TABLE IF NOT EXISTS "alert" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "ruleId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'firing',
  "severity" TEXT NOT NULL,
  "subjectType" TEXT NOT NULL,
  "subjectId" TEXT NOT NULL,
  "valueAtTrigger" REAL NOT NULL DEFAULT 0,
  "message" TEXT NOT NULL,
  "firedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "resolvedAt" TEXT,
  "acknowledgedBy" TEXT,
  "acknowledgedAt" TEXT,
  CHECK ("status" IN ('firing', 'resolved')),
  CHECK ("severity" IN ('info', 'warning', 'critical')),
  CHECK ("subjectType" IN ('server', 'volume', 'series')),
  FOREIGN KEY ("ruleId") REFERENCES "alert_rule" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_alert_ruleId" ON "alert" ("ruleId");
CREATE INDEX IF NOT EXISTS "idx_alert_status" ON "alert" ("status");

CREATE TABLE IF NOT EXISTS "monitor_check" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "monitorId" TEXT NOT NULL,
  "at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "isOk" INTEGER NOT NULL,
  "statusCode" INTEGER,
  "latencyMs" INTEGER,
  "message" TEXT NOT NULL,
  FOREIGN KEY ("monitorId") REFERENCES "monitor" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_monitor_check_monitorId_at" ON "monitor_check" ("monitorId", "at");

CREATE TABLE IF NOT EXISTS "monitor_uptime_day" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "monitorId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "checks" INTEGER NOT NULL,
  "okChecks" INTEGER NOT NULL,
  "avgLatencyMs" INTEGER,
  "maxLatencyMs" INTEGER,
  UNIQUE ("monitorId", "day"),
  FOREIGN KEY ("monitorId") REFERENCES "monitor" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "monitor_event" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "monitorId" TEXT NOT NULL,
  "at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "fromStatus" TEXT NOT NULL,
  "toStatus" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "noticeOwedAt" TEXT,
  CHECK ("fromStatus" IN ('pending', 'up', 'down', 'paused')),
  CHECK ("toStatus" IN ('pending', 'up', 'down', 'paused')),
  FOREIGN KEY ("monitorId") REFERENCES "monitor" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_monitor_event_monitorId_at" ON "monitor_event" ("monitorId", "at");
CREATE INDEX IF NOT EXISTS "idx_monitor_event_noticeOwedAt" ON "monitor_event" ("noticeOwedAt");

CREATE TABLE IF NOT EXISTS "monitor_channel" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "monitorId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("monitorId", "channelId"),
  FOREIGN KEY ("monitorId") REFERENCES "monitor" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("channelId") REFERENCES "notification_channel" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_monitor_channel_channelId" ON "monitor_channel" ("channelId");

CREATE TABLE IF NOT EXISTS "dependency_use" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "dependencyId" TEXT NOT NULL,
  "member" TEXT NOT NULL,
  "memberPath" TEXT NOT NULL DEFAULT '',
  "isPublished" INTEGER NOT NULL DEFAULT 0,
  "kind" TEXT NOT NULL,
  "declared" TEXT NOT NULL,
  "installed" TEXT,
  "observedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('dependency', 'dev', 'peer', 'optional')),
  UNIQUE ("projectId", "member", "dependencyId", "kind"),
  FOREIGN KEY ("projectId") REFERENCES "project" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("dependencyId") REFERENCES "dependency" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_dependency_use_workspaceId" ON "dependency_use" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_dependency_use_projectId" ON "dependency_use" ("projectId");
CREATE INDEX IF NOT EXISTS "idx_dependency_use_dependencyId" ON "dependency_use" ("dependencyId");

CREATE TABLE IF NOT EXISTS "run" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "flowVersionId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "trigger" TEXT,
  "context" TEXT,
  "currentStage" INTEGER NOT NULL DEFAULT 0,
  "actorId" TEXT,
  "startedAt" TEXT,
  "endedAt" TEXT,
  "error" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "heartbeatAt" TEXT,
  CHECK ("status" IN ('pending', 'running', 'waiting', 'completed', 'failed', 'cancelled')),
  FOREIGN KEY ("flowVersionId") REFERENCES "flow_version" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_run_flowVersionId_startedAt" ON "run" ("flowVersionId", "startedAt");
CREATE INDEX IF NOT EXISTS "idx_run_status_createdAt" ON "run" ("status", "createdAt");
CREATE INDEX IF NOT EXISTS "idx_run_status_heartbeatAt" ON "run" ("status", "heartbeatAt");

CREATE TABLE IF NOT EXISTS "app" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "environmentId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'container',
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "source" TEXT NOT NULL DEFAULT '{}',
  "port" INTEGER,
  "containerPort" INTEGER,
  "volumePath" TEXT,
  "extraVolumes" TEXT NOT NULL DEFAULT '[]',
  "healthCheck" TEXT,
  "cpuLimit" REAL,
  "memLimitMb" INTEGER,
  "stopGraceSeconds" INTEGER,
  "healthTimeoutSeconds" INTEGER,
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
CREATE INDEX IF NOT EXISTS "idx_app_workspaceId" ON "app" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_environmentId" ON "app" ("environmentId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_projectId" ON "app" ("projectId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_status" ON "app" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_blueprintId" ON "app" ("blueprintId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_groupId" ON "app" ("groupId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_backupDestinationId" ON "app" ("backupDestinationId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_app_deletedAt" ON "app" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "flag_override" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "flagId" TEXT NOT NULL,
  "environmentId" TEXT NOT NULL,
  "isEnabled" INTEGER NOT NULL DEFAULT 0,
  "rollout" INTEGER NOT NULL DEFAULT 100,
  "variantKey" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("flagId", "environmentId"),
  FOREIGN KEY ("flagId") REFERENCES "flag" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("environmentId") REFERENCES "environment" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_flag_override_environmentId" ON "flag_override" ("environmentId");

CREATE TABLE IF NOT EXISTS "run_step" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "runId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "isFromCache" INTEGER NOT NULL DEFAULT 0,
  "startedAt" TEXT,
  "durationMs" INTEGER,
  "output" TEXT,
  "error" TEXT,
  "logs" TEXT,
  CHECK ("status" IN ('pending', 'running', 'completed', 'failed', 'skipped')),
  UNIQUE ("runId", "nodeId"),
  FOREIGN KEY ("runId") REFERENCES "run" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "wait" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "resumeKey" TEXT NOT NULL UNIQUE,
  "runId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "timeoutAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("runId") REFERENCES "run" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_wait_timeoutAt" ON "wait" ("timeoutAt");
CREATE INDEX IF NOT EXISTS "idx_wait_runId" ON "wait" ("runId");

CREATE TABLE IF NOT EXISTS "variable" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "environmentId" TEXT NOT NULL,
  "appId" TEXT,
  "key" TEXT NOT NULL,
  "isSecret" INTEGER NOT NULL DEFAULT 0,
  "value" TEXT,
  "secretValue" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  UNIQUE ("appId", "key"),
  CHECK (isSecret = 0 OR value IS NULL),
  FOREIGN KEY ("environmentId") REFERENCES "environment" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_variable_environmentId" ON "variable" ("environmentId") WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_variable_environmentId_key" ON "variable" ("environmentId", "key") WHERE "appId" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_variable_deletedAt" ON "variable" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "domain" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "hostname" TEXT NOT NULL,
  "isPrimary" INTEGER NOT NULL DEFAULT 0,
  "redirectTo" TEXT,
  "port" INTEGER NOT NULL DEFAULT 443,
  "isProxied" INTEGER NOT NULL DEFAULT 0,
  "sslMode" TEXT NOT NULL DEFAULT 'fullStrict',
  "certSecretId" TEXT,
  "certKind" TEXT,
  "certIssuedAt" TEXT,
  "certExpiresAt" TEXT,
  "copyCertSecretId" TEXT,
  "copyCertExpiresAt" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("sslMode" IN ('off', 'flexible', 'full', 'fullStrict')),
  CHECK ("certKind" IN ('acme', 'originCa', 'uploaded')),
  UNIQUE ("workspaceId", "hostname"),
  CHECK ((copyCertSecretId IS NULL) = (copyCertExpiresAt IS NULL)),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_domain_appId" ON "domain" ("appId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_domain_deletedAt" ON "domain" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "app_editor" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'edit',
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("role" IN ('edit', 'publish')),
  UNIQUE ("appId", "userId"),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_editor_userId" ON "app_editor" ("userId");

CREATE TABLE IF NOT EXISTS "app_server" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "replicaIndex" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "containerId" TEXT,
  "assignedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "startedAt" TEXT,
  "stoppedAt" TEXT,
  CHECK ("status" IN ('unknown', 'stopped', 'starting', 'running', 'stopping', 'deploying', 'error')),
  UNIQUE ("appId", "serverId", "replicaIndex"),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_server_serverId" ON "app_server" ("serverId");

CREATE TABLE IF NOT EXISTS "app_platform" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "providerSecretId" TEXT NOT NULL,
  "providerKind" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "build" TEXT NOT NULL DEFAULT 'outpost',
  "builderServerId" TEXT,
  "hookUrl" TEXT,
  "receiverSecret" TEXT,
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "liveVersion" TEXT,
  "observedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("providerKind" IN ('cloudflare')),
  CHECK ("build" IN ('outpost', 'platform')),
  CHECK ("status" IN ('unknown', 'stopped', 'starting', 'running', 'stopping', 'deploying', 'error')),
  UNIQUE ("providerKind", "providerAccountId", "name"),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_platform_appId" ON "app_platform" ("appId");
CREATE INDEX IF NOT EXISTS "idx_app_platform_workspaceId" ON "app_platform" ("workspaceId");

CREATE TABLE IF NOT EXISTS "app_copy" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL UNIQUE,
  "serverId" TEXT NOT NULL,
  "cron" TEXT NOT NULL,
  "status" TEXT,
  "asOf" TEXT,
  "error" TEXT,
  "refreshedAt" TEXT,
  "releaseId" TEXT,
  "certError" TEXT,
  "isServingMainAddress" INTEGER NOT NULL DEFAULT 0,
  "requestedBy" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_copy_serverId" ON "app_copy" ("serverId");

CREATE TABLE IF NOT EXISTS "app_network" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "networkId" TEXT NOT NULL,
  "ipAddress" TEXT,
  "dnsName" TEXT,
  "joinedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("appId", "networkId"),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("networkId") REFERENCES "network" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_network_networkId" ON "app_network" ("networkId");

CREATE TABLE IF NOT EXISTS "deployment" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "trigger" TEXT NOT NULL DEFAULT 'button',
  "fromImage" TEXT,
  "toImage" TEXT,
  "commitSha" TEXT,
  "commitMessage" TEXT,
  "branch" TEXT,
  "commitAuthor" TEXT,
  "builtImage" TEXT,
  "imageSha256" TEXT,
  "swap" TEXT,
  "swapReason" TEXT,
  "releaseId" TEXT,
  "schemaHash" TEXT,
  "pivot" TEXT,
  "platformVersion" TEXT,
  "previousDeploymentId" TEXT,
  "configSnapshot" TEXT NOT NULL DEFAULT '{}',
  "triggeredBy" TEXT,
  "queuedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('pending', 'building', 'success', 'failed', 'cancelled', 'rolledBack')),
  CHECK ("trigger" IN ('button', 'push', 'laptop', 'rollback', 'rebind', 'publish', 'freeze', 'observed')),
  CHECK ("swap" IN ('startFirst', 'stopFirst')),
  CHECK ("pivot" IN ('unchanged', 'expand', 'contract', 'unknown')),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("triggeredBy") REFERENCES "user" ("id")
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_deployment_appId" ON "deployment" ("appId");
CREATE INDEX IF NOT EXISTS "idx_deployment_workspaceId" ON "deployment" ("workspaceId");
CREATE INDEX IF NOT EXISTS "idx_deployment_status" ON "deployment" ("status");
CREATE INDEX IF NOT EXISTS "idx_deployment_triggeredBy" ON "deployment" ("triggeredBy");

CREATE TABLE IF NOT EXISTS "job" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "appId" TEXT,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'oneShot',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "command" TEXT,
  "cronExpression" TEXT,
  "timeoutSeconds" INTEGER NOT NULL DEFAULT 300,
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
CREATE INDEX IF NOT EXISTS "idx_job_workspaceId" ON "job" ("workspaceId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_job_appId" ON "job" ("appId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_job_deletedAt" ON "job" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "app_channel" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("appId", "channelId"),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("channelId") REFERENCES "notification_channel" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_channel_channelId" ON "app_channel" ("channelId");

CREATE TABLE IF NOT EXISTS "dashboard_tile" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "dashboardId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "serverId" TEXT,
  "appId" TEXT,
  "config" TEXT NOT NULL DEFAULT '{}',
  "cols" INTEGER NOT NULL DEFAULT 1,
  "position" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('serverFleet', 'serverHealth', 'appStatus', 'deployFeed', 'jobHistory', 'activityFeed', 'alertStatus', 'serviceHealth', 'statCounter')),
  FOREIGN KEY ("dashboardId") REFERENCES "dashboard" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE SET NULL,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE SET NULL
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_dashboardId" ON "dashboard_tile" ("dashboardId");
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_serverId" ON "dashboard_tile" ("serverId");
CREATE INDEX IF NOT EXISTS "idx_dashboard_tile_appId" ON "dashboard_tile" ("appId");

CREATE TABLE IF NOT EXISTS "hub_config" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'hub',
  "installId" TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "logoUrl" TEXT,
  "heartbeatTimeoutSeconds" INTEGER NOT NULL DEFAULT 120,
  "isTwoFactorRequiredForOwners" INTEGER NOT NULL DEFAULT 0,
  "isApiKeyAuthAllowed" INTEGER NOT NULL DEFAULT 1,
  "isBotUserAllowed" INTEGER NOT NULL DEFAULT 1,
  "backupKeepLocalCount" INTEGER NOT NULL DEFAULT 7,
  "backupKeepLocalDays" INTEGER,
  "backupKeepRemoteCount" INTEGER NOT NULL DEFAULT 7,
  "backupKeepRemoteDays" INTEGER,
  "retentionCheckDays" INTEGER NOT NULL DEFAULT 30,
  "retentionEventDays" INTEGER NOT NULL DEFAULT 90,
  "retentionAlertDays" INTEGER NOT NULL DEFAULT 90,
  "retentionNotificationDays" INTEGER NOT NULL DEFAULT 90,
  "encryptionKeyEscrowedAt" TEXT,
  "encryptionKeyFingerprint" TEXT,
  "appId" TEXT UNIQUE,
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "version" INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE SET NULL
) STRICT;

CREATE TABLE IF NOT EXISTS "variable_version" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "variableId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "secretValue" TEXT NOT NULL,
  "revokedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("variableId", "revision"),
  FOREIGN KEY ("variableId") REFERENCES "variable" ("id") ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS "domain_route" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "workspaceId" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "pathPrefix" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  FOREIGN KEY ("domainId") REFERENCES "domain" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_domain_route_appId" ON "domain_route" ("appId") WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_domain_route_domainId_pathPrefix" ON "domain_route" ("domainId", "pathPrefix") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_domain_route_deletedAt" ON "domain_route" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "app_backup" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "serverId" TEXT,
  "destinationId" TEXT,
  "kind" TEXT NOT NULL DEFAULT 'manual',
  "deploymentId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "sizeBytes" INTEGER,
  "fileCount" INTEGER,
  "location" TEXT,
  "error" TEXT,
  "sha256" TEXT,
  "requestedBy" TEXT,
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('manual', 'scheduled', 'found', 'release')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("destinationId") REFERENCES "backup_destination" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("deploymentId") REFERENCES "deployment" ("id") ON DELETE SET NULL
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_backup_appId" ON "app_backup" ("appId");
CREATE INDEX IF NOT EXISTS "idx_app_backup_serverId" ON "app_backup" ("serverId");
CREATE INDEX IF NOT EXISTS "idx_app_backup_destinationId" ON "app_backup" ("destinationId");
CREATE INDEX IF NOT EXISTS "idx_app_backup_deploymentId" ON "app_backup" ("deploymentId");

CREATE TABLE IF NOT EXISTS "app_drill" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "appId" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "deploymentId" TEXT,
  "kind" TEXT NOT NULL DEFAULT 'manual',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "at" TEXT,
  "databases" TEXT,
  "report" TEXT,
  "error" TEXT,
  "requestedBy" TEXT,
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('manual', 'scheduled')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("appId") REFERENCES "app" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("serverId") REFERENCES "server" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("deploymentId") REFERENCES "deployment" ("id") ON DELETE SET NULL
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_app_drill_appId" ON "app_drill" ("appId");
CREATE INDEX IF NOT EXISTS "idx_app_drill_serverId" ON "app_drill" ("serverId");
CREATE INDEX IF NOT EXISTS "idx_app_drill_deploymentId" ON "app_drill" ("deploymentId");

CREATE TABLE IF NOT EXISTS "deployment_step" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "deploymentId" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "name" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "output" TEXT,
  "startedAt" TEXT,
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'skipped')),
  FOREIGN KEY ("deploymentId") REFERENCES "deployment" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_deployment_step_deploymentId" ON "deployment_step" ("deploymentId");

CREATE TABLE IF NOT EXISTS "job_run" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "jobId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "trigger" TEXT NOT NULL DEFAULT 'manual',
  "startedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "finishedAt" TEXT,
  "durationMs" INTEGER,
  "exitCode" INTEGER,
  "error" TEXT,
  "output" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('pending', 'running', 'success', 'failed', 'timeout')),
  FOREIGN KEY ("jobId") REFERENCES "job" ("id") ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_job_run_jobId" ON "job_run" ("jobId");

CREATE VIEW IF NOT EXISTS "fleetByProvider" AS
SELECT workspaceId, providerKind, region, COUNT(*) AS servers, SUM(COALESCE(json_extract(plan, '$.vcpu'), 0)) AS vcpu, SUM(COALESCE(json_extract(plan, '$.ramGb'), 0)) AS ramGb FROM server WHERE deletedAt IS NULL GROUP BY workspaceId, providerKind, region;

-- ─── database audit · sqlite ─────────────────────────────────────────────
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS "audit_trail" (
  "operation" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "field" TEXT,
  "transition" TEXT,
  "recordId" TEXT,
  "before" TEXT,
  "after" TEXT,
  "actorId" TEXT,
  "actorType" TEXT,
  "subjectId" TEXT,
  "episodeId" TEXT,
  "correlationId" TEXT,
  "source" TEXT,
  "origin" TEXT,
  "ip" TEXT,
  "userAgent" TEXT,
  "tenant" TEXT,
  "meta" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT
) STRICT;
CREATE INDEX IF NOT EXISTS "idx_audit_trail_actorId" ON "audit_trail" ("actorId");
CREATE INDEX IF NOT EXISTS "idx_audit_trail_model_recordId" ON "audit_trail" ("model", "recordId");
CREATE INDEX IF NOT EXISTS "idx_audit_trail_correlationId" ON "audit_trail" ("correlationId");
CREATE INDEX IF NOT EXISTS "idx_audit_trail_episodeId" ON "audit_trail" ("episodeId");
CREATE INDEX IF NOT EXISTS "idx_audit_trail_createdAt" ON "audit_trail" ("createdAt");
