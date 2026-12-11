# Access snapshot

<!-- gener  [32m✓[0m  access.snapshot.md  [2m(78.7kb)[0m
  [2m80 models · 1 view · 81 gated · 0 unrestricted · 64 policied · 33 with protected fields[0m
 boundary enforces on every caller —
`@@gate` refuses, `@@allow`/`@@deny` filter. Regenerate after a schema change
and read the diff: it names exactly which access moved. A line that changed
without a schema change you meant to make is a shipped security bug.

```
80 models · 1 view · 81 gated · 0 unrestricted
64 with row policies · 33 with protected fields · 35 declared moves · 16 @system · 0 @seals
```

## Gates

Minimum level per operation. `SYSTEM` is reachable only through `asSystem()`;
`LOCKED` is reachable by nothing, `asSystem()` included.

| Model | Read | Create | Update | Delete |
| --- | --- | --- | --- | --- |
| `Account` | 6 OWNER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Alert` | 2 READER | 8 SYSTEM | 4 USER | 8 SYSTEM |
| `AlertRule` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `AlertRuleChannel` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `ApiKey` | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `App` | 2 READER | 4 USER | 4 USER | 4 USER |
| `AppBackup` | 5 ADMINISTRATOR | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `AppChannel` | 2 READER | 4 USER | 4 USER | 4 USER |
| `AppCopy` | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `AppDrill` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `AppEditor` | 1 VISITOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `AppNetwork` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `AppPlatform` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `AppServer` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `AuditEvent` | 5 ADMINISTRATOR | 8 SYSTEM | 9 LOCKED | 9 LOCKED |
| `AuditTrail` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `BackupDestination` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Blueprint` | 1 VISITOR | 7 SYSADMIN | 7 SYSADMIN | 7 SYSADMIN |
| `BlueprintParam` | 1 VISITOR | 7 SYSADMIN | 7 SYSADMIN | 7 SYSADMIN |
| `conduit_receipts` | 9 LOCKED | 9 LOCKED | 9 LOCKED | 9 LOCKED |
| `conduit_targets` | 9 LOCKED | 9 LOCKED | 9 LOCKED | 9 LOCKED |
| `Credential` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Dashboard` | 2 READER | 4 USER | 4 USER | 4 USER |
| `DashboardTile` | 2 READER | 4 USER | 4 USER | 4 USER |
| `Dependency` | 2 READER | 4 USER | 4 USER | 4 USER |
| `DependencyUse` | 2 READER | 4 USER | 4 USER | 4 USER |
| `Deployment` | 2 READER | 4 USER | 4 USER | 4 USER |
| `DeploymentStep` | 2 READER | 4 USER | 8 SYSTEM | 8 SYSTEM |
| `DiskUsage` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Domain` | 2 READER | 4 USER | 4 USER | 4 USER |
| `DomainRoute` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Environment` | 2 READER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `Flag` | 2 READER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `FlagOverride` | 2 READER | 4 USER | 4 USER | 4 USER |
| `fleetByProvider` *(view)* | 2 READER | — *no writes* | — *no writes* | — *no writes* |
| `Flow` | 4 USER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `FlowCredential` | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `FlowLayout` | 4 USER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `FlowVersion` | 4 USER | 4 USER | 9 LOCKED | 8 SYSTEM |
| `HubConfig` | 7 SYSADMIN | 7 SYSADMIN | 7 SYSADMIN | 7 SYSADMIN |
| `Invitation` | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Job` | 2 READER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `JobRun` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `KvEntry` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `LoginChallenge` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `MaintenanceRun` | 2 READER | 4 USER | 8 SYSTEM | 8 SYSTEM |
| `MetricHour` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `MetricPoint` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `MetricSeries` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Monitor` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `MonitorChannel` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `MonitorCheck` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `MonitorEvent` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `MonitorUptimeDay` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Network` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Notification` | 0 STRANGER | 8 SYSTEM | 1 VISITOR | 8 SYSTEM |
| `NotificationChannel` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `NotificationPreference` | 1 VISITOR | 1 VISITOR | 1 VISITOR | 1 VISITOR |
| `OauthFlow` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `OutpostNonce` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Project` | 2 READER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `Recipe` | 4 USER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `RecipeRun` | 2 READER | 4 USER | 8 SYSTEM | 8 SYSTEM |
| `RegistryImage` | 2 READER | 8 SYSTEM | 8 SYSTEM | 5 ADMINISTRATOR |
| `Reminder` | 2 READER | 2 READER | 2 READER | 8 SYSTEM |
| `Run` | 4 USER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `RunStep` | 4 USER | 8 SYSTEM | 9 LOCKED | 8 SYSTEM |
| `Secret` | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Server` | 2 READER | 4 USER | 4 USER | 5 ADMINISTRATOR |
| `ServerEvent` | 2 READER | 4 USER | 8 SYSTEM | 8 SYSTEM |
| `ServerNetwork` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `ServerPosture` | 2 READER | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Session` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `User` | 1 VISITOR | 8 SYSTEM | 1 VISITOR | 5 ADMINISTRATOR |
| `Variable` | 2 READER | 4 USER | 4 USER | 4 USER |
| `VariableVersion` | 2 READER | 4 USER | 4 USER | 4 USER |
| `Verification` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Volume` | 2 READER | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |
| `Wait` | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM | 8 SYSTEM |
| `Workspace` | 1 VISITOR | 1 VISITOR | 5 ADMINISTRATOR | 6 OWNER |
| `WorkspaceMember` | 1 VISITOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR | 5 ADMINISTRATOR |

## Row policies

A policy compiles into the WHERE clause. It never raises — a wrong one is an
empty result with a 200, so read these as "which rows", not "which callers".
An operation with no `@@allow` is unrestricted at this layer.

### `Alert`

- deny **read** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(rule, tenancy)` — "Outside your workspaceId"

### `AlertRule`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `AlertRuleChannel`

- deny **read** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(rule, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(channel, tenancy)` — "Outside your workspaceId"

### `ApiKey`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `App`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `AppBackup`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(destination, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(destination, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(destination, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(destination, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(destination, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(deployment, tenancy)` — "Outside your workspaceId"

### `AppChannel`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(channel, tenancy)` — "Outside your workspaceId"

### `AppCopy`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `AppDrill`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(deployment, tenancy)` — "Outside your workspaceId"

### `AppEditor`

- allow **read** — `userId == auth().id || app.workspaceId == auth().workspaceId`
- allow **create** — `app.workspaceId == auth().workspaceId`
- allow **update** — `app.workspaceId == auth().workspaceId`
- allow **delete** — `app.workspaceId == auth().workspaceId`

### `AppNetwork`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(network, tenancy)` — "Outside your workspaceId"

### `AppPlatform`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `AppServer`

- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `AuditEvent`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `BackupDestination`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Dashboard`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `DashboardTile`

- deny **read** — `!check(dashboard, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(dashboard, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(dashboard, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(dashboard, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(app, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(dashboard, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(app, tenancy)` — "Outside your workspaceId"

### `Dependency`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `DependencyUse`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Deployment`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `DeploymentStep`

- deny **read** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(deployment, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(deployment, tenancy)` — "Outside your workspaceId"

### `DiskUsage`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `Domain`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `DomainRoute`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Environment`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **update** — `isProtected == false || auth().level >= 5` — "Protected environments require admin or owner role to modify"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Flag`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `FlagOverride`

- deny **read** — `!check(flag, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(environment, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(flag, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(environment, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(flag, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(environment, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(flag, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(environment, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(flag, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(environment, tenancy)` — "Outside your workspaceId"

### `fleetByProvider` *(view)*

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Flow`

- allow **read** — `ownerId == auth().id || auth().level >= 5`
- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **create** — `true`
- deny **create** — `ownerId != null && ownerId != auth().id`
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **update** — `ownerId == auth().id`
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `FlowCredential`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `FlowLayout`

- allow **read** — `flow.ownerId == auth().id || auth().level >= 5`
- deny **read** — `!check(flow, tenancy)` — "Outside your workspaceId"
- allow **create** — `flow.ownerId == auth().id`
- deny **create** — `!check(flow, tenancy)` — "Outside your workspaceId"
- allow **update** — `flow.ownerId == auth().id`
- deny **update** — `!check(flow, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(flow, tenancy)` — "Outside your workspaceId"
- allow **delete** — `flow.ownerId == auth().id`
- deny **delete** — `!check(flow, tenancy)` — "Outside your workspaceId"

### `FlowVersion`

- allow **read** — `flow.ownerId == auth().id || auth().level >= 5`
- deny **read** — `!check(flow, tenancy)` — "Outside your workspaceId"
- allow **create** — `flow.ownerId == auth().id`
- deny **create** — `authorId != null && authorId != auth().id`
- deny **create** — `!check(flow, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(flow, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(flow, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(flow, tenancy)` — "Outside your workspaceId"

### `Invitation`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Job`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `JobRun`

- deny **read** — `!check(job, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(job, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(job, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(job, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(job, tenancy)` — "Outside your workspaceId"

### `KvEntry`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `MaintenanceRun`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `Monitor`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `MonitorChannel`

- deny **read** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(channel, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(channel, tenancy)` — "Outside your workspaceId"

### `MonitorCheck`

- deny **read** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(monitor, tenancy)` — "Outside your workspaceId"

### `MonitorEvent`

- deny **read** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(monitor, tenancy)` — "Outside your workspaceId"

### `MonitorUptimeDay`

- deny **read** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(monitor, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(monitor, tenancy)` — "Outside your workspaceId"

### `Network`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Notification`

- allow **read** — `userId == auth().id`
- allow **update** — `userId == auth().id`

### `NotificationChannel`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `NotificationPreference`

- allow **read** — `userId == auth().id`
- allow **create** — `userId == auth().id`
- allow **update** — `userId == auth().id`
- allow **postUpdate** — `userId == auth().id`
- allow **delete** — `userId == auth().id`

### `Project`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Recipe`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `RecipeRun`

- deny **read** — `!check(recipe, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(recipe, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(recipe, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(recipe, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(recipe, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `RegistryImage`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Reminder`

- allow **read** — `userId == auth().id`
- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **create** — `userId == auth().id`
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **update** — `userId == auth().id`
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **postUpdate** — `userId == auth().id`
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **delete** — `userId == auth().id`
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Run`

- allow **read** — `actorId == auth().id || auth().level >= 5`
- deny **read** — `!check(flowVersion, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(flowVersion, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(flowVersion, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(flowVersion, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(flowVersion, tenancy)` — "Outside your workspaceId"

### `RunStep`

- allow **read** — `run.actorId == auth().id || auth().level >= 5`
- deny **read** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(run, tenancy)` — "Outside your workspaceId"

### `Secret`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Server`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `ServerEvent`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `ServerNetwork`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **read** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(network, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(network, tenancy)` — "Outside your workspaceId"

### `ServerPosture`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `User`

- allow **read** — `id == auth().id`
- allow **read** — `kind == 'bot' && auth().level >= 5 && memberships.some(workspaceId == auth().workspaceId)`
- allow **read** — `kind == 'peer' && auth().level >= 5 && memberships.some(workspaceId == auth().workspaceId)`
- allow **update** — `id == auth().id`

### `Variable`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **create** — `appId != null || environment.isProtected == false || auth().level >= 5` — "Protected environments require admin or owner role to modify"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **update** — `appId != null || environment.isProtected == false || auth().level >= 5` — "Protected environments require admin or owner role to modify"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- allow **delete** — `appId != null || environment.isProtected == false || auth().level >= 5` — "Protected environments require admin or owner role to modify"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `VariableVersion`

- deny **read** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **create** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **update** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **postUpdate** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"
- deny **delete** — `auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted` — "Outside your workspaceId"

### `Volume`

- deny **read** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(server, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(server, tenancy)` — "Outside your workspaceId"

### `Wait`

- deny **read** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **create** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **update** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **postUpdate** — `!check(run, tenancy)` — "Outside your workspaceId"
- deny **delete** — `!check(run, tenancy)` — "Outside your workspaceId"

### `WorkspaceMember`

- allow **read** — `userId == auth().id`
- allow **create** — `workspaceId == auth().workspaceId`
- allow **update** — `workspaceId == auth().workspaceId`
- deny **update** — `userId == auth().id`
- allow **delete** — `workspaceId == auth().workspaceId`

## Protected fields

`@guarded` needs a system context. `@encrypted`/`@secret` are ciphertext at rest
and log as `[redacted]` in the audit trail. A field `@allow` strips the column
rather than refusing the row.

| Model | Field | Rule |
| --- | --- | --- |
| `AlertRule` | `snoozedUntil` | `@system` |
| `ApiKey` | `credentialId` | `@system` |
| `ApiKey` | `publicKey` | `@system` |
| `ApiKey` | `tokenHint` | `@system` |
| `ApiKey` | `revokedAt` | `@system` |
| `ApiKey` | `lastUsedAt` | `@system` |
| `ApiKey` | `totalUses` | `@system` |
| `ApiKey` | `usageDate` | `@system` |
| `ApiKey` | `usesOnDate` | `@system` |
| `App` | `projectId` | `@system` |
| `App` | `status` | `@system` |
| `App` | `isDeployedOnPush` | `@system` |
| `App` | `pushSecret` | `@encrypted` |
| `App` | `pushTokenHash` | `@guarded @system` |
| `App` | `pushActorId` | `@system` |
| `App` | `deployPublicKey` | `@system` |
| `App` | `blueprintId` | `@system` |
| `App` | `groupId` | `@system` |
| `App` | `composeService` | `@system` |
| `App` | `dependsOn` | `@system` |
| `App` | `replicaFoundAt` | `@system` |
| `App` | `replicaSyncedAt` | `@system` |
| `AppCopy` | `status` | `@system` |
| `AppCopy` | `asOf` | `@system` |
| `AppCopy` | `error` | `@system` |
| `AppCopy` | `refreshedAt` | `@system` |
| `AppCopy` | `releaseId` | `@system` |
| `AppCopy` | `certError` | `@system` |
| `AppPlatform` | `hookUrl` | `@encrypted` |
| `AppPlatform` | `receiverSecret` | `@encrypted` |
| `AppPlatform` | `status` | `@system` |
| `AppPlatform` | `liveVersion` | `@system` |
| `AppPlatform` | `observedAt` | `@system` |
| `BackupDestination` | `secretId` | `@system` |
| `BackupDestination` | `lastTestAt` | `@system` |
| `BackupDestination` | `lockDays` | `@system` |
| `BackupDestination` | `lockAttestedAt` | `@system` |
| `Credential` | `value` | `@guarded` |
| `Credential` | `accessToken` | `@secret` |
| `Credential` | `refreshToken` | `@secret` |
| `Dependency` | `latest` | `@system` |
| `Dependency` | `deprecation` | `@system` |
| `Dependency` | `advisories` | `@system` |
| `Dependency` | `checkedAt` | `@system` |
| `Dependency` | `checkError` | `@system` |
| `Deployment` | `commitSha` | `@system` |
| `Deployment` | `branch` | `@system` |
| `Deployment` | `builtImage` | `@system` |
| `Deployment` | `imageSha256` | `@system` |
| `Deployment` | `swap` | `@system` |
| `Deployment` | `swapReason` | `@system` |
| `Deployment` | `releaseId` | `@system` |
| `Deployment` | `schemaHash` | `@system` |
| `Deployment` | `pivot` | `@system` |
| `Deployment` | `platformVersion` | `@system` |
| `Deployment` | `previousDeploymentId` | `@system` |
| `Deployment` | `startedAt` | `@system` |
| `Deployment` | `finishedAt` | `@system` |
| `Deployment` | `durationMs` | `@system` |
| `Domain` | `certSecretId` | `@system` |
| `Domain` | `certKind` | `@system` |
| `Domain` | `certIssuedAt` | `@system` |
| `Domain` | `certExpiresAt` | `@system` |
| `Domain` | `copyCertSecretId` | `@system` |
| `Domain` | `copyCertExpiresAt` | `@system` |
| `Flow` | `currentVersion` | `@allow(write, status == null || status != 'active')` |
| `FlowCredential` | `secret` | `@encrypted` |
| `HubConfig` | `installId` | `@system` |
| `HubConfig` | `encryptionKeyEscrowedAt` | `@system` |
| `HubConfig` | `encryptionKeyFingerprint` | `@system` |
| `HubConfig` | `appId` | `@system` |
| `Invitation` | `token` | `@secret` |
| `Job` | `retryCount` | `@system` |
| `Job` | `lastRunAt` | `@system` |
| `Job` | `lastRunStatus` | `@system` |
| `LoginChallenge` | `value` | `@guarded` |
| `Monitor` | `isManaged` | `@system` |
| `Monitor` | `failStreak` | `@system` |
| `Monitor` | `lastCheckedAt` | `@system` |
| `Monitor` | `nextCheckAt` | `@system` |
| `Monitor` | `lastLatencyMs` | `@system` |
| `Monitor` | `certExpiresAt` | `@system` |
| `Monitor` | `certWarnedDays` | `@system` |
| `MonitorEvent` | `noticeOwedAt` | `@system` |
| `NotificationChannel` | `secretId` | `@system` |
| `NotificationChannel` | `lastTestAt` | `@system` |
| `NotificationChannel` | `lastDeliveryAt` | `@system` |
| `NotificationChannel` | `lastError` | `@system` |
| `NotificationChannel` | `lastErrorAt` | `@system` |
| `OauthFlow` | `state` | `@guarded` |
| `OauthFlow` | `verifier` | `@guarded` |
| `OauthFlow` | `invitation` | `@guarded` |
| `OauthFlow` | `grant` | `@guarded` |
| `Recipe` | `lastRunAt` | `@system` |
| `Recipe` | `runCount` | `@system` |
| `Reminder` | `firedAt` | `@system` |
| `Run` | `context` | `@encrypted` |
| `Secret` | `data` | `@encrypted` |
| `Secret` | `verifiedAt` | `@system` |
| `Secret` | `verifyError` | `@system` |
| `Server` | `providerKind` | `@system` |
| `Server` | `providerSecretId` | `@system` |
| `Server` | `providerServerId` | `@system` |
| `Server` | `registerMethod` | `@system` |
| `Server` | `enrollTokenHash` | `@guarded` |
| `Server` | `outpostPublicKey` | `@system` |
| `Server` | `outpostCert` | `@system` |
| `Server` | `backupPolicy` | `@system` |
| `Server` | `backupReading` | `@system` |
| `ServerEvent` | `noticeOwedAt` | `@system` |
| `Session` | `token` | `@guarded` |
| `Session` | `refreshToken` | `@guarded` |
| `Session` | `previousRefreshToken` | `@guarded` |
| `User` | `email` | `@allow(write, auth().isSystemAdmin)` |
| `User` | `isEmailVerified` | `@allow(write, auth().isAdmin)` |
| `User` | `accountId` | `@allow(write, auth().isSystemAdmin)` |
| `User` | `kind` | `@system` |
| `User` | `status` | `@allow(write, auth().isSystemAdmin)` |
| `User` | `isSystemAdmin` | `@allow(write, auth().isSystemAdmin)` |
| `Variable` | `secretValue` | `@encrypted` |
| `Variable` | `revision` | `@system` |
| `VariableVersion` | `secretValue` | `@encrypted` |
| `Verification` | `value` | `@guarded` |
| `Verification` | `secret` | `@guarded` |
| `Verification` | `code` | `@guarded` |
| `Workspace` | `expiresAt` | `@system` |
| `Workspace` | `ingressZone` | `@system` |
| `Workspace` | `ingressCertSecretId` | `@system` |
| `Workspace` | `ingressCertExpiresAt` | `@system` |
| `Workspace` | `pushTopic` | `@secret` |
| `WorkspaceMember` | `userId` | `@system` |

## State transitions

A move a caller may not make is refused even where `@@gate` allows the update.
An ungated move needs only the model's update level.

**Every verb, and a bulk write is refused rather than exempted.** `updateMany`
matches rows without reading them, so there is no from-state to grade — it
therefore declines a transitions-typed column by name (`BulkTransitionError`,
400) instead of writing it ungraded. Every other column on the model stays
bulk-writable in the same call. `asSystem()` still writes it, and says so.

**Made by** is the widest thing a state machine can say. `caller` is an ordinary
move, graded by the level beside it; `application` is `@system` — the move is the
code's, so no caller reaches it at any level and it is made by naming it on the
write. The two columns are separate because they compose: `application` at level 5
is a move the engine decides on behalf of a caller who must still be senior enough
to ask for it.

**Seals** is the third and it grades nobody. `@seals` says the row becomes a
DOCUMENT at this move: after it the model's `@immutable` columns and its `@sealed`
children are frozen for everybody, `asSystem()` included — so it belongs here
rather than in a level, and a move gaining one takes writes away from every
caller at once. Everything reachable from the target seals with it.

| Model | Field | Move | From → To | Made by | Level | Seals |
| --- | --- | --- | --- | --- | --- | --- |
| `Deployment` | `status` | `build` | pending → building | **application** | — | — |
| `Deployment` | `status` | `succeed` | building → success | **application** | — | — |
| `Deployment` | `status` | `fail` | pending, building → failed | **application** | — | — |
| `Deployment` | `status` | `cancel` | pending, building → cancelled | caller | — | — |
| `Deployment` | `status` | `rollback` | success → rolledBack | caller | 5 ADMINISTRATOR | — |
| `Flow` | `status` | `activate` | draft, paused → active | caller | 5 ADMINISTRATOR | — |
| `Flow` | `status` | `pause` | active → paused | caller | — | — |
| `Flow` | `status` | `archive` | draft, active, paused → archived | caller | — | — |
| `Flow` | `status` | `unarchive` | archived → draft | caller | — | — |
| `Job` | `status` | `start` | pending, failed → running | **application** | — | — |
| `Job` | `status` | `idle` | running → pending | **application** | — | — |
| `Job` | `status` | `fail` | running → failed | **application** | — | — |
| `Job` | `status` | `cancel` | pending, running, failed → cancelled | caller | — | — |
| `Monitor` | `status` | `markUp` | pending, down → up | **application** | — | — |
| `Monitor` | `status` | `markDown` | pending, up → down | **application** | — | — |
| `Monitor` | `status` | `pause` | pending, up, down → paused | caller | 5 ADMINISTRATOR | — |
| `Monitor` | `status` | `resume` | paused → pending | caller | 5 ADMINISTRATOR | — |
| `Monitor` | `status` | `retarget` | up, down → pending | **application** | — | — |
| `Run` | `status` | `start` | pending → running | caller | — | — |
| `Run` | `status` | `suspend` | pending, running → waiting | caller | — | — |
| `Run` | `status` | `resume` | waiting → running | caller | — | — |
| `Run` | `status` | `complete` | running → completed | caller | — | — |
| `Run` | `status` | `fail` | pending, running, waiting → failed | caller | — | — |
| `Run` | `status` | `cancel` | pending, running, waiting → cancelled | caller | — | — |
| `Server` | `status` | `drain` | online → draining | caller | 5 ADMINISTRATOR | — |
| `Server` | `status` | `undrain` | draining → online | caller | 5 ADMINISTRATOR | — |
| `Server` | `status` | `provision` | pending → provisioning | caller | 5 ADMINISTRATOR | — |
| `Server` | `status` | `destroy` | pending, provisioning, installing, online, unreachable, draining, stopped → destroying | caller | 5 ADMINISTRATOR | — |
| `Server` | `status` | `checkIn` | pending, installing, unreachable → online | **application** | — | — |
| `Server` | `status` | `loseContact` | online → unreachable | **application** | — | — |
| `Server` | `status` | `reportProvisioned` | provisioning → installing | **application** | 5 ADMINISTRATOR | — |
| `Server` | `status` | `reportRunning` | pending, provisioning, installing, unreachable, stopped → online | **application** | 5 ADMINISTRATOR | — |
| `Server` | `status` | `reportStopped` | pending, provisioning, installing, online, unreachable, draining → stopped | **application** | 5 ADMINISTRATOR | — |
| `Server` | `status` | `reportRebuilding` | pending, installing, online, unreachable, draining, stopped → provisioning | **application** | 5 ADMINISTRATOR | — |
| `Server` | `status` | `reportDestroyed` | destroying → destroyed | **application** | 5 ADMINISTRATOR | — |

## Capabilities

The grid the ladder cannot express. **ANDed with `@@gate`, which stays the floor** —
a caller needs the level AND the grant, so a model that opts in usually wants its
gate flat at the read floor. A capability THROWS where a row policy filters.

Every name here is a REFERENCE to something declared above, so this table is
derived rather than authored: a capability cannot be misspelled into existence.

| Model | Read | Capabilities |
| --- | --- | --- |
| `Environment` | — | `Environment.create` · `Environment.delete` · `Environment.update` |
| `Server` | — | `Server.create` · `Server.delete` · `Server.destroy` · `Server.drain` · `Server.provision` · `Server.undrain` · `Server.update` |
| `Variable` | — | `Variable.create` · `Variable.delete` · `Variable.update` |

A move the ENGINE makes is absent — `@system`, or a gate of 8 or 9. No caller asks
for one, so it is nobody's grant.

## Levels

| # | Name | Who |
| --- | --- | --- |
| 0 | STRANGER | unauthenticated |
| 1 | VISITOR | authenticated, unverified |
| 2 | READER | verified, read-only |
| 3 | CREATOR | can submit, cannot manage |
| 4 | USER | full member |
| 5 | ADMINISTRATOR | app admin |
| 6 | OWNER | account/tenant owner |
| 7 | SYSADMIN | global system admin — a real, revocable human |
| 8 | SYSTEM | `asSystem()` only — jobs, migrations. No identity, no audit trail |
| 9 | LOCKED | nothing passes |
