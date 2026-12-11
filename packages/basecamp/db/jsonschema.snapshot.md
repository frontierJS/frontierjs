# JSON Schema snapshot

<!-- gene  [32m✓[0m  jsonschema.snapshot.md  [2m(118.7kb)[0m

ite -->

Generated from `schema.lite` by `litestone jsonschema --snapshot`. **Do not edit.**

The document three packages read: Junction validates requests against it,
Sierra re-checks the same rules in the browser, and `<Form>` renders a control
from it. Nothing breaks when a keyword stops being emitted — a form just stops
validating — so the diff is the only place that shows up.

Rendered from `mode: full`, with the create-mode differences called out per
model. Doc comments (`description`) are omitted: they are prose, they are long,
and no reader branches on them.

```
191 definitions · 80 models · 1 view · 49 types · 61 enums · 0 other
```

## Definitions

`$defs` is the whole table and travels whole. An enum field emits
`{"$ref": "#/$defs/Name"}` and both sides resolve it, so a name that
disappears from here is a reference that resolves to nothing in a browser.

| Name | Kind |
| --- | --- |
| `Credential` | model |
| `Session` | model |
| `Verification` | model |
| `LoginChallenge` | model |
| `OauthFlow` | model |
| `MetricSeries` | model |
| `MetricPoint` | model |
| `MetricHour` | model |
| `Flow` | model |
| `FlowVersion` | model |
| `FlowLayout` | model |
| `Run` | model |
| `RunStep` | model |
| `Wait` | model |
| `FlowCredential` | model |
| `KvEntry` | model |
| `AuditTrail` | model |
| `User` | model |
| `Account` | model |
| `Workspace` | model |
| `WorkspaceMember` | model |
| `Invitation` | model |
| `Secret` | model |
| `ApiKey` | model |
| `Server` | model |
| `ServerEvent` | model |
| `OutpostNonce` | model |
| `conduit_targets` | model |
| `conduit_receipts` | model |
| `Volume` | model |
| `Network` | model |
| `ServerNetwork` | model |
| `Project` | model |
| `Environment` | model |
| `App` | model |
| `Variable` | model |
| `VariableVersion` | model |
| `Domain` | model |
| `DomainRoute` | model |
| `AppEditor` | model |
| `AppServer` | model |
| `AppPlatform` | model |
| `AppBackup` | model |
| `AppDrill` | model |
| `AppCopy` | model |
| `AppNetwork` | model |
| `Deployment` | model |
| `DeploymentStep` | model |
| `Job` | model |
| `JobRun` | model |
| `Recipe` | model |
| `RecipeRun` | model |
| `DiskUsage` | model |
| `ServerPosture` | model |
| `MaintenanceRun` | model |
| `Flag` | model |
| `FlagOverride` | model |
| `NotificationChannel` | model |
| `BackupDestination` | model |
| `AlertRule` | model |
| `AlertRuleChannel` | model |
| `Alert` | model |
| `Monitor` | model |
| `MonitorCheck` | model |
| `MonitorUptimeDay` | model |
| `MonitorEvent` | model |
| `MonitorChannel` | model |
| `AppChannel` | model |
| `Dashboard` | model |
| `DashboardTile` | model |
| `AuditEvent` | model |
| `Blueprint` | model |
| `BlueprintParam` | model |
| `RegistryImage` | model |
| `Dependency` | model |
| `DependencyUse` | model |
| `HubConfig` | model |
| `Notification` | model |
| `Reminder` | model |
| `NotificationPreference` | model |
| `fleetByProvider` | view |
| `VerificationPurpose` | enum |
| `MetricType` | enum |
| `FlowStatus` | enum |
| `FlowRunStatus` | enum |
| `FlowStepStatus` | enum |
| `FlowCredentialAuth` | enum |
| `AccountKind` | enum |
| `WorkspaceKind` | enum |
| `WorkspaceRole` | enum |
| `UserKind` | enum |
| `UserStatus` | enum |
| `WorkspaceStatus` | enum |
| `AccountStatus` | enum |
| `ProvisionStepName` | enum |
| `SecretKind` | enum |
| `ServerStatus` | enum |
| `ServerRole` | enum |
| `ServerEventKind` | enum |
| `ProviderKind` | enum |
| `ComputeProvider` | enum |
| `MachineBackupPlan` | enum |
| `MachineBackupChoice` | enum |
| `PlatformProvider` | enum |
| `PlatformBuild` | enum |
| `RegisterMethod` | enum |
| `CertKind` | enum |
| `SslMode` | enum |
| `ProjectStatus` | enum |
| `NetworkKind` | enum |
| `NetworkProvider` | enum |
| `EnvironmentTier` | enum |
| `AppKind` | enum |
| `AppStatus` | enum |
| `DeployStatus` | enum |
| `DeployTrigger` | enum |
| `DeploySwap` | enum |
| `DeployPivot` | enum |
| `StepStatus` | enum |
| `JobKind` | enum |
| `JobStatus` | enum |
| `RunStatus` | enum |
| `MaintenanceKind` | enum |
| `AlertSeverity` | enum |
| `MonitorStatus` | enum |
| `HttpMethod` | enum |
| `AlertSubject` | enum |
| `ComparisonOp` | enum |
| `AlertStatus` | enum |
| `ActorKind` | enum |
| `ChannelKind` | enum |
| `FlagType` | enum |
| `TileKind` | enum |
| `ParamGenerator` | enum |
| `BackupKind` | enum |
| `DrillKind` | enum |
| `DependencyKind` | enum |
| `NotificationContext` | enum |
| `NotificationKind` | enum |
| `VolumeKind` | enum |
| `EditorRole` | enum |
| `Capability` | enum |
| `WorkspaceStatusChange` | type |
| `UserStatusChange` | type |
| `SystemAdminChange` | type |
| `NewBot` | type |
| `FlagChange` | type |
| `WorkspaceMemberAdd` | type |
| `WorkspaceMemberRole` | type |
| `AppEditorAdd` | type |
| `PackageUpgrade` | type |
| `TileAdd` | type |
| `TileUpdate` | type |
| `TileRemove` | type |
| `DashboardReorder` | type |
| `AlertChannelRef` | type |
| `MonitorChannelRef` | type |
| `AlertSnooze` | type |
| `NetworkAttach` | type |
| `NetworkDetach` | type |
| `VolumeMount` | type |
| `BlueprintService` | type |
| `VolumeReport` | type |
| `DomainCertUpload` | type |
| `NotificationPreferenceSave` | type |
| `NotificationPreferenceReset` | type |
| `AppFromBlueprint` | type |
| `ProjectFromRepo` | type |
| `AppRepoDockerfile` | type |
| `AppPlace` | type |
| `AppUnplace` | type |
| `AppVolumeRestore` | type |
| `DeploymentRollback` | type |
| `AppStudioOpen` | type |
| `AppReplicaRestore` | type |
| `AppDrillRun` | type |
| `AppPublish` | type |
| `AppBackupTake` | type |
| `BackupRescan` | type |
| `AppBackupRescan` | type |
| `AppBackupUpload` | type |
| `FlagOverrideSet` | type |
| `FlagOverrideClear` | type |
| `ServerProvision` | type |
| `ServerProvisionStep` | type |
| `ServerSetBackups` | type |
| `ServerAdoptShown` | type |
| `ServerAdopt` | type |
| `ServerRetireApp` | type |
| `ServerDiscardArchive` | type |
| `BackupPolicy` | type |

## Enums

A value removed here is a row already in the database that no longer
validates, and a select that silently drops an option.

- `VerificationPurpose` — `passwordReset`, `emailVerify`, `oauthLink`, `magicLink`, `emailChange`, `registration`, `invitation`
- `MetricType` — `counter`, `gauge`, `histogram`
- `FlowStatus` — `draft`, `active`, `paused`, `archived`
- `FlowRunStatus` — `pending`, `running`, `waiting`, `completed`, `failed`, `cancelled`
- `FlowStepStatus` — `pending`, `running`, `completed`, `failed`, `skipped`
- `FlowCredentialAuth` — `none`, `bearer`, `apiKey`, `hmac`
- `AccountKind` — `individual`, `organization`
- `WorkspaceKind` — `personal`, `team`, `enterprise`, `demo`
- `WorkspaceRole` — `viewer`, `billing`, `developer`, `admin`, `owner`
- `UserKind` — `user`, `bot`, `peer`
- `UserStatus` — `pendingVerification`, `active`, `suspended`
- `WorkspaceStatus` — `active`, `suspended`
- `AccountStatus` — `active`, `suspended`
- `ProvisionStepName` — `start`, `create`, `poll`, `timeout`
- `SecretKind` — `sshKey`, `providerKey`, `registryAuth`, `tlsCert`, `notification`, `backup`, `generic`
- `ServerStatus` — `pending`, `provisioning`, `installing`, `online`, `unreachable`, `draining`, `stopped`, `destroying`, `destroyed`
- `ServerRole` — `general`, `build`, `database`, `gateway`, `worker`
- `ServerEventKind` — `created`, `removed`, `drainStarted`, `drainCancelled`, `provisionRequested`, `provisionCreated`, `provisionReady`, `provisionTimeout`, `destroyRequested`, `destroyFinished`, `enrollmentIssued`, `syncRequested`, `statusSynced`, `statusSyncIgnored`, `syncFailed`, `syncNoAccount`, `syncUnsupported`, `syncUnrecognized`, `backupsReadFailed`, `backupsSet`, `backupsRestored`, `backupsRestoreFailed`, `adopted`, `cameOnline`, `unreachable`, `rebooted`, `containerCrashLooping`, `containerRecovered`, `unitFailed`, `unitRestored`, `recipeRan`, `recipeFailed`, `cleanupQueued`, `cleanupRan`, `cleanupFailed`, `patchQueued`, `patchUpgraded`, `patchRebooting`, `patchFailed`, `patchFinished`, `volumeRemoved`, `volumesPruned`, `appRetired`, `archiveDiscarded`, `postureFailed`, `postureRestored`
- `ProviderKind` — `custom`, `hetzner`, `digitalocean`, `cloudflare`, `github`, `anthropic`
- `ComputeProvider` — `custom`, `hetzner`, `digitalocean`
- `MachineBackupPlan` — `daily`, `weekly`
- `MachineBackupChoice` — `on`, `off`, `unmanaged`
- `PlatformProvider` — `cloudflare`
- `PlatformBuild` — `outpost`, `platform`
- `RegisterMethod` — `imported`, `provisioned`, `adopted`
- `CertKind` — `acme`, `originCa`, `uploaded`
- `SslMode` — `off`, `flexible`, `full`, `fullStrict`
- `ProjectStatus` — `active`, `archived`
- `NetworkKind` — `mesh`, `vpc`
- `NetworkProvider` — `netbird`, `tailscale`, `wireguard`
- `EnvironmentTier` — `development`, `test`, `preview`, `staging`, `production`
- `AppKind` — `container`, `worker`, `database`, `daemon`, `cron`, `static`, `function`
- `AppStatus` — `unknown`, `stopped`, `starting`, `running`, `stopping`, `deploying`, `error`
- `DeployStatus` — `pending`, `building`, `success`, `failed`, `cancelled`, `rolledBack`
- `DeployTrigger` — `button`, `push`, `laptop`, `rollback`, `rebind`, `publish`, `freeze`, `observed`
- `DeploySwap` — `startFirst`, `stopFirst`
- `DeployPivot` — `unchanged`, `expand`, `contract`, `unknown`
- `StepStatus` — `pending`, `running`, `success`, `failed`, `skipped`
- `JobKind` — `oneShot`, `scheduled`
- `JobStatus` — `pending`, `running`, `failed`, `cancelled`
- `RunStatus` — `pending`, `running`, `success`, `failed`, `timeout`
- `MaintenanceKind` — `cleanup`, `patch`
- `AlertSeverity` — `info`, `warning`, `critical`
- `MonitorStatus` — `pending`, `up`, `down`, `paused`
- `HttpMethod` — `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`
- `AlertSubject` — `server`, `volume`, `series`
- `ComparisonOp` — `gt`, `gte`, `lt`, `lte`
- `AlertStatus` — `firing`, `resolved`
- `ActorKind` — `user`, `apiKey`, `system`, `support`
- `ChannelKind` — `slack`, `pagerduty`, `email`, `webhook`, `chat`
- `FlagType` — `boolean`, `variant`
- `TileKind` — `serverFleet`, `serverHealth`, `appStatus`, `deployFeed`, `jobHistory`, `activityFeed`, `alertStatus`, `serviceHealth`, `statCounter`
- `ParamGenerator` — `randomHex`, `randomAlphanumeric`, `randomBase64`, `uuid`, `ntfyToken`
- `BackupKind` — `manual`, `scheduled`, `found`, `release`
- `DrillKind` — `manual`, `scheduled`
- `DependencyKind` — `dependency`, `dev`, `peer`, `optional`
- `NotificationContext` — `Deployment`, `Alert`, `JobRun`, `Server`, `Workspace`, `Monitor`, `App`
- `NotificationKind` — `DeploySuccess`, `DeployFailed`, `AlertFiring`, `AlertResolved`, `ServerUnreachable`, `MonitorDown`, `MonitorUp`, `PostureFailed`, `HubPostureFailed`, `DependencyVulnerable`, `MemberJoined`, `JobFailed`, `WeeklyDigest`, `ReplicaFound`, `MonitorCertExpiring`, `AppBackupFailed`, `AppCrashed`, `Reminder`
- `VolumeKind` — `volume`, `bind`
- `EditorRole` — `edit`, `publish`
- `Capability` — `Environment.create`, `Environment.delete`, `Environment.update`, `Server.create`, `Server.delete`, `Server.destroy`, `Server.drain`, `Server.provision`, `Server.undrain`, `Server.update`, `Variable.create`, `Variable.delete`, `Variable.update`

## Models

`Required` is the full-mode requirement. `Rules` are the keywords a validator
branches on plus any `x-` extension carried on the field; `Messages` are the
rule names `x-messages` answers for, which is what a failure is allowed to say.

### `Credential`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `type` | `string` | yes | — | — | — |
| `label` | `string`? | — | — | — | — |
| `tokenExpiresAt` | `string`? | — | — | `format: "date-time"` | — |
| `scope` | `string`? | — | — | — | — |
| `totpLastStep` | `integer`? | — | — | — | — |
| `isLinked` | `boolean`? | — | — | — | — |
| `clientId` | `string`? | — | — | — | — |
| `redirectUri` | `string`? | — | — | — | — |

**On create**: required — `userId`, `type` · not accepted — `id`

### `Session`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |
| `ipAddress` | `string`? | — | — | — | — |
| `userAgent` | `string`? | — | — | — | — |
| `isEnrollmentOnly` | `boolean` = `false` | — | — | — | — |
| `reauthenticatedAt` | `string`? | — | — | `format: "date-time"` | — |
| `impersonatingUserId` | `string`? | — | — | — | — |
| `impersonationReason` | `string`? | — | — | — | — |
| `impersonationEndsAt` | `string`? | — | — | `format: "date-time"` | — |
| `clientId` | `string`? | — | — | — | — |
| `rotatedAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `userId`, `expiresAt` · not accepted — `id`

### `Verification`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `purpose` | `VerificationPurpose` | yes | — | — | — |
| `identifier` | `string` | yes | — | — | — |
| `provider` | `string`? | — | — | — | — |
| `subject` | `string`? | — | — | — | — |
| `userId` | `string`? | — | — | — | — |
| `registrant` | `string`? | — | — | — | — |
| `attempts` | `integer` = `0` | — | — | — | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |

**On create**: required — `purpose`, `identifier`, `expiresAt` · not accepted — `id`

### `LoginChallenge`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `attempts` | `integer` = `0` | — | — | — | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |

**On create**: required — `userId`, `expiresAt` · not accepted — `id`

### `OauthFlow`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `provider` | `string` | yes | — | — | — |
| `returnTo` | `string`? | — | — | — | — |
| `initiator` | `string`? | — | — | — | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |

**On create**: required — `provider`, `expiresAt` · not accepted — `id`

### `MetricSeries`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `points` — hasMany `MetricPoint`
- relation `hours` — hasMany `MetricHour`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `labels` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `labelsKey` | `string` | yes | — | `x-transforms` | — |
| `type` | `MetricType` = `"gauge"` | — | — | — | — |
| `unit` | `string`? | — | — | `x-transforms` | — |
| `lastSeenAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `name`, `labelsKey` · not accepted — `id`

### `MetricPoint`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `series` — belongsTo `MetricSeries` via `seriesId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `seriesId` | `string` | yes | — | — | — |
| `at` | `integer` | yes | — | — | — |
| `value` | `number` | yes | — | — | — |

**On create**: required — `seriesId`, `at`, `value`

### `MetricHour`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `series` — belongsTo `MetricSeries` via `seriesId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `seriesId` | `string` | yes | — | — | — |
| `hour` | `integer` | yes | — | — | — |
| `min` | `number` | yes | — | — | — |
| `max` | `number` | yes | — | — | — |
| `sum` | `number` | yes | — | — | — |
| `count` | `integer` | yes | — | — | — |
| `increase` | `number`? | — | — | — | — |

**On create**: required — `seriesId`, `hour`, `min`, `max`, `sum`, `count`

### `Flow`

- gate `read:4 create:4 update:4 delete:5` · closed (`additionalProperties: false`)
- relation `versions` — hasMany `FlowVersion`
- relation `layout` — hasMany `FlowLayout` · optional
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `owner` — belongsTo `User` via `ownerId` · on delete Cascade
- transitions on `status` — `activate`: draft|paused → active @5 · `pause`: active → paused · `archive`: draft|active|paused → archived · `unarchive`: archived → draft

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `description` | `string`? | — | — | — | — |
| `status` | `FlowStatus` = `"draft"` | — | — | — | — |
| `currentVersion` | `integer`? | — | — | `x-litestone-write-policy` | — |
| `ownerId` | `string` | — | — | `x-litestone-kind` | — |
| `runsPerMinute` | `integer`? | — | — | `minimum: 1` | — |
| `maxWrites` | `integer` = `1000` | — | — | `minimum: 0` | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |

**On create**: required — `name` · not accepted — `id`

### `FlowVersion`

- gate `read:4 create:4 update:9 delete:8` · closed (`additionalProperties: false`)
- relation `flow` — belongsTo `Flow` via `flowId` · on delete Cascade
- relation `runs` — hasMany `Run`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `flowId` | `string` | yes | — | — | — |
| `version` | `integer` | yes | — | — | — |
| `definition` | `json` | yes | — | `x-sortable: "json"` `x-aggregatable` | — |
| `authorId` | `string`? | — | — | `x-litestone-kind` | — |

**On create**: required — `flowId`, `version`, `definition` · not accepted — `id`

### `FlowLayout`

- gate `read:4 create:4 update:4 delete:5` · closed (`additionalProperties: false`)
- relation `flow` — belongsTo `Flow` via `flowId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `flowId` | `string` | yes | — | — | — |
| `layout` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |

**On create**: required — `flowId` · not accepted — `id`

### `Run`

- gate `read:4 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `flowVersion` — belongsTo `FlowVersion` via `flowVersionId` · on delete Cascade
- relation `steps` — hasMany `RunStep`
- relation `waits` — hasMany `Wait`
- transitions on `status` — `start`: pending → running · `suspend`: pending|running → waiting · `resume`: waiting → running · `complete`: running → completed · `fail`: pending|running|waiting → failed · `cancel`: pending|running|waiting → cancelled

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `flowVersionId` | `string` | yes | — | — | — |
| `status` | `FlowRunStatus` = `"pending"` | — | — | — | — |
| `trigger` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `context` | `json`? | — | — | `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `currentStage` | `integer` = `0` | — | — | — | — |
| `actorId` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `endedAt` | `string`? | — | — | `format: "date-time"` | — |
| `error` | `string`? | — | — | — | — |
| `heartbeatAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `flowVersionId` · not accepted — `id`

### `RunStep`

- gate `read:4 create:8 update:9 delete:8` · closed (`additionalProperties: false`)
- relation `run` — belongsTo `Run` via `runId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `runId` | `string` | yes | — | — | — |
| `nodeId` | `string` | yes | — | — | — |
| `status` | `FlowStepStatus` | yes | — | — | — |
| `attempts` | `integer` = `0` | — | — | — | — |
| `isFromCache` | `boolean` = `false` | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |
| `output` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `error` | `string`? | — | — | — | — |
| `logs` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |

**On create**: required — `runId`, `nodeId`, `status` · not accepted — `id`

### `Wait`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `run` — belongsTo `Run` via `runId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `resumeKey` | `string` | yes | — | — | — |
| `runId` | `string` | yes | — | — | — |
| `nodeId` | `string` | yes | — | — | — |
| `timeoutAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `resumeKey`, `runId`, `nodeId` · not accepted — `id`

### `FlowCredential`

- gate `read:5 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `provider` | `string` | yes | — | `x-transforms` | — |
| `address` | `string` | yes | — | `x-transforms` | — |
| `auth` | `FlowCredentialAuth` = `"none"` | — | — | — | — |
| `header` | `string`? | — | — | — | — |
| `encoding` | `string`? = `"json"` | — | — | — | — |
| `secret` | `string`? | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `provider`, `address` · not accepted — `id`

### `KvEntry`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `scope` | `string` | yes | — | — | — |
| `key` | `string` | yes | — | — | — |
| `value` | `json` | yes | — | `x-sortable: "json"` `x-aggregatable` | — |
| `expiresAt` | `string`? | — | — | `format: "date-time"` | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |

**On create**: required — `scope`, `key`, `value` · not accepted — `id`

### `AuditTrail`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `operation` | `string` | yes | — | — | — |
| `model` | `string` | yes | — | — | — |
| `field` | `string`? | — | — | — | — |
| `transition` | `string`? | — | — | — | — |
| `recordId` | `string`? | — | — | — | — |
| `before` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `after` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `actorId` | `string`? | — | — | — | — |
| `actorType` | `string`? | — | — | — | — |
| `subjectId` | `string`? | — | — | — | — |
| `episodeId` | `string`? | — | — | — | — |
| `correlationId` | `string`? | — | — | — | — |
| `source` | `string`? | — | — | — | — |
| `origin` | `string`? | — | — | — | — |
| `ip` | `string`? | — | — | — | — |
| `userAgent` | `string`? | — | — | — | — |
| `tenant` | `string`? | — | — | — | — |
| `meta` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `id` | `integer` | — | — | — | — |

**On create**: required — `operation`, `model` · not accepted — `id`

### `User`

- gate `read:1 create:8 update:1 delete:5` · closed (`additionalProperties: false`)
- relation `account` — belongsTo `Account` via `accountId` · optional
- relation `memberships` — hasMany `WorkspaceMember`
- relation `appEditors` — hasMany `AppEditor`
- relation `deployments` — hasMany `Deployment`
- relation `apiKeys` — hasMany `ApiKey`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `email` | `string` | yes | — | `format: "email"` `x-litestone-write-claims` `x-litestone-write-policy` `x-transforms` | — |
| `name` | `string`? | — | — | `x-transforms` | — |
| `isEmailVerified` | `boolean` = `false` | — | — | `x-litestone-write-claims` `x-litestone-write-policy` | — |
| `accountId` | `string`? | — | — | `x-litestone-write-claims` `x-litestone-write-policy` | — |
| `kind` | `UserKind` = `"user"` | — | — | `x-litestone-kind` | — |
| `status` | `UserStatus` = `"pendingVerification"` | — | — | `x-litestone-write-claims` `x-litestone-write-policy` | — |
| `username` | `string`? | — | — | `x-transforms` | — |
| `nickname` | `string`? | — | — | `x-transforms` | — |
| `avatarUrl` | `string`? | — | — | — | — |
| `isSystemAdmin` | `boolean` = `false` | — | — | `x-litestone-write-claims` `x-litestone-write-policy` | — |

**On create**: required — `email` · not accepted — `id`

### `Account`

- gate `read:6 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `users` — hasMany `User`
- relation `workspaces` — hasMany `Workspace`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `kind` | `AccountKind` = `"organization"` | — | — | — | — |
| `status` | `AccountStatus` = `"active"` | — | — | — | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `displayName` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `avatarUrl` | `string`? | — | — | — | — |

**On create**: required — `slug`, `displayName` · not accepted — `id`

### `Workspace`

- gate `read:1 create:1 update:5 delete:6` · version field `version` · closed (`additionalProperties: false`)
- relation `account` — belongsTo `Account` via `accountId`
- relation `members` — hasMany `WorkspaceMember`
- relation `invitations` — hasMany `Invitation`
- relation `projects` — hasMany `Project`
- relation `servers` — hasMany `Server`
- relation `secrets` — hasMany `Secret`
- relation `apiKeys` — hasMany `ApiKey`
- relation `jobs` — hasMany `Job`
- relation `alertRules` — hasMany `AlertRule`
- relation `monitors` — hasMany `Monitor`
- relation `channels` — hasMany `NotificationChannel`
- relation `backupDestinations` — hasMany `BackupDestination`
- relation `flags` — hasMany `Flag`
- relation `auditEvents` — hasMany `AuditEvent`
- relation `flows` — hasMany `Flow`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `accountId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `kind` | `WorkspaceKind` = `"team"` | — | — | — | — |
| `settings` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `status` | `WorkspaceStatus` = `"active"` | — | — | — | — |
| `expiresAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `ingressSecretId` | `string`? | — | — | — | — |
| `ingressZoneId` | `string`? | — | — | — | — |
| `ingressZone` | `string`? | — | — | `x-litestone-kind` | — |
| `ingressCertSecretId` | `string`? | — | — | `x-litestone-kind` | — |
| `ingressCertExpiresAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `accountId`, `name`, `slug` · not accepted — `id`, `version`

### `WorkspaceMember`

- gate `read:1 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | yes | — | — | — |
| `userId` | `string` | — | — | `x-litestone-kind` | — |
| `role` | `WorkspaceRole` = `"viewer"` | — | — | — | — |
| `capabilities` | `Capability[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `invitedBy` | `string`? | — | — | — | — |
| `invitedAt` | `string`? | — | — | `format: "date-time"` | — |
| `acceptedAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `workspaceId` · not accepted — `id`

### `Invitation`

- gate `read:5 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `email` | `string` | yes | — | `format: "email"` `minLength: 6` `maxLength: 200` `x-transforms` | — |
| `role` | `WorkspaceRole` = `"developer"` | — | — | — | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |
| `invitedBy` | `string`? | — | — | — | — |

**On create**: required — `email`, `expiresAt` · not accepted — `id`

### `Secret`

- gate `read:5 create:5 update:5 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `pattern: "^(?=.{1,253}$)[a-z0-9]([-a-z0-9.]*[a-z0-9])?$"` `x-transforms` | `pattern` `regex` |
| `kind` | `SecretKind` = `"generic"` | — | — | — | — |
| `data` | `string` = `"{}"` | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `verifiedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `verifyError` | `string`? | — | — | `x-litestone-kind` | — |
| `createdBy` | `string`? | — | — | — | — |
| `providerKind` | `ProviderKind`? | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name` · not accepted — `id`, `version`

### `ApiKey`

- gate `read:5 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `userId` | `string` | — | — | `x-litestone-kind` | — |
| `credentialId` | `string`? | — | — | `x-litestone-kind` | — |
| `publicKey` | `string`? | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `tokenHint` | `string` | — | — | `x-litestone-kind` | — |
| `scopes` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `expiresAt` | `string`? | — | — | `format: "date-time"` | — |
| `revokedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lastUsedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `totalUses` | `integer` = `0` | — | — | `x-litestone-kind` | — |
| `usageDate` | `string`? | — | — | `x-litestone-kind` | — |
| `usesOnDate` | `integer` = `0` | — | — | `x-litestone-kind` | — |
| `createdBy` | `string`? | — | — | — | — |

**On create**: required — `name` · not accepted — `id`

### `Server`

- gate `read:2 create:4 update:4 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `events` — hasMany `ServerEvent`
- relation `volumes` — hasMany `Volume`
- relation `appServers` — hasMany `AppServer`
- relation `serverNetworks` — hasMany `ServerNetwork`
- transitions on `status` — `drain`: online → draining @5 · `undrain`: draining → online @5 · `provision`: pending → provisioning @5 · `destroy`: pending|provisioning|installing|online|unreachable|draining|stopped → destroying @5 · `checkIn`: pending|installing|unreachable → online @system · `loseContact`: online → unreachable @system · `reportProvisioned`: provisioning → installing @system @5 · `reportRunning`: pending|provisioning|installing|unreachable|stopped → online @system @5 · `reportStopped`: pending|provisioning|installing|online|unreachable|draining → stopped @system @5 · `reportRebuilding`: pending|installing|online|unreachable|draining|stopped → provisioning @system @5 · `reportDestroyed`: destroying → destroyed @system @5
- capabilities — `Server.create` · `Server.update` · `Server.delete` · `Server.drain` · `Server.undrain` · `Server.provision` · `Server.destroy` · read is not graded

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `slug` | `string` | yes | — | `x-transforms` | — |
| `status` | `ServerStatus` = `"pending"` | — | — | — | — |
| `role` | `ServerRole` = `"general"` | — | — | — | — |
| `providerKind` | `ComputeProvider` = `"custom"` | — | — | `x-litestone-kind` | — |
| `providerSecretId` | `string`? | — | — | `x-litestone-kind` | — |
| `providerServerId` | `string`? | — | — | `x-litestone-kind` | — |
| `registerMethod` | `RegisterMethod` = `"imported"` | — | — | `x-litestone-kind` | — |
| `region` | `string` = `"custom"` | — | — | — | — |
| `ipAddress` | `string`? | — | — | — | — |
| `ipv6Address` | `string`? | — | — | — | — |
| `sshPort` | `integer` = `22` | — | — | — | — |
| `sshUser` | `string` = `"root"` | — | — | — | — |
| `sshKeyId` | `string`? | — | SSH key | `x-values` | — |
| `outpostVersion` | `string`? | — | — | — | — |
| `lastHeartbeatAt` | `string`? | — | — | `format: "date-time"` | — |
| `enrollExpiresAt` | `string`? | — | — | `format: "date-time"` | — |
| `outpostPublicKey` | `string`? | — | — | `x-litestone-kind` | — |
| `outpostCert` | `string`? | — | — | `x-litestone-kind` | — |
| `plan` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `actualSpecs` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `health` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `dockerState` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `replication` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `runtime` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `backupPolicy` | `BackupPolicy`? | — | — | `x-sortable: "json"` `x-aggregatable` `x-litestone-kind` | — |
| `backupReading` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` `x-litestone-kind` | — |
| `labels` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |

**On create**: required — `name`, `slug` · not accepted — `id`

### `ServerEvent`

- gate `read:2 create:4 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `kind` | `ServerEventKind` | yes | — | — | — |
| `message` | `string` | yes | — | — | — |
| `metadata` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `noticeOwedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |

**On create**: required — `serverId`, `kind`, `message` · not accepted — `id`

### `OutpostNonce`

- gate `read:8 create:8 update:8 delete:8` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `nonce` | `string` | yes | — | — | — |
| `seenAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `nonce`

### `conduit_targets`

- gate `read:9 create:9 update:9 delete:9` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | yes | — | — | — |
| `kind` | `string` | yes | — | — | — |
| `protocol` | `string` | yes | — | — | — |
| `address` | `string` | yes | — | — | — |
| `auth` | `string` | yes | — | — | — |
| `extra` | `string`? | — | — | — | — |
| `registered_at` | `integer` | yes | — | — | — |
| `last_seen_at` | `integer`? | — | — | — | — |

**On create**: required — `id`, `kind`, `protocol`, `address`, `auth`, `registered_at`

### `conduit_receipts`

- gate `read:9 create:9 update:9 delete:9` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `provider` | `string` | yes | — | — | — |
| `key` | `string` | yes | — | — | — |
| `event_type` | `string` | yes | — | — | — |
| `owner` | `string`? | — | — | — | — |
| `received_at` | `integer` | yes | — | — | — |
| `applied_at` | `integer`? | — | — | — | — |

**On create**: required — `provider`, `key`, `event_type`, `received_at`

### `Volume`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 255` `x-transforms` | — |
| `kind` | `VolumeKind` = `"volume"` | — | — | — | — |
| `driver` | `string` = `"local"` | — | — | — | — |
| `mountPoint` | `string`? | — | — | — | — |
| `sizeBytes` | `integer` = `0` | — | — | — | — |
| `isInUse` | `boolean` = `false` | — | — | — | — |
| `containers` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `dockerCreatedAt` | `string`? | — | — | `format: "date-time"` | — |
| `discoveredAt` | `string` | — | — | `format: "date-time"` | — |
| `lastSeenAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `serverId`, `name` · not accepted — `id`

### `Network`

- gate `read:2 create:5 update:5 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `appNetworks` — hasMany `AppNetwork`
- relation `serverNetworks` — hasMany `ServerNetwork`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `x-transforms` | — |
| `slug` | `string` | yes | — | `x-transforms` | — |
| `kind` | `NetworkKind` = `"mesh"` | — | — | — | — |
| `cidr` | `string` = `"10.0.0.0/16"` | — | — | — | — |
| `providerKind` | `NetworkProvider` = `"netbird"` | — | — | — | — |
| `config` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `slug` · not accepted — `id`, `version`

### `ServerNetwork`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade
- relation `network` — belongsTo `Network` via `networkId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `networkId` | `string` | yes | — | — | — |
| `ipAddress` | `string`? | — | — | — | — |
| `joinedAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `serverId`, `networkId` · not accepted — `id`

### `Project`

- gate `read:2 create:4 update:4 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `environments` — hasMany `Environment`
- relation `apps` — hasMany `App`
- relation `dependencyUses` — hasMany `DependencyUse`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `description` | `string`? | — | — | — | — |
| `status` | `ProjectStatus` = `"active"` | — | — | — | — |
| `tags` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `metadata` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `slug` · not accepted — `id`, `version`

### `Environment`

- gate `read:2 create:4 update:4 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `project` — belongsTo `Project` via `projectId` · on delete Cascade
- relation `apps` — hasMany `App`
- relation `flagOverrides` — hasMany `FlagOverride`
- relation `variables` — hasMany `Variable`
- capabilities — `Environment.create` · `Environment.update` · `Environment.delete` · read is not graded

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `projectId` | `string` | yes | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `tier` | `EnvironmentTier` = `"development"` | — | — | — | — |
| `isProtected` | `boolean` = `false` | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `projectId`, `name`, `slug` · not accepted — `id`, `version`

### `App`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `environment` — belongsTo `Environment` via `environmentId` · on delete Cascade
- relation `project` — belongsTo `Project` via `projectId` · on delete Cascade
- relation `blueprint` — belongsTo `Blueprint` via `blueprintId` · on delete SetNull · optional
- relation `backupDestination` — belongsTo `BackupDestination` via `backupDestinationId` · on delete SetNull · optional
- relation `replicaDestination` — belongsTo `BackupDestination` via `replicaDestinationId` · on delete SetNull · optional
- relation `appBackups` — hasMany `AppBackup`
- relation `appDrills` — hasMany `AppDrill`
- relation `deployments` — hasMany `Deployment`
- relation `jobs` — hasMany `Job`
- relation `appServers` — hasMany `AppServer`
- relation `appPlatforms` — hasMany `AppPlatform`
- relation `appNetworks` — hasMany `AppNetwork`
- relation `domains` — hasMany `Domain`
- relation `domainRoutes` — hasMany `DomainRoute`
- relation `variables` — hasMany `Variable`
- relation `editors` — hasMany `AppEditor`
- relation `crashChannels` — hasMany `AppChannel`
- relation `hub` — hasMany `HubConfig` · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `environmentId` | `string` | yes | — | — | — |
| `projectId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `kind` | `AppKind` = `"container"` | — | — | — | — |
| `status` | `AppStatus` = `"unknown"` | — | — | `x-litestone-kind` | — |
| `source` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `port` | `integer`? | — | — | `minimum: 1` `maximum: 65535` | — |
| `containerPort` | `integer`? | — | — | `minimum: 1` `maximum: 65535` | — |
| `volumePath` | `string`? | — | — | `pattern: "^/[^:,]*$"` `x-transforms` | `pattern` `regex` |
| `extraVolumes` | `VolumeMount[]` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `healthCheck` | `string`? | — | — | `pattern: "^/[^ ]*$"` `x-transforms` | `pattern` `regex` |
| `cpuLimit` | `number`? | — | — | `maximum: 256` `exclusiveMinimum: 0` | — |
| `memLimitMb` | `integer`? | — | — | `minimum: 6` | — |
| `stopGraceSeconds` | `integer`? | — | — | `minimum: 2` | — |
| `healthTimeoutSeconds` | `integer`? | — | — | `minimum: 5` `maximum: 600` | — |
| `command` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `hasExposedPort` | `boolean` = `false` | — | — | — | — |
| `isIngressNamePublished` | `boolean` = `true` | — | — | — | — |
| `swap` | `DeploySwap` = `"stopFirst"` | — | Swap order | — | — |
| `isCrashAlerted` | `boolean` = `true` | — | — | — | — |
| `isDeployedOnPush` | `boolean` = `false` | — | — | `x-litestone-kind` | — |
| `pushSecret` | `string`? | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` `x-litestone-kind` | — |
| `pushActorId` | `string`? | — | — | `x-litestone-kind` | — |
| `deployPublicKey` | `string`? | — | — | `x-litestone-kind` | — |
| `blueprintId` | `string`? | — | — | `x-litestone-kind` | — |
| `groupId` | `string`? | — | — | `x-litestone-kind` | — |
| `composeService` | `string`? | — | — | `pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$"` `x-litestone-kind` | `pattern` `regex` |
| `dependsOn` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` `x-litestone-kind` | — |
| `backupCron` | `string`? | — | — | `minLength: 1` `maxLength: 100` `x-transforms` | — |
| `backupDestinationId` | `string`? | — | — | — | — |
| `replicaDestinationId` | `string`? | — | — | — | — |
| `drillCron` | `string`? | — | — | `minLength: 1` `maxLength: 100` `x-transforms` | — |
| `replicaFoundAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `replicaSyncedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |

**On create**: required — `environmentId`, `name`, `slug` · not accepted — `id`

### `Variable`

- gate `read:2 create:4 update:4 delete:4` · version field `version` · closed (`additionalProperties: false`)
- relation `environment` — belongsTo `Environment` via `environmentId` · on delete Cascade
- relation `app` — belongsTo `App` via `appId` · on delete Cascade · optional
- relation `versions` — hasMany `VariableVersion`
- capabilities — `Variable.create` · `Variable.update` · `Variable.delete` · read is not graded

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `environmentId` | `string` | — | — | — | — |
| `appId` | `string`? | — | — | — | — |
| `key` | `string` | yes | — | `pattern: "^[A-Za-z_][A-Za-z0-9_]{0,99}$"` `x-transforms` | `pattern` `regex` |
| `isSecret` | `boolean` = `false` | — | — | — | — |
| `value` | `string`? | — | — | `minLength: 0` `maxLength: 10000` | — |
| `secretValue` | `string`? | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `revision` | `integer` = `1` | — | — | `x-litestone-kind` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `key` · not accepted — `id`, `version`

### `VariableVersion`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `variable` — belongsTo `Variable` via `variableId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `variableId` | `string` | yes | — | — | — |
| `revision` | `integer` | yes | — | — | — |
| `secretValue` | `string` | yes | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `revokedAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `variableId`, `revision`, `secretValue` · not accepted — `id`

### `Domain`

- gate `read:2 create:4 update:4 delete:4` · version field `version` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `routes` — hasMany `DomainRoute`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `appId` | `string` | yes | — | — | — |
| `hostname` | `string` | yes | — | `minLength: 1` `maxLength: 253` `x-transforms` | — |
| `isPrimary` | `boolean` = `false` | — | — | — | — |
| `redirectTo` | `string`? | — | — | — | — |
| `port` | `integer` = `443` | — | — | — | — |
| `isProxied` | `boolean` = `false` | — | — | — | — |
| `sslMode` | `SslMode` = `"fullStrict"` | — | — | — | — |
| `certSecretId` | `string`? | — | — | `x-litestone-kind` | — |
| `certKind` | `CertKind`? | — | — | `x-litestone-kind` | — |
| `certIssuedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `certExpiresAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `copyCertSecretId` | `string`? | — | — | `x-litestone-kind` | — |
| `copyCertExpiresAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `appId`, `hostname` · not accepted — `id`, `version`

### `DomainRoute`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `domain` — belongsTo `Domain` via `domainId` · on delete Cascade
- relation `app` — belongsTo `App` via `appId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `domainId` | `string` | yes | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `pathPrefix` | `string` | yes | — | `minLength: 2` `maxLength: 200` `x-transforms` | — |

**On create**: required — `domainId`, `appId`, `pathPrefix` · not accepted — `id`

### `AppEditor`

- gate `read:1 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `role` | `EditorRole` = `"edit"` | — | — | — | — |

**On create**: required — `appId`, `userId` · not accepted — `id`

### `AppServer`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `replicaIndex` | `integer` = `0` | — | — | — | — |
| `status` | `AppStatus` = `"unknown"` | — | — | — | — |
| `containerId` | `string`? | — | — | — | — |
| `assignedAt` | `string` | — | — | `format: "date-time"` | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `stoppedAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `appId`, `serverId` · not accepted — `id`

### `AppPlatform`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `appId` | `string` | yes | — | — | — |
| `providerSecretId` | `string` | yes | — | — | — |
| `providerKind` | `PlatformProvider` | yes | — | — | — |
| `providerAccountId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `build` | `PlatformBuild` = `"outpost"` | — | — | — | — |
| `builderServerId` | `string`? | — | — | — | — |
| `hookUrl` | `string`? | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` | — |
| `receiverSecret` | `string`? | — | — | `format: "password"` `x-sortable: "encrypted"` `x-filterable: "encrypted"` `x-aggregatable` `x-litestone-kind` | — |
| `status` | `AppStatus` = `"unknown"` | — | — | `x-litestone-kind` | — |
| `liveVersion` | `string`? | — | — | `x-litestone-kind` | — |
| `observedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |

**On create**: required — `appId`, `providerSecretId`, `providerKind`, `providerAccountId`, `name` · not accepted — `id`

### `AppBackup`

- gate `read:5 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Restrict
- relation `server` — belongsTo `Server` via `serverId` · on delete Restrict · optional
- relation `destination` — belongsTo `BackupDestination` via `destinationId` · on delete Restrict · optional
- relation `deployment` — belongsTo `Deployment` via `deploymentId` · on delete SetNull · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string`? | — | — | — | — |
| `destinationId` | `string`? | — | — | — | — |
| `kind` | `BackupKind` = `"manual"` | — | — | — | — |
| `deploymentId` | `string`? | — | — | — | — |
| `status` | `RunStatus` = `"pending"` | — | — | — | — |
| `sizeBytes` | `integer`? | — | — | — | — |
| `fileCount` | `integer`? | — | — | — | — |
| `location` | `string`? | — | — | `minLength: 0` `maxLength: 500` `x-transforms` | — |
| `error` | `string`? | — | — | `minLength: 0` `maxLength: 2000` | — |
| `sha256` | `string`? | — | — | `minLength: 64` `maxLength: 64` | — |
| `requestedBy` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |

**On create**: required — `appId` · not accepted — `id`

### `AppDrill`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade
- relation `deployment` — belongsTo `Deployment` via `deploymentId` · on delete SetNull · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `deploymentId` | `string`? | — | — | — | — |
| `kind` | `DrillKind` = `"manual"` | — | — | — | — |
| `status` | `RunStatus` = `"pending"` | — | — | — | — |
| `at` | `string`? | — | — | `format: "date-time"` | — |
| `databases` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `report` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `error` | `string`? | — | — | `minLength: 0` `maxLength: 2000` | — |
| `requestedBy` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |

**On create**: required — `appId`, `serverId` · not accepted — `id`

### `AppCopy`

- gate `read:5 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `cron` | `string` | yes | — | `minLength: 1` `maxLength: 100` `x-transforms` | — |
| `status` | `RunStatus`? | — | — | `x-litestone-kind` | — |
| `asOf` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `error` | `string`? | — | — | `minLength: 0` `maxLength: 2000` `x-litestone-kind` | — |
| `refreshedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `releaseId` | `string`? | — | — | `x-litestone-kind` | — |
| `certError` | `string`? | — | — | `minLength: 0` `maxLength: 2000` `x-litestone-kind` | — |
| `isServingMainAddress` | `boolean` = `false` | — | — | — | — |
| `requestedBy` | `string`? | — | — | — | — |

**On create**: required — `appId`, `serverId`, `cron` · not accepted — `id`

### `AppNetwork`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `network` — belongsTo `Network` via `networkId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `networkId` | `string` | yes | — | — | — |
| `ipAddress` | `string`? | — | — | — | — |
| `dnsName` | `string`? | — | — | — | — |
| `joinedAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `appId`, `networkId` · not accepted — `id`

### `Deployment`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `triggeredByUser` — belongsTo `User` via `triggeredBy` · optional
- relation `steps` — hasMany `DeploymentStep`
- relation `appBackups` — hasMany `AppBackup`
- relation `appDrills` — hasMany `AppDrill`
- transitions on `status` — `build`: pending → building @system · `succeed`: building → success @system · `fail`: pending|building → failed @system · `cancel`: pending|building → cancelled · `rollback`: success → rolledBack @5

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `status` | `DeployStatus` = `"pending"` | — | — | — | — |
| `trigger` | `DeployTrigger` = `"button"` | — | — | — | — |
| `fromImage` | `string`? | — | — | — | — |
| `toImage` | `string`? | — | — | — | — |
| `commitSha` | `string`? | — | — | `x-litestone-kind` | — |
| `commitMessage` | `string`? | — | — | — | — |
| `branch` | `string`? | — | — | `x-litestone-kind` | — |
| `commitAuthor` | `string`? | — | — | — | — |
| `builtImage` | `string`? | — | — | `x-litestone-kind` | — |
| `imageSha256` | `string`? | — | — | `x-litestone-kind` | — |
| `swap` | `DeploySwap`? | — | — | `x-litestone-kind` | — |
| `swapReason` | `string`? | — | — | `x-litestone-kind` | — |
| `releaseId` | `string`? | — | — | `x-litestone-kind` | — |
| `schemaHash` | `string`? | — | — | `x-litestone-kind` | — |
| `pivot` | `DeployPivot`? | — | — | `x-litestone-kind` | — |
| `platformVersion` | `string`? | — | — | `x-litestone-kind` | — |
| `previousDeploymentId` | `string`? | — | — | `x-litestone-kind` | — |
| `configSnapshot` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `triggeredBy` | `string`? | — | — | — | — |
| `queuedAt` | `string` | — | — | `format: "date-time"` | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `durationMs` | `integer`? | — | — | `x-litestone-kind` | — |

**On create**: required — `appId` · not accepted — `id`

### `DeploymentStep`

- gate `read:2 create:4 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `deployment` — belongsTo `Deployment` via `deploymentId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `deploymentId` | `string` | yes | — | — | — |
| `position` | `integer` = `0` | — | — | — | — |
| `name` | `string` | yes | — | — | — |
| `status` | `StepStatus` = `"pending"` | — | — | — | — |
| `output` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |

**On create**: required — `deploymentId`, `name` · not accepted — `id`

### `Job`

- gate `read:2 create:4 update:4 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `app` — belongsTo `App` via `appId` · optional
- relation `runs` — hasMany `JobRun`
- transitions on `status` — `start`: pending|failed → running @system · `idle`: running → pending @system · `fail`: running → failed @system · `cancel`: pending|running|failed → cancelled

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `appId` | `string`? | — | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `kind` | `JobKind` = `"oneShot"` | — | — | — | — |
| `status` | `JobStatus` = `"pending"` | — | — | — | — |
| `command` | `string`? | — | — | — | — |
| `cronExpression` | `string`? | — | — | — | — |
| `timeoutSeconds` | `integer` = `300` | — | — | `minimum: 5` `maximum: 3600` | — |
| `retryLimit` | `integer` = `3` | — | — | — | — |
| `retryCount` | `integer` = `0` | — | — | `x-litestone-kind` | — |
| `lastRunAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lastRunStatus` | `RunStatus`? | — | — | `x-litestone-kind` | — |

**On create**: required — `name` · not accepted — `id`

### `JobRun`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `job` — belongsTo `Job` via `jobId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `jobId` | `string` | yes | — | — | — |
| `status` | `RunStatus` = `"pending"` | — | — | — | — |
| `trigger` | `string` = `"manual"` | — | — | — | — |
| `startedAt` | `string` | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |
| `exitCode` | `integer`? | — | — | — | — |
| `error` | `string`? | — | — | — | — |
| `output` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |

**On create**: required — `jobId` · not accepted — `id`

### `Recipe`

- gate `read:4 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `runs` — hasMany `RecipeRun`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 120` `x-transforms` | — |
| `slug` | `string` | yes | — | `x-transforms` | — |
| `description` | `string`? | — | — | `minLength: 0` `maxLength: 500` | — |
| `script` | `string` | yes | — | `minLength: 1` `maxLength: 20000` | — |
| `timeoutSeconds` | `integer` = `300` | — | — | `minimum: 5` `maximum: 3600` | — |
| `lastRunAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `runCount` | `integer` = `0` | — | — | `x-litestone-kind` | — |
| `createdBy` | `string`? | — | — | — | — |

**On create**: required — `name`, `slug`, `script` · not accepted — `id`

### `RecipeRun`

- gate `read:2 create:4 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `recipe` — belongsTo `Recipe` via `recipeId` · on delete Cascade
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `recipeId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `status` | `RunStatus` = `"pending"` | — | — | — | — |
| `script` | `string` | yes | — | — | — |
| `requestedBy` | `string`? | — | — | — | — |
| `exitCode` | `integer`? | — | — | — | — |
| `stdout` | `string`? | — | — | — | — |
| `stderr` | `string`? | — | — | — | — |
| `error` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |

**On create**: required — `recipeId`, `serverId`, `script` · not accepted — `id`

### `DiskUsage`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `imagesTotal` | `integer` = `0` | — | — | — | — |
| `imagesUnused` | `integer` = `0` | — | — | — | — |
| `imagesDangling` | `integer` = `0` | — | — | — | — |
| `imageBytes` | `integer` = `0` | — | — | — | — |
| `imagesReclaimableBytes` | `integer` = `0` | — | — | — | — |
| `containersRunning` | `integer` = `0` | — | — | — | — |
| `containersStopped` | `integer` = `0` | — | — | — | — |
| `containersReclaimableBytes` | `integer` = `0` | — | — | — | — |
| `buildCacheBytes` | `integer` = `0` | — | — | — | — |
| `buildCacheReclaimableBytes` | `integer` = `0` | — | — | — | — |
| `reportedAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `serverId` · not accepted — `id`

### `ServerPosture`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `at` | `string` | yes | — | `format: "date-time"` | — |
| `readings` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `controls` | `json` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `failing` | `integer` = `0` | — | — | — | — |
| `unknown` | `integer` = `0` | — | — | — | — |

**On create**: required — `serverId`, `at` · not accepted — `id`

### `MaintenanceRun`

- gate `read:2 create:4 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `server` — belongsTo `Server` via `serverId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `kind` | `MaintenanceKind` | yes | — | — | — |
| `status` | `RunStatus` = `"pending"` | — | — | — | — |
| `targets` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `keepImages` | `integer` = `3` | — | — | `minimum: 0` `maximum: 50` | — |
| `requestedBy` | `string`? | — | — | — | — |
| `freedBytes` | `integer` = `0` | — | — | — | — |
| `upgrades` | `PackageUpgrade[]` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `detail` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `error` | `string`? | — | — | — | — |
| `startedAt` | `string`? | — | — | `format: "date-time"` | — |
| `finishedAt` | `string`? | — | — | `format: "date-time"` | — |
| `durationMs` | `integer`? | — | — | — | — |

**On create**: required — `serverId`, `kind` · not accepted — `id`

### `Flag`

- gate `read:2 create:4 update:4 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `overrides` — hasMany `FlagOverride`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `key` | `string` | yes | — | `minLength: 1` `maxLength: 120` `x-transforms` | — |
| `description` | `string`? | — | — | — | — |
| `type` | `FlagType` = `"boolean"` | — | — | — | — |
| `tags` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `variants` | `json` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `isEnabled` | `boolean` = `false` | — | — | — | — |
| `rollout` | `integer` = `100` | — | — | `minimum: 0` `maximum: 100` | — |
| `createdBy` | `string`? | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `key` · not accepted — `id`, `version`

### `FlagOverride`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `flag` — belongsTo `Flag` via `flagId` · on delete Cascade
- relation `environment` — belongsTo `Environment` via `environmentId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `flagId` | `string` | yes | — | — | — |
| `environmentId` | `string` | yes | — | — | — |
| `isEnabled` | `boolean` = `false` | — | — | — | — |
| `rollout` | `integer` = `100` | — | — | `minimum: 0` `maximum: 100` | — |
| `variantKey` | `string`? | — | — | — | — |

**On create**: required — `flagId`, `environmentId` · not accepted — `id`

### `NotificationChannel`

- gate `read:2 create:5 update:5 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `rules` — hasMany `AlertRuleChannel`
- relation `monitors` — hasMany `MonitorChannel`
- relation `apps` — hasMany `AppChannel`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `kind` | `ChannelKind` | yes | — | — | — |
| `config` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `secretId` | `string`? | — | — | `x-litestone-kind` | — |
| `isActive` | `boolean` = `true` | — | — | — | — |
| `isPagedForFleet` | `boolean` = `true` | — | — | — | — |
| `lastTestAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lastDeliveryAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lastError` | `string`? | — | — | `x-litestone-kind` | — |
| `lastErrorAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `createdBy` | `string`? | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `kind` · accepted and never stored — `secret` · not accepted — `id`, `version`

### `BackupDestination`

- gate `read:2 create:5 update:5 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `appBackups` — hasMany `AppBackup`
- relation `apps` — hasMany `App`
- relation `replicaApp` — hasMany `App` · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `endpoint` | `string` | yes | Endpoint URL | `format: "uri"` `x-transforms` | — |
| `region` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `bucket` | `string` | yes | — | `minLength: 3` `maxLength: 63` `x-transforms` | — |
| `prefix` | `string` = `""` | — | — | `minLength: 0` `maxLength: 200` `x-transforms` | — |
| `secretId` | `string`? | — | — | `x-litestone-kind` | — |
| `lastTestAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lockDays` | `integer`? | — | — | `x-litestone-kind` | — |
| `lockAttestedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `createdBy` | `string`? | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `endpoint`, `region`, `bucket` · accepted and never stored — `secret` · not accepted — `id`, `version`

### `AlertRule`

- gate `read:2 create:5 update:5 delete:5` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `alerts` — hasMany `Alert`
- relation `channels` — hasMany `AlertRuleChannel`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `description` | `string`? | — | — | — | — |
| `severity` | `AlertSeverity` = `"warning"` | — | — | — | — |
| `metricName` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `operator` | `ComparisonOp` = `"gt"` | — | — | — | — |
| `threshold` | `number` | yes | — | — | — |
| `forMinutes` | `integer` = `0` | — | — | `minimum: 0` `maximum: 1440` | — |
| `clearForMinutes` | `integer` = `0` | — | — | `minimum: 0` `maximum: 1440` | — |
| `refireAfterMinutes` | `integer` = `0` | — | — | `minimum: 0` `maximum: 10080` | — |
| `isActive` | `boolean` = `true` | — | — | — | — |
| `snoozedUntil` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `metricName`, `threshold` · not accepted — `id`, `version`

### `AlertRuleChannel`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `rule` — belongsTo `AlertRule` via `ruleId` · on delete Cascade
- relation `channel` — belongsTo `NotificationChannel` via `channelId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `ruleId` | `string` | yes | — | — | — |
| `channelId` | `string` | yes | — | — | — |

**On create**: required — `ruleId`, `channelId` · not accepted — `id`

### `Alert`

- gate `read:2 create:8 update:4 delete:8` · closed (`additionalProperties: false`)
- relation `rule` — belongsTo `AlertRule` via `ruleId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `ruleId` | `string` | yes | — | — | — |
| `status` | `AlertStatus` = `"firing"` | — | — | — | — |
| `severity` | `AlertSeverity` | yes | — | — | — |
| `subjectType` | `AlertSubject` | yes | — | — | — |
| `subjectId` | `string` | yes | — | — | — |
| `valueAtTrigger` | `number` = `0` | — | — | — | — |
| `message` | `string` | yes | — | — | — |
| `firedAt` | `string` | — | — | `format: "date-time"` | — |
| `resolvedAt` | `string`? | — | — | `format: "date-time"` | — |
| `acknowledgedBy` | `string`? | — | — | — | — |
| `acknowledgedAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `ruleId`, `severity`, `subjectType`, `subjectId`, `message` · not accepted — `id`

### `Monitor`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `checks` — hasMany `MonitorCheck`
- relation `events` — hasMany `MonitorEvent`
- relation `uptimeDays` — hasMany `MonitorUptimeDay`
- relation `channels` — hasMany `MonitorChannel`
- transitions on `status` — `markUp`: pending|down → up @system · `markDown`: pending|up → down @system · `pause`: pending|up|down → paused @5 · `resume`: paused → pending @5 · `retarget`: up|down → pending @system

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `appId` | `string`? | — | — | — | — |
| `isManaged` | `boolean` = `false` | — | — | `x-litestone-kind` | — |
| `url` | `string` | yes | — | `format: "uri"` `x-transforms` | — |
| `method` | `HttpMethod` = `"GET"` | — | — | — | — |
| `headers` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `body` | `string`? | — | — | — | — |
| `intervalSeconds` | `integer` = `120` | — | — | `minimum: 60` `maximum: 86400` | — |
| `retries` | `integer` = `2` | — | — | `minimum: 0` `maximum: 10` | — |
| `retryIntervalSeconds` | `integer` = `120` | — | — | `minimum: 60` | — |
| `timeoutMs` | `integer` = `10000` | — | — | `minimum: 1000` `maximum: 60000` | — |
| `acceptedStatus` | `string` = `"200-299"` | — | — | `minLength: 3` `maxLength: 200` `x-transforms` | — |
| `maxRedirects` | `integer` = `10` | — | — | `minimum: 0` `maximum: 20` | — |
| `isTlsIgnored` | `boolean` = `false` | — | — | — | — |
| `isInverted` | `boolean` = `false` | — | — | — | — |
| `resendEvery` | `integer` = `0` | — | — | `minimum: 0` | — |
| `tags` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `status` | `MonitorStatus` = `"pending"` | — | — | — | — |
| `failStreak` | `integer` = `0` | — | — | `x-litestone-kind` | — |
| `lastCheckedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `nextCheckAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `lastLatencyMs` | `integer`? | — | — | `x-litestone-kind` | — |
| `certExpiresAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `certWarnedDays` | `integer`? | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `url` · not accepted — `id`

### `MonitorCheck`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `monitor` — belongsTo `Monitor` via `monitorId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `monitorId` | `string` | yes | — | — | — |
| `at` | `string` | — | — | `format: "date-time"` | — |
| `isOk` | `boolean` | yes | — | — | — |
| `statusCode` | `integer`? | — | — | — | — |
| `latencyMs` | `integer`? | — | — | — | — |
| `message` | `string` | yes | — | — | — |

**On create**: required — `monitorId`, `isOk`, `message` · not accepted — `id`

### `MonitorUptimeDay`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `monitor` — belongsTo `Monitor` via `monitorId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `monitorId` | `string` | yes | — | — | — |
| `day` | `string` | yes | — | `format: "date-time"` | — |
| `checks` | `integer` | yes | — | — | — |
| `okChecks` | `integer` | yes | — | — | — |
| `avgLatencyMs` | `integer`? | — | — | — | — |
| `maxLatencyMs` | `integer`? | — | — | — | — |

**On create**: required — `monitorId`, `day`, `checks`, `okChecks` · not accepted — `id`

### `MonitorEvent`

- gate `read:2 create:8 update:8 delete:8` · closed (`additionalProperties: false`)
- relation `monitor` — belongsTo `Monitor` via `monitorId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `monitorId` | `string` | yes | — | — | — |
| `at` | `string` | — | — | `format: "date-time"` | — |
| `fromStatus` | `MonitorStatus` | yes | — | — | — |
| `toStatus` | `MonitorStatus` | yes | — | — | — |
| `message` | `string` | yes | — | — | — |
| `noticeOwedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |

**On create**: required — `monitorId`, `fromStatus`, `toStatus`, `message` · not accepted — `id`

### `MonitorChannel`

- gate `read:2 create:5 update:5 delete:5` · closed (`additionalProperties: false`)
- relation `monitor` — belongsTo `Monitor` via `monitorId` · on delete Cascade
- relation `channel` — belongsTo `NotificationChannel` via `channelId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `monitorId` | `string` | yes | — | — | — |
| `channelId` | `string` | yes | — | — | — |

**On create**: required — `monitorId`, `channelId` · not accepted — `id`

### `AppChannel`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete Cascade
- relation `channel` — belongsTo `NotificationChannel` via `channelId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `appId` | `string` | yes | — | — | — |
| `channelId` | `string` | yes | — | — | — |

**On create**: required — `appId`, `channelId` · not accepted — `id`

### `Dashboard`

- gate `read:2 create:4 update:4 delete:4` · version field `version` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `tiles` — hasMany `DashboardTile`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 120` `x-transforms` | — |
| `slug` | `string` | yes | — | `x-transforms` | — |
| `description` | `string`? | — | — | — | — |
| `icon` | `string`? | — | — | `minLength: 0` `maxLength: 8` | — |
| `isPinned` | `boolean` = `false` | — | — | — | — |
| `createdBy` | `string`? | — | — | — | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `name`, `slug` · not accepted — `id`, `version`

### `DashboardTile`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `dashboard` — belongsTo `Dashboard` via `dashboardId` · on delete Cascade
- relation `server` — belongsTo `Server` via `serverId` · on delete SetNull · optional
- relation `app` — belongsTo `App` via `appId` · on delete SetNull · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `dashboardId` | `string` | yes | — | — | — |
| `kind` | `TileKind` | yes | — | — | — |
| `serverId` | `string`? | — | — | — | — |
| `appId` | `string`? | — | — | — | — |
| `config` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `cols` | `integer` = `1` | — | — | `minimum: 1` `maximum: 3` | — |
| `position` | `integer` = `0` | — | — | — | — |

**On create**: required — `dashboardId`, `kind` · not accepted — `id`

### `AuditEvent`

- gate `read:5 create:8 update:9 delete:9` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string`? | — | — | `x-litestone-kind` | — |
| `actorId` | `string`? | — | — | — | — |
| `actorType` | `ActorKind` = `"user"` | — | — | — | — |
| `onBehalfOfId` | `string`? | — | — | — | — |
| `action` | `string` | yes | — | — | — |
| `subjectType` | `string` | yes | — | — | — |
| `subjectId` | `string` | yes | — | — | — |
| `diff` | `json`? | — | — | `x-sortable: "json"` `x-aggregatable` | — |

**On create**: required — `action`, `subjectType`, `subjectId` · not accepted — `id`

### `Blueprint`

- gate `read:1 create:7 update:7 delete:7` · version field `revision` · closed (`additionalProperties: false`)
- relation `params` — hasMany `BlueprintParam`
- relation `apps` — hasMany `App`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `slug` | `string` | yes | — | `minLength: 1` `maxLength: 64` `x-transforms` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `category` | `string` | yes | — | `minLength: 1` `maxLength: 40` `x-transforms` | — |
| `description` | `string` | yes | — | `minLength: 1` `maxLength: 300` `x-transforms` | — |
| `version` | `string` | yes | — | `minLength: 1` `maxLength: 40` `x-transforms` | — |
| `image` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `icon` | `string`? | — | — | `minLength: 1` `maxLength: 8` `x-transforms` | — |
| `brandColor` | `string`? | — | — | `minLength: 4` `maxLength: 9` `x-transforms` | — |
| `appKind` | `AppKind` = `"container"` | — | — | — | — |
| `port` | `integer`? | — | — | `minimum: 1` `maximum: 65535` | — |
| `volumePath` | `string`? | — | — | `pattern: "^/[^:,]*$"` `x-transforms` | `pattern` `regex` |
| `extraVolumes` | `VolumeMount[]` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `healthCheck` | `string`? | — | — | `pattern: "^/[^ ]*$"` `x-transforms` | `pattern` `regex` |
| `cpuLimit` | `number`? | — | — | `maximum: 256` `exclusiveMinimum: 0` | — |
| `memLimitMb` | `integer`? | — | — | `minimum: 6` | — |
| `command` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `composeService` | `string`? | — | — | `pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$"` | `pattern` `regex` |
| `dependsOn` | `string[]` = `[]` | — | — | `x-sortable: "array"` `x-aggregatable` | — |
| `siblings` | `BlueprintService[]` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `notes` | `string`? | — | — | `minLength: 0` `maxLength: 1000` | — |
| `links` | `json` = `[]` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `environment` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` | — |
| `deprecatedAt` | `string`? | — | — | `format: "date-time"` | — |
| `revision` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — `slug`, `name`, `category`, `description`, `version`, `image` · not accepted — `id`, `revision`

### `BlueprintParam`

- gate `read:1 create:7 update:7 delete:7` · closed (`additionalProperties: false`)
- relation `blueprint` — belongsTo `Blueprint` via `blueprintId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `blueprintId` | `string` | yes | — | — | — |
| `key` | `string` | yes | — | `minLength: 1` `maxLength: 100` `x-transforms` | — |
| `label` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `hint` | `string`? | — | — | `minLength: 0` `maxLength: 200` `x-transforms` | — |
| `defaultValue` | `string`? | — | — | `minLength: 0` `maxLength: 500` | — |
| `isRequired` | `boolean` = `false` | — | — | — | — |
| `isSecret` | `boolean` = `false` | — | — | — | — |
| `generate` | `ParamGenerator`? | — | — | — | — |
| `generateLength` | `integer`? | — | — | `minimum: 1` `maximum: 256` | — |
| `validRegex` | `string`? | — | — | `minLength: 1` `maxLength: 500` | — |
| `position` | `integer` = `0` | — | — | — | — |

**On create**: required — `blueprintId`, `key`, `label` · not accepted — `id`

### `RegistryImage`

- gate `read:2 create:8 update:8 delete:5` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `repository` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `tag` | `string` | yes | — | `minLength: 1` `maxLength: 128` `x-transforms` | — |
| `digest` | `string` | yes | — | `minLength: 1` `maxLength: 100` `x-transforms` | — |
| `sizeBytes` | `integer` = `0` | — | — | — | — |
| `isInUse` | `boolean` = `false` | — | — | — | — |
| `pushedAt` | `string`? | — | — | `format: "date-time"` | — |
| `pushedBy` | `string`? | — | — | `minLength: 0` `maxLength: 120` `x-transforms` | — |
| `observedAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `repository`, `tag`, `digest` · not accepted — `id`

### `Dependency`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `uses` — hasMany `DependencyUse`

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 214` `x-transforms` | — |
| `latest` | `string`? | — | — | `x-litestone-kind` | — |
| `deprecation` | `string`? | — | — | `x-litestone-kind` | — |
| `advisories` | `json` = `{}` | — | — | `x-sortable: "json"` `x-aggregatable` `x-litestone-kind` | — |
| `checkedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `checkError` | `string`? | — | — | `x-litestone-kind` | — |

**On create**: required — `name` · not accepted — `id`

### `DependencyUse`

- gate `read:2 create:4 update:4 delete:4` · closed (`additionalProperties: false`)
- relation `project` — belongsTo `Project` via `projectId` · on delete Cascade
- relation `dependency` — belongsTo `Dependency` via `dependencyId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `projectId` | `string` | yes | — | — | — |
| `dependencyId` | `string` | yes | — | — | — |
| `member` | `string` | yes | — | `minLength: 1` `maxLength: 214` `x-transforms` | — |
| `memberPath` | `string` = `""` | — | — | `minLength: 0` `maxLength: 300` `x-transforms` | — |
| `isPublished` | `boolean` = `false` | — | — | — | — |
| `kind` | `DependencyKind` | yes | — | — | — |
| `declared` | `string` | yes | — | `minLength: 1` `maxLength: 200` `x-transforms` | — |
| `installed` | `string`? | — | — | `minLength: 0` `maxLength: 100` `x-transforms` | — |
| `observedAt` | `string` | — | — | `format: "date-time"` | — |

**On create**: required — `projectId`, `dependencyId`, `member`, `kind`, `declared` · not accepted — `id`

### `HubConfig`

- gate `read:7 create:7 update:7 delete:7` · version field `version` · closed (`additionalProperties: false`)
- relation `app` — belongsTo `App` via `appId` · on delete SetNull · optional

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` = `"hub"` | — | — | — | — |
| `installId` | `string` | — | — | `x-litestone-kind` | — |
| `logoUrl` | `string`? | — | — | `format: "uri"` `x-transforms` | — |
| `heartbeatTimeoutSeconds` | `integer` = `120` | — | — | `minimum: 30` `maximum: 3600` | — |
| `isTwoFactorRequiredForOwners` | `boolean` = `false` | — | — | — | — |
| `isApiKeyAuthAllowed` | `boolean` = `true` | — | — | — | — |
| `isBotUserAllowed` | `boolean` = `true` | — | — | — | — |
| `backupKeepLocalCount` | `integer` = `7` | — | — | `minimum: 1` `maximum: 1000` | — |
| `backupKeepLocalDays` | `integer`? | — | — | `minimum: 1` `maximum: 3650` | — |
| `backupKeepRemoteCount` | `integer` = `7` | — | — | `minimum: 1` `maximum: 1000` | — |
| `backupKeepRemoteDays` | `integer`? | — | — | `minimum: 1` `maximum: 3650` | — |
| `retentionCheckDays` | `integer` = `30` | — | — | `minimum: 1` `maximum: 3650` | — |
| `retentionEventDays` | `integer` = `90` | — | — | `minimum: 1` `maximum: 3650` | — |
| `retentionAlertDays` | `integer` = `90` | — | — | `minimum: 1` `maximum: 3650` | — |
| `retentionNotificationDays` | `integer` = `90` | — | — | `minimum: 1` `maximum: 3650` | — |
| `encryptionKeyEscrowedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `encryptionKeyFingerprint` | `string`? | — | — | `x-litestone-kind` | — |
| `appId` | `string`? | — | — | `x-litestone-kind` | — |
| `version` | `integer` | — | — | `x-litestone-kind` | — |

**On create**: required — nothing · not accepted — `id`, `version`

### `Notification`

- gate `read:0 create:8 update:1 delete:8` · closed (`additionalProperties: false`)
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `type` | `string` | yes | — | — | — |
| `data` | `json` | yes | — | `x-sortable: "json"` `x-aggregatable` | — |
| `subjectType` | `NotificationContext`? | — | — | — | — |
| `subjectId` | `string`? | — | — | — | — |
| `deliveryKey` | `string`? | — | — | — | — |
| `readAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `userId`, `type`, `data` · not accepted — `id`

### `Reminder`

- gate `read:2 create:2 update:2 delete:8` · closed (`additionalProperties: false`)
- relation `workspace` — belongsTo `Workspace` via `workspaceId` · on delete Cascade
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `workspaceId` | `string` | — | — | `x-litestone-kind` | — |
| `userId` | `string` | — | — | `x-litestone-kind` | — |
| `subjectType` | `NotificationContext`? | — | — | — | — |
| `subjectId` | `string`? | — | — | — | — |
| `note` | `string` | yes | — | `minLength: 1` `maxLength: 500` `x-transforms` | — |
| `at` | `string` | yes | — | `format: "date-time"` | — |
| `firedAt` | `string`? | — | — | `format: "date-time"` `x-litestone-kind` | — |
| `cancelledAt` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `note`, `at` · not accepted — `id`

### `NotificationPreference`

- gate `read:1 create:1 update:1 delete:1` · closed (`additionalProperties: false`)
- relation `user` — belongsTo `User` via `userId` · on delete Cascade

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `id` | `string` | — | — | — | — |
| `userId` | `string` | yes | — | — | — |
| `kind` | `NotificationKind` | yes | — | — | — |
| `email` | `boolean` = `false` | — | — | — | — |
| `inApp` | `boolean` = `true` | — | — | — | — |

**On create**: required — `userId`, `kind` · not accepted — `id`

### `fleetByProvider`

- view — read-only · gate `read:2 create:9 update:9 delete:9` · closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `workspaceId` | `string` | — | — | — | — |
| `providerKind` | `ComputeProvider` | — | — | — | — |
| `region` | `string` | — | — | — | — |
| `servers` | `integer` | — | — | — | — |
| `vcpu` | `integer` | — | — | — | — |
| `ramGb` | `integer` | — | — | — | — |

## Types

`type T { … }` declarations. No table, no rows, no gate — a payload shape a
`$ref` points at, and what a service `input:` validates against.

### `WorkspaceStatusChange`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `workspaceId` | `string` | yes | — | — | — |
| `status` | `WorkspaceStatus` | yes | — | — | — |

**On create**: required — `workspaceId`, `status`

### `UserStatusChange`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `userId` | `string` | yes | — | — | — |
| `status` | `UserStatus` | yes | — | — | — |

**On create**: required — `userId`, `status`

### `SystemAdminChange`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `userId` | `string` | yes | — | — | — |
| `isSystemAdmin` | `boolean` | yes | — | — | — |

**On create**: required — `userId`, `isSystemAdmin`

### `NewBot`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `workspaceId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `role` | `WorkspaceRole`? | — | — | — | — |

**On create**: required — `workspaceId`, `name`

### `FlagChange`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `flagId` | `string` | yes | — | — | — |
| `isEnabled` | `boolean` | yes | — | — | — |

**On create**: required — `flagId`, `isEnabled`

### `WorkspaceMemberAdd`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `userId` | `string` | yes | — | — | — |
| `role` | `WorkspaceRole`? | — | — | — | — |

**On create**: required — `userId`

### `WorkspaceMemberRole`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `userId` | `string` | yes | — | — | — |
| `role` | `WorkspaceRole` | yes | — | — | — |

**On create**: required — `userId`, `role`

### `AppEditorAdd`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |
| `userId` | `string`? | — | — | — | — |
| `email` | `string`? | — | — | `format: "email"` `x-transforms` | — |
| `role` | `EditorRole`? | — | — | — | — |

**On create**: required — `appId`

### `PackageUpgrade`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `package` | `string` | yes | — | — | — |
| `from` | `string`? | — | — | — | — |
| `to` | `string` | yes | — | — | — |

**On create**: required — `package`, `to`

### `TileAdd`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `kind` | `TileKind` | yes | — | — | — |
| `serverId` | `string`? | — | — | — | — |
| `appId` | `string`? | — | — | — | — |
| `config` | `json`? | — | — | — | — |
| `cols` | `integer`? | — | — | — | — |

**On create**: required — `kind`

### `TileUpdate`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `tileId` | `string` | yes | — | — | — |
| `kind` | `TileKind`? | — | — | — | — |
| `serverId` | `string`? | — | — | — | — |
| `appId` | `string`? | — | — | — | — |
| `config` | `json`? | — | — | — | — |
| `cols` | `integer`? | — | — | — | — |

**On create**: required — `tileId`

### `TileRemove`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `tileId` | `string` | yes | — | — | — |

**On create**: required — `tileId`

### `DashboardReorder`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `ids` | `string[]` = `[]` | yes | — | — | — |

**On create**: required — `ids`

### `AlertChannelRef`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `channelId` | `string` | yes | — | — | — |

**On create**: required — `channelId`

### `MonitorChannelRef`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `channelId` | `string` | yes | — | — | — |

**On create**: required — `channelId`

### `AlertSnooze`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `minutes` | `integer` | yes | — | — | — |

**On create**: required — `minutes`

### `NetworkAttach`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |
| `ipAddress` | `string`? | — | — | — | — |

**On create**: required — `serverId`

### `NetworkDetach`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |

**On create**: required — `serverId`

### `VolumeMount`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `name` | `string` | yes | — | `pattern: "^[a-z0-9][a-z0-9_-]{0,62}$"` | `pattern` `regex` |
| `path` | `string` | yes | — | `pattern: "^/[^:,]*$"` `x-transforms` | `pattern` `regex` |

**On create**: required — `name`, `path`

### `BlueprintService`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `composeService` | `string` | yes | — | `pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$"` | `pattern` `regex` |
| `image` | `string` | yes | — | — | — |
| `command` | `string[]` = `[]` | yes | — | — | — |
| `volumePath` | `string`? | — | — | — | — |
| `extraVolumes` | `json`? | — | — | — | — |
| `environment` | `json`? | — | — | — | — |
| `cpuLimit` | `number`? | — | — | — | — |
| `memLimitMb` | `integer`? | — | — | — | — |
| `dependsOn` | `string[]` = `[]` | yes | — | — | — |

**On create**: required — `composeService`, `image`, `command`, `dependsOn`

### `VolumeReport`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `server_id` | `string` | yes | — | — | — |
| `volumes` | `array` = `[]` | yes | — | — | — |

**On create**: required — `server_id`, `volumes`

### `DomainCertUpload`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `certPem` | `string` | yes | — | `minLength: 1` `maxLength: 100000` | — |
| `keyPem` | `string` | yes | — | `minLength: 1` `maxLength: 100000` | — |
| `expiresAt` | `string` | yes | — | `format: "date-time"` | — |
| `issuedAt` | `string`? | — | — | `format: "date-time"` | — |
| `kind` | `string`? | — | — | — | — |

**On create**: required — `certPem`, `keyPem`, `expiresAt`

### `NotificationPreferenceSave`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `kind` | `NotificationKind` | yes | — | — | — |
| `email` | `boolean`? | — | — | — | — |
| `inApp` | `boolean`? | — | — | — | — |

**On create**: required — `kind`

### `NotificationPreferenceReset`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `kind` | `NotificationKind`? | — | — | — | — |

**On create**: required — nothing

### `AppFromBlueprint`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `blueprintId` | `string` | yes | — | — | — |
| `environmentId` | `string` | yes | — | — | — |
| `name` | `string`? | — | — | — | — |
| `values` | `json`? | — | — | — | — |

**On create**: required — `blueprintId`, `environmentId`

### `ProjectFromRepo`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `name` | `string` | yes | — | — | — |
| `slug` | `string`? | — | — | — | — |
| `repo` | `string` | yes | — | — | — |
| `branch` | `string`? | — | — | — | — |
| `dockerfile` | `string`? | — | — | — | — |
| `serverId` | `string`? | — | — | — | — |
| `hostname` | `string`? | — | — | — | — |
| `isDeployedOnPush` | `boolean`? | — | — | — | — |
| `isConnecting` | `boolean`? | — | — | — | — |

**On create**: required — `name`, `repo`

### `AppRepoDockerfile`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `repo` | `string` | yes | — | — | — |
| `branch` | `string`? | — | — | — | — |

**On create**: required — `repo`

### `AppPlace`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |
| `replicaIndex` | `integer`? | — | — | — | — |

**On create**: required — `serverId`

### `AppUnplace`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |
| `replicaIndex` | `integer`? | — | — | — | — |

**On create**: required — `serverId`

### `AppVolumeRestore`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |
| `path` | `string`? | — | — | — | — |
| `backupId` | `string`? | — | — | — | — |
| `isOverwriting` | `boolean`? | — | — | — | — |

**On create**: required — `serverId`

### `DeploymentRollback`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `isRestoringVolume` | `boolean`? | — | — | — | — |
| `hasTodaysSecrets` | `boolean`? | — | — | — | — |

**On create**: required — nothing

### `AppStudioOpen`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |

**On create**: required — `serverId`

### `AppReplicaRestore`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `serverId` | `string` | yes | — | — | — |
| `at` | `string`? | — | — | `format: "date-time"` | — |
| `isOverwriting` | `boolean`? | — | — | — | — |

**On create**: required — `serverId`

### `AppDrillRun`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `at` | `string`? | — | — | `format: "date-time"` | — |

**On create**: required — `appId`, `serverId`

### `AppPublish`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `files` | `json` | yes | — | — | — |
| `trigger` | `string`? | — | — | — | — |
| `commitSha` | `string`? | — | — | — | — |
| `branch` | `string`? | — | — | — | — |

**On create**: required — `files`

### `AppBackupTake`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |
| `serverId` | `string` | yes | — | — | — |
| `destinationId` | `string`? | — | — | — | — |

**On create**: required — `appId`, `serverId`

### `BackupRescan`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `destinationId` | `string` | yes | — | — | — |

**On create**: required — `destinationId`

### `AppBackupRescan`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |

**On create**: required — `appId`

### `AppBackupUpload`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 200` | — |

**On create**: required — `appId`, `name`

### `FlagOverrideSet`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `environmentId` | `string` | yes | — | — | — |
| `isEnabled` | `boolean`? | — | — | — | — |
| `rollout` | `integer`? | — | — | — | — |
| `variantKey` | `string`? | — | — | — | — |

**On create**: required — `environmentId`

### `FlagOverrideClear`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `environmentId` | `string` | yes | — | — | — |

**On create**: required — `environmentId`

### `ServerProvision`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 80` `x-transforms` | — |
| `role` | `ServerRole`? | — | — | — | — |
| `providerSecretId` | `string` | yes | — | — | — |
| `region` | `string` | yes | — | — | — |
| `size` | `string` | yes | — | — | — |
| `image` | `string` | yes | — | — | — |
| `backups` | `BackupPolicy`? | — | — | — | — |

**On create**: required — `name`, `providerSecretId`, `region`, `size`, `image`

### `ServerProvisionStep`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `step` | `ProvisionStepName` | yes | — | — | — |
| `enrollToken` | `string`? | — | — | — | — |

**On create**: required — `step`

### `ServerSetBackups`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `choice` | `MachineBackupChoice` | yes | — | — | — |
| `plan` | `MachineBackupPlan`? | — | — | — | — |
| `hour` | `integer`? | — | — | — | — |
| `weekday` | `string`? | — | — | — | — |
| `deletes` | `integer`? | — | — | — | — |
| `confirm` | `string`? | — | — | — | — |

**On create**: required — `choice`

### `ServerAdoptShown`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `name` | `string`? | — | — | — | — |
| `ipAddress` | `string`? | — | — | — | — |
| `region` | `string`? | — | — | — | — |

**On create**: required — nothing

### `ServerAdopt`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `providerSecretId` | `string` | yes | — | — | — |
| `providerServerId` | `string` | yes | — | — | — |
| `shown` | `ServerAdoptShown` | yes | — | — | — |

**On create**: required — `providerSecretId`, `providerServerId`, `shown`

### `ServerRetireApp`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |

**On create**: required — `appId`

### `ServerDiscardArchive`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `appId` | `string` | yes | — | — | — |
| `name` | `string` | yes | — | `minLength: 1` `maxLength: 300` | — |

**On create**: required — `appId`, `name`

### `BackupPolicy`

- closed (`additionalProperties: false`)

| Field | Type | Required | Label | Rules | Messages |
| --- | --- | --- | --- | --- | --- |
| `plan` | `MachineBackupPlan` | yes | — | — | — |
| `hour` | `integer`? | — | — | — | — |
| `weekday` | `string`? | — | — | — | — |

**On create**: required — `plan`
