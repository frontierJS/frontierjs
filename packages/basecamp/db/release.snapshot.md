# Release surface

<!-- genera  [32m✓[0m  release.snapshot.md  [2m(145.7kb)[0m

  [33m![0m  4 package fragments were read from the working tree rather than at that ref — a package specifier resolves through node_modules, which a ref does not have (@frontierjs/litestone/references/AuditTrail.lite, @frontierjs/auth/schema.lite, @frontierjs/junction/metrics.lite, @frontierjs/orion/orion.lite)
  [32m✓[0m  EXPAND — N-1 keeps serving, so this deploy can be taken back

  Against `HEAD` — 0 contract · 0 unknown · 9 expand

    expand   App.composeService
             added as optional `String` — N-1 writes without it
    expand   App.dependsOn
             added as defaulted `String[]` — N-1 writes without it
    expand   App.extraVolumes
             added as defaulted `Json` — N-1 writes without it
    expand   App.groupId
             added as optional `String` — N-1 writes without it
    expand   Blueprint.composeService
             added as optional `String` — N-1 writes without it
    expand   Blueprint.dependsOn
             added as defaulted `String[]` — N-1 writes without it
    expand   Blueprint.extraVolumes
             added as defaulted `Json` — N-1 writes without it
    expand   Blueprint.siblings
             added as defaulted `Json` — N-1 writes without it
    expand   model App
             @@index(groupId) added

delete` · `Server.destroy` · `Server.drain` · `Server.provision` · `Server.undrain` · `Server.update` · `Variable.create` · `Variable.delete` · `Variable.update` |
| `CertKind` | `acme` · `originCa` · `uploaded` |
| `ChannelKind` | `chat` · `email` · `pagerduty` · `slack` · `webhook` |
| `ComparisonOp` | `gt` · `gte` · `lt` · `lte` |
| `ComputeProvider` | `custom` · `digitalocean` · `hetzner` |
| `DependencyKind` | `dependency` · `dev` · `optional` · `peer` |
| `DeployPivot` | `contract` · `expand` · `unchanged` · `unknown` |
| `DeployStatus` | `building` · `cancelled` · `failed` · `pending` · `rolledBack` · `success` |
| `DeploySwap` | `startFirst` · `stopFirst` |
| `DeployTrigger` | `button` · `freeze` · `laptop` · `observed` · `publish` · `push` · `rebind` · `rollback` |
| `DrillKind` | `manual` · `scheduled` |
| `EditorRole` | `edit` · `publish` |
| `EnvironmentTier` | `development` · `preview` · `production` · `staging` · `test` |
| `FlagType` | `boolean` · `variant` |
| `FlowCredentialAuth` | `apiKey` · `bearer` · `hmac` · `none` |
| `FlowRunStatus` | `cancelled` · `completed` · `failed` · `pending` · `running` · `waiting` |
| `FlowStatus` | `active` · `archived` · `draft` · `paused` |
| `FlowStepStatus` | `completed` · `failed` · `pending` · `running` · `skipped` |
| `HttpMethod` | `DELETE` · `GET` · `HEAD` · `PATCH` · `POST` · `PUT` |
| `JobKind` | `oneShot` · `scheduled` |
| `JobStatus` | `cancelled` · `failed` · `pending` · `running` |
| `MachineBackupChoice` | `off` · `on` · `unmanaged` |
| `MachineBackupPlan` | `daily` · `weekly` |
| `MaintenanceKind` | `cleanup` · `patch` |
| `MetricType` | `counter` · `gauge` · `histogram` |
| `MonitorStatus` | `down` · `paused` · `pending` · `up` |
| `NetworkKind` | `mesh` · `vpc` |
| `NetworkProvider` | `netbird` · `tailscale` · `wireguard` |
| `NotificationContext` | `Alert` · `App` · `Deployment` · `JobRun` · `Monitor` · `Server` · `Workspace` |
| `NotificationKind` | `AlertFiring` · `AlertResolved` · `AppBackupFailed` · `AppCrashed` · `DependencyVulnerable` · `DeployFailed` · `DeploySuccess` · `HubPostureFailed` · `JobFailed` · `MemberJoined` · `MonitorCertExpiring` · `MonitorDown` · `MonitorUp` · `PostureFailed` · `Reminder` · `ReplicaFound` · `ServerUnreachable` · `WeeklyDigest` |
| `ParamGenerator` | `ntfyToken` · `randomAlphanumeric` · `randomBase64` · `randomHex` · `uuid` |
| `PlatformBuild` | `outpost` · `platform` |
| `PlatformProvider` | `cloudflare` |
| `ProjectStatus` | `active` · `archived` |
| `ProviderKind` | `anthropic` · `cloudflare` · `custom` · `digitalocean` · `github` · `hetzner` |
| `ProvisionStepName` | `create` · `poll` · `start` · `timeout` |
| `RegisterMethod` | `adopted` · `imported` · `provisioned` |
| `RunStatus` | `failed` · `pending` · `running` · `success` · `timeout` |
| `SecretKind` | `backup` · `generic` · `notification` · `providerKey` · `registryAuth` · `sshKey` · `tlsCert` |
| `ServerEventKind` | `adopted` · `appRetired` · `archiveDiscarded` · `backupsReadFailed` · `backupsRestoreFailed` · `backupsRestored` · `backupsSet` · `cameOnline` · `cleanupFailed` · `cleanupQueued` · `cleanupRan` · `containerCrashLooping` · `containerRecovered` · `created` · `destroyFinished` · `destroyRequested` · `drainCancelled` · `drainStarted` · `enrollmentIssued` · `patchFailed` · `patchFinished` · `patchQueued` · `patchRebooting` · `patchUpgraded` · `postureFailed` · `postureRestored` · `provisionCreated` · `provisionReady` · `provisionRequested` · `provisionTimeout` · `rebooted` · `recipeFailed` · `recipeRan` · `removed` · `statusSyncIgnored` · `statusSynced` · `syncFailed` · `syncNoAccount` · `syncRequested` · `syncUnrecognized` · `syncUnsupported` · `unitFailed` · `unitRestored` · `unreachable` · `volumeRemoved` · `volumesPruned` |
| `ServerRole` | `build` · `database` · `gateway` · `general` · `worker` |
| `ServerStatus` | `destroyed` · `destroying` · `draining` · `installing` · `online` · `pending` · `provisioning` · `stopped` · `unreachable` |
| `SslMode` | `flexible` · `full` · `fullStrict` · `off` |
| `StepStatus` | `failed` · `pending` · `running` · `skipped` · `success` |
| `TileKind` | `activityFeed` · `alertStatus` · `appStatus` · `deployFeed` · `jobHistory` · `serverFleet` · `serverHealth` · `serviceHealth` · `statCounter` |
| `UserKind` | `bot` · `peer` · `user` |
| `UserStatus` | `active` · `pendingVerification` · `suspended` |
| `VerificationPurpose` | `emailChange` · `emailVerify` · `invitation` · `magicLink` · `oauthLink` · `passwordReset` · `registration` |
| `VolumeKind` | `bind` · `volume` |
| `WorkspaceKind` | `demo` · `enterprise` · `personal` · `team` |
| `WorkspaceRole` | `admin` · `billing` · `developer` · `owner` · `viewer` |
| `WorkspaceStatus` | `active` · `suspended` |

## Value sets

The list a `@values` binding resolves against. Narrowing one narrows every
column bound to it, so it is a fact about the set rather than about a field.

| Set | Source | Value | Scope | Where |
| --- | --- | --- | --- | --- |
| `SshKeys` | `Secret` | `id` | — | `kind = 'sshKey'` |

## Models

### `Account`

table `account` · db `main` · gate `6.8` · @@softDelete(cascade)

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `avatarUrl` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `displayName` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `AccountKind` | no | `'organization'` | — |
| `slug` | `String` | no | — | unique · **required on write** |
| `status` | `AccountStatus` | no | `'active'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `users` | `User[]` | — | — | relation |
| `workspaces` | `Workspace[]` | — | — | relation |

### `Alert`

table `alert` · db `main` · gate `2.8.4.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `acknowledgedAt` | `DateTime` | yes | — | — |
| `acknowledgedBy` | `String` | yes | — | — |
| `firedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `message` | `String` | no | — | **required on write** |
| `resolvedAt` | `DateTime` | yes | — | — |
| `rule` | `AlertRule` | — | — | relation |
| `ruleId` | `String` | no | — | **required on write** |
| `severity` | `AlertSeverity` | no | — | **required on write** |
| `status` | `AlertStatus` | no | `'firing'` | — |
| `subjectId` | `String` | no | — | **required on write** |
| `subjectType` | `AlertSubject` | no | — | **required on write** |
| `valueAtTrigger` | `Float` | no | `0` | — |

```
@@index(ruleId)
@@index(status)
@@deny(create, !check(rule, tenancy))
@@deny(delete, !check(rule, tenancy))
@@deny(postUpdate, !check(rule, tenancy))
@@deny(read, !check(rule, tenancy))
@@deny(update, !check(rule, tenancy))
```

### `AlertRule`

table `alert_rule` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `alerts` | `Alert[]` | — | — | relation |
| `channels` | `AlertRuleChannel[]` | — | — | relation |
| `clearForMinutes` | `Int` | no | `0` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `description` | `String` | yes | — | — |
| `forMinutes` | `Int` | no | `0` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isActive` | `Boolean` | no | `1` | — |
| `metricName` | `String` | no | — | **required on write** |
| `name` | `String` | no | — | **required on write** |
| `operator` | `ComparisonOp` | no | `'gt'` | — |
| `refireAfterMinutes` | `Int` | no | `0` | — |
| `severity` | `AlertSeverity` | no | `'warning'` | — |
| `snoozedUntil` | `DateTime` | yes | — | @system |
| `threshold` | `Float` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `AlertRuleChannel`

table `alert_rule_channel` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `channel` | `NotificationChannel` | — | — | relation |
| `channelId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `rule` | `AlertRule` | — | — | relation |
| `ruleId` | `String` | no | — | **required on write** |

```
@@unique(channelId, ruleId)
@@index(channelId)
@@deny(create, !check(channel, tenancy))
@@deny(create, !check(rule, tenancy))
@@deny(delete, !check(channel, tenancy))
@@deny(delete, !check(rule, tenancy))
@@deny(postUpdate, !check(channel, tenancy))
@@deny(postUpdate, !check(rule, tenancy))
@@deny(read, !check(channel, tenancy))
@@deny(read, !check(rule, tenancy))
@@deny(update, !check(channel, tenancy))
@@deny(update, !check(rule, tenancy))
```

### `ApiKey`

table `api_key` · db `main` · gate `5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `credentialId` | `String` | yes | — | @system |
| `expiresAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `lastUsedAt` | `DateTime` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `publicKey` | `String` | yes | — | @system |
| `revokedAt` | `DateTime` | yes | — | @system |
| `scopes` | `String[]` | no | `'[]'` | — |
| `tokenHint` | `String` | no | — | @system · **required on write** |
| `totalUses` | `Int` | no | `0` | @system |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `usageDate` | `String` | yes | — | @system |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |
| `usesOnDate` | `Int` | no | `0` | @system |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@index(credentialId)
@@index(userId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `App`

table `app` · db `main` · gate `2.4.4.4` · @@softDelete(cascade)

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `appBackups` | `AppBackup[]` | — | — | relation |
| `appDrills` | `AppDrill[]` | — | — | relation |
| `appNetworks` | `AppNetwork[]` | — | — | relation |
| `appPlatforms` | `AppPlatform[]` | — | — | relation |
| `appServers` | `AppServer[]` | — | — | relation |
| `backupCron` | `String` | yes | — | — |
| `backupDestination` | `BackupDestination` | — | — | relation |
| `backupDestinationId` | `String` | yes | — | — |
| `blueprint` | `Blueprint` | — | — | relation |
| `blueprintId` | `String` | yes | — | @system |
| `command` | `String[]` | no | `'[]'` | — |
| `composeService` | `String` | yes | — | @system |
| `containerPort` | `Int` | yes | — | — |
| `cpuLimit` | `Float` | yes | — | — |
| `crashChannels` | `AppChannel[]` | — | — | relation |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `dependsOn` | `String[]` | no | `'[]'` | @system |
| `deployments` | `Deployment[]` | — | — | relation |
| `deployPublicKey` | `String` | yes | — | @system |
| `domainRoutes` | `DomainRoute[]` | — | — | relation |
| `domains` | `Domain[]` | — | — | relation |
| `drillCron` | `String` | yes | — | — |
| `editors` | `AppEditor[]` | — | — | relation |
| `environment` | `Environment` | — | — | relation |
| `environmentId` | `String` | no | — | **required on write** |
| `extraVolumes` | `Json` | no | `'[]'` | — |
| `groupId` | `String` | yes | — | @system |
| `hasExposedPort` | `Boolean` | no | `0` | — |
| `healthCheck` | `String` | yes | — | — |
| `healthTimeoutSeconds` | `Int` | yes | — | — |
| `hub` | `HubConfig` | — | — | relation |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isCrashAlerted` | `Boolean` | no | `1` | — |
| `isDeployedOnPush` | `Boolean` | no | `0` | @system |
| `isIngressNamePublished` | `Boolean` | no | `1` | — |
| `jobs` | `Job[]` | — | — | relation |
| `kind` | `AppKind` | no | `'container'` | — |
| `memLimitMb` | `Int` | yes | — | — |
| `name` | `String` | no | — | **required on write** |
| `port` | `Int` | yes | — | — |
| `project` | `Project` | — | — | relation |
| `projectId` | `String` | no | — | @system · **required on write** |
| `pushActorId` | `String` | yes | — | @system |
| `pushSecret` | `String` | yes | — | @encrypted |
| `pushTokenHash` | `String` | yes | — | @guarded @system |
| `replicaDestination` | `BackupDestination` | — | — | relation |
| `replicaDestinationId` | `String` | yes | — | unique |
| `replicaFoundAt` | `DateTime` | yes | — | @system |
| `replicaSyncedAt` | `DateTime` | yes | — | @system |
| `slug` | `String` | no | — | **required on write** |
| `source` | `Json` | no | `'{}'` | — |
| `status` | `AppStatus` | no | `'unknown'` | @system |
| `stopGraceSeconds` | `Int` | yes | — | — |
| `swap` | `DeploySwap` | no | `'stopFirst'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `variables` | `Variable[]` | — | — | relation |
| `volumePath` | `String` | yes | — | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(environmentId, slug)
@@index(backupDestinationId)
@@index(blueprintId)
@@index(environmentId)
@@index(groupId)
@@index(projectId)
@@index(status)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `AppBackup`

table `app_backup` · db `main` · gate `5.8.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deployment` | `Deployment` | — | — | relation |
| `deploymentId` | `String` | yes | — | — |
| `destination` | `BackupDestination` | — | — | relation |
| `destinationId` | `String` | yes | — | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `fileCount` | `Int` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `BackupKind` | no | `'manual'` | — |
| `location` | `String` | yes | — | — |
| `requestedBy` | `String` | yes | — | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | yes | — | — |
| `sha256` | `String` | yes | — | — |
| `sizeBytes` | `Int` | yes | — | — |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `RunStatus` | no | `'pending'` | — |

```
@@index(appId)
@@index(deploymentId)
@@index(destinationId)
@@index(serverId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(deployment, tenancy))
@@deny(create, !check(destination, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(deployment, tenancy))
@@deny(delete, !check(destination, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(deployment, tenancy))
@@deny(postUpdate, !check(destination, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(deployment, tenancy))
@@deny(read, !check(destination, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(deployment, tenancy))
@@deny(update, !check(destination, tenancy))
@@deny(update, !check(server, tenancy))
```

### `AppChannel`

table `app_channel` · db `main` · gate `2.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `channel` | `NotificationChannel` | — | — | relation |
| `channelId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |

```
@@unique(appId, channelId)
@@index(channelId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(channel, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(channel, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(channel, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(channel, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(channel, tenancy))
```

### `AppCopy`

table `app_copy` · db `main` · gate `5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | unique · **required on write** |
| `asOf` | `DateTime` | yes | — | @system |
| `certError` | `String` | yes | — | @system |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `cron` | `String` | no | — | **required on write** |
| `error` | `String` | yes | — | @system |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isServingMainAddress` | `Boolean` | no | `0` | — |
| `refreshedAt` | `DateTime` | yes | — | @system |
| `releaseId` | `String` | yes | — | @system |
| `requestedBy` | `String` | yes | — | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `status` | `RunStatus` | yes | — | @system |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |

```
@@index(serverId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(server, tenancy))
```

### `AppDrill`

table `app_drill` · db `main` · gate `2.8.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `at` | `DateTime` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `databases` | `Json` | yes | — | — |
| `deployment` | `Deployment` | — | — | relation |
| `deploymentId` | `String` | yes | — | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `DrillKind` | no | `'manual'` | — |
| `report` | `Json` | yes | — | — |
| `requestedBy` | `String` | yes | — | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `RunStatus` | no | `'pending'` | — |

```
@@index(appId)
@@index(deploymentId)
@@index(serverId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(deployment, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(deployment, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(deployment, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(deployment, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(deployment, tenancy))
@@deny(update, !check(server, tenancy))
```

### `AppEditor`

table `app_editor` · db `main` · gate `1.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `role` | `EditorRole` | no | `'edit'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |

```
@@unique(appId, userId)
@@index(userId)
@@allow(create, app.workspaceId == auth().workspaceId)
@@allow(delete, app.workspaceId == auth().workspaceId)
@@allow(read, userId == auth().id || app.workspaceId == auth().workspaceId)
@@allow(update, app.workspaceId == auth().workspaceId)
```

### `AppNetwork`

table `app_network` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `dnsName` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `ipAddress` | `String` | yes | — | — |
| `joinedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `network` | `Network` | — | — | relation |
| `networkId` | `String` | no | — | **required on write** |

```
@@unique(appId, networkId)
@@index(networkId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(network, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(network, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(network, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(network, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(network, tenancy))
```

### `AppPlatform`

table `app_platform` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `build` | `PlatformBuild` | no | `'outpost'` | — |
| `builderServerId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `hookUrl` | `String` | yes | — | @encrypted |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `liveVersion` | `String` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `observedAt` | `DateTime` | yes | — | @system |
| `providerAccountId` | `String` | no | — | **required on write** |
| `providerKind` | `PlatformProvider` | no | — | **required on write** |
| `providerSecretId` | `String` | no | — | **required on write** |
| `receiverSecret` | `String` | yes | — | @encrypted |
| `status` | `AppStatus` | no | `'unknown'` | @system |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, providerAccountId, providerKind)
@@index(appId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `AppServer`

table `app_server` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `assignedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `containerId` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `replicaIndex` | `Int` | no | `0` | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `AppStatus` | no | `'unknown'` | — |
| `stoppedAt` | `DateTime` | yes | — | — |

```
@@unique(appId, replicaIndex, serverId)
@@index(serverId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(server, tenancy))
```

### `AuditEvent`

table `audit_event` · db `main` · gate `5.8.9.9`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `action` | `String` | no | — | **required on write** |
| `actorId` | `String` | yes | — | — |
| `actorType` | `ActorKind` | no | `'user'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `diff` | `Json` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `onBehalfOfId` | `String` | yes | — | — |
| `subjectId` | `String` | no | — | **required on write** |
| `subjectType` | `String` | no | — | **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | yes | — | — |

```
@@index(subjectType, subjectId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `AuditTrail`

table `audit_trail` · db `audit` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `actorId` | `String` | yes | — | — |
| `actorType` | `String` | yes | — | — |
| `after` | `Json` | yes | — | — |
| `before` | `Json` | yes | — | — |
| `correlationId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `episodeId` | `String` | yes | — | — |
| `field` | `String` | yes | — | — |
| `id` | `Int` | no | — | id |
| `ip` | `String` | yes | — | — |
| `meta` | `Json` | yes | — | — |
| `model` | `String` | no | — | **required on write** |
| `operation` | `String` | no | — | **required on write** |
| `origin` | `String` | yes | — | — |
| `recordId` | `String` | yes | — | — |
| `source` | `String` | yes | — | — |
| `subjectId` | `String` | yes | — | — |
| `tenant` | `String` | yes | — | — |
| `transition` | `String` | yes | — | — |
| `userAgent` | `String` | yes | — | — |

```
@@index(actorId)
@@index(correlationId)
@@index(createdAt)
@@index(episodeId)
@@index(model, recordId)
```

### `BackupDestination`

table `backup_destination` · db `main` · gate `2.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `appBackups` | `AppBackup[]` | — | — | relation |
| `apps` | `App[]` | — | — | relation |
| `bucket` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `endpoint` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `lastTestAt` | `DateTime` | yes | — | @system |
| `lockAttestedAt` | `DateTime` | yes | — | @system |
| `lockDays` | `Int` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `prefix` | `String` | no | `''` | — |
| `region` | `String` | no | — | **required on write** |
| `replicaApp` | `App` | — | — | relation |
| `secret` | `String` | — | — | transient |
| `secretId` | `String` | yes | — | @system |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Blueprint`

table `blueprint` · db `main` · gate `1.7`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `appKind` | `AppKind` | no | `'container'` | — |
| `apps` | `App[]` | — | — | relation |
| `brandColor` | `String` | yes | — | — |
| `category` | `String` | no | — | **required on write** |
| `command` | `String[]` | no | `'[]'` | — |
| `composeService` | `String` | yes | — | — |
| `cpuLimit` | `Float` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `dependsOn` | `String[]` | no | `'[]'` | — |
| `deprecatedAt` | `DateTime` | yes | — | — |
| `description` | `String` | no | — | **required on write** |
| `environment` | `Json` | no | `'{}'` | — |
| `extraVolumes` | `Json` | no | `'[]'` | — |
| `healthCheck` | `String` | yes | — | — |
| `icon` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `image` | `String` | no | — | **required on write** |
| `links` | `Json` | no | `'[]'` | — |
| `memLimitMb` | `Int` | yes | — | — |
| `name` | `String` | no | — | **required on write** |
| `notes` | `String` | yes | — | — |
| `params` | `BlueprintParam[]` | — | — | relation |
| `port` | `Int` | yes | — | — |
| `revision` | `Int` | no | `1` | — |
| `siblings` | `Json` | no | `'[]'` | — |
| `slug` | `String` | no | — | unique · **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `String` | no | — | **required on write** |
| `volumePath` | `String` | yes | — | — |

```
@@index(category)
```

### `BlueprintParam`

table `blueprint_param` · db `main` · gate `1.7`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `blueprint` | `Blueprint` | — | — | relation |
| `blueprintId` | `String` | no | — | **required on write** |
| `defaultValue` | `String` | yes | — | — |
| `generate` | `ParamGenerator` | yes | — | — |
| `generateLength` | `Int` | yes | — | — |
| `hint` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isRequired` | `Boolean` | no | `0` | — |
| `isSecret` | `Boolean` | no | `0` | — |
| `key` | `String` | no | — | **required on write** |
| `label` | `String` | no | — | **required on write** |
| `position` | `Int` | no | `0` | — |
| `validRegex` | `String` | yes | — | — |

```
@@unique(blueprintId, key)
@@index(blueprintId)
@@check(generate IS NULL OR generate IN ('uuid', 'ntfyToken') OR generateLength IS NOT NULL)
@@check(generate IS NULL OR generate NOT IN ('uuid', 'ntfyToken') OR generateLength IS NULL)
```

### `conduit_receipts`

table `conduit_receipts` · db `main` · gate `9` · @@external

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `applied_at` | `Int` | yes | — | — |
| `event_type` | `String` | no | — | **required on write** |
| `key` | `String` | no | — | id |
| `owner` | `String` | yes | — | — |
| `provider` | `String` | no | — | id |
| `received_at` | `Int` | no | — | **required on write** |

### `conduit_targets`

table `conduit_targets` · db `main` · gate `9` · @@external

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `address` | `String` | no | — | **required on write** |
| `auth` | `String` | no | — | **required on write** |
| `extra` | `String` | yes | — | — |
| `id` | `String` | no | — | id |
| `kind` | `String` | no | — | **required on write** |
| `last_seen_at` | `Int` | yes | — | — |
| `protocol` | `String` | no | — | **required on write** |
| `registered_at` | `Int` | no | — | **required on write** |

### `Credential`

table `credential` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `accessToken` | `String` | yes | — | @secret |
| `clientId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isLinked` | `Boolean` | yes | — | — |
| `label` | `String` | yes | — | — |
| `redirectUri` | `String` | yes | — | — |
| `refreshToken` | `String` | yes | — | @secret |
| `scope` | `String` | yes | — | — |
| `tokenExpiresAt` | `DateTime` | yes | — | — |
| `totpLastStep` | `Int` | yes | — | — |
| `type` | `String` | no | — | **required on write** |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |
| `value` | `String` | no | — | @guarded · **required on write** |

```
@@unique(type, value), where: ((("type" != 'password' AND "type" != 'totp') AND "type" != 'totpPending') AND "type" != 'recoveryCode')
@@index(type, value)
@@index(userId, type)
```

### `Dashboard`

table `dashboard` · db `main` · gate `2.4.4.4` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `description` | `String` | yes | — | — |
| `icon` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isPinned` | `Boolean` | no | `0` | — |
| `name` | `String` | no | — | **required on write** |
| `slug` | `String` | no | — | **required on write** |
| `tiles` | `DashboardTile[]` | — | — | relation |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(slug, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `DashboardTile`

table `dashboard_tile` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | yes | — | — |
| `cols` | `Int` | no | `1` | — |
| `config` | `Json` | no | `'{}'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `dashboard` | `Dashboard` | — | — | relation |
| `dashboardId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `TileKind` | no | — | **required on write** |
| `position` | `Int` | no | `0` | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | yes | — | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |

```
@@index(appId)
@@index(dashboardId)
@@index(serverId)
@@deny(create, !check(app, tenancy))
@@deny(create, !check(dashboard, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(app, tenancy))
@@deny(delete, !check(dashboard, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(app, tenancy))
@@deny(postUpdate, !check(dashboard, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(app, tenancy))
@@deny(read, !check(dashboard, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(app, tenancy))
@@deny(update, !check(dashboard, tenancy))
@@deny(update, !check(server, tenancy))
```

### `Dependency`

table `dependency` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `advisories` | `Json` | no | `'{}'` | @system |
| `checkedAt` | `DateTime` | yes | — | @system |
| `checkError` | `String` | yes | — | @system |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deprecation` | `String` | yes | — | @system |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `latest` | `String` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `uses` | `DependencyUse[]` | — | — | relation |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `DependencyUse`

table `dependency_use` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `declared` | `String` | no | — | **required on write** |
| `dependency` | `Dependency` | — | — | relation |
| `dependencyId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `installed` | `String` | yes | — | — |
| `isPublished` | `Boolean` | no | `0` | — |
| `kind` | `DependencyKind` | no | — | **required on write** |
| `member` | `String` | no | — | **required on write** |
| `memberPath` | `String` | no | `''` | — |
| `observedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `project` | `Project` | — | — | relation |
| `projectId` | `String` | no | — | **required on write** |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(dependencyId, kind, member, projectId)
@@index(dependencyId)
@@index(projectId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Deployment`

table `deployment` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appBackups` | `AppBackup[]` | — | — | relation |
| `appDrills` | `AppDrill[]` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `branch` | `String` | yes | — | @system |
| `builtImage` | `String` | yes | — | @system |
| `commitAuthor` | `String` | yes | — | — |
| `commitMessage` | `String` | yes | — | — |
| `commitSha` | `String` | yes | — | @system |
| `configSnapshot` | `Json` | no | `'{}'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `durationMs` | `Int` | yes | — | @system |
| `finishedAt` | `DateTime` | yes | — | @system |
| `fromImage` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `imageSha256` | `String` | yes | — | @system |
| `pivot` | `DeployPivot` | yes | — | @system |
| `platformVersion` | `String` | yes | — | @system |
| `previousDeploymentId` | `String` | yes | — | @system |
| `queuedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `releaseId` | `String` | yes | — | @system |
| `schemaHash` | `String` | yes | — | @system |
| `startedAt` | `DateTime` | yes | — | @system |
| `status` | `DeployStatus` | no | `'pending'` | — |
| `steps` | `DeploymentStep[]` | — | — | relation |
| `swap` | `DeploySwap` | yes | — | @system |
| `swapReason` | `String` | yes | — | @system |
| `toImage` | `String` | yes | — | — |
| `trigger` | `DeployTrigger` | no | `'button'` | — |
| `triggeredBy` | `String` | yes | — | — |
| `triggeredByUser` | `User` | — | — | relation |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(appId)
@@index(status)
@@index(triggeredBy)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
transition status.build: pending → building @system
transition status.cancel: building, pending → cancelled
transition status.fail: building, pending → failed @system
transition status.rollback: success → rolledBack @gate(5)
transition status.succeed: building → success @system
```

### `DeploymentStep`

table `deployment_step` · db `main` · gate `2.4.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `deployment` | `Deployment` | — | — | relation |
| `deploymentId` | `String` | no | — | **required on write** |
| `durationMs` | `Int` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `name` | `String` | no | — | **required on write** |
| `output` | `String` | yes | — | — |
| `position` | `Int` | no | `0` | — |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `StepStatus` | no | `'pending'` | — |

```
@@index(deploymentId)
@@deny(create, !check(deployment, tenancy))
@@deny(delete, !check(deployment, tenancy))
@@deny(postUpdate, !check(deployment, tenancy))
@@deny(read, !check(deployment, tenancy))
@@deny(update, !check(deployment, tenancy))
```

### `DiskUsage`

table `disk_usage` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `buildCacheBytes` | `Int` | no | `0` | — |
| `buildCacheReclaimableBytes` | `Int` | no | `0` | — |
| `containersReclaimableBytes` | `Int` | no | `0` | — |
| `containersRunning` | `Int` | no | `0` | — |
| `containersStopped` | `Int` | no | `0` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `imageBytes` | `Int` | no | `0` | — |
| `imagesDangling` | `Int` | no | `0` | — |
| `imagesReclaimableBytes` | `Int` | no | `0` | — |
| `imagesTotal` | `Int` | no | `0` | — |
| `imagesUnused` | `Int` | no | `0` | — |
| `reportedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |

```
@@unique(serverId)
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(server, tenancy))
```

### `Domain`

table `domain` · db `main` · gate `2.4.4.4` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `certExpiresAt` | `DateTime` | yes | — | @system |
| `certIssuedAt` | `DateTime` | yes | — | @system |
| `certKind` | `CertKind` | yes | — | @system |
| `certSecretId` | `String` | yes | — | @system |
| `copyCertExpiresAt` | `DateTime` | yes | — | @system |
| `copyCertSecretId` | `String` | yes | — | @system |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `hostname` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isPrimary` | `Boolean` | no | `0` | — |
| `isProxied` | `Boolean` | no | `0` | — |
| `port` | `Int` | no | `443` | — |
| `redirectTo` | `String` | yes | — | — |
| `routes` | `DomainRoute[]` | — | — | relation |
| `sslMode` | `SslMode` | no | `'fullStrict'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(hostname, workspaceId)
@@index(appId)
@@check((copyCertSecretId IS NULL) = (copyCertExpiresAt IS NULL))
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `DomainRoute`

table `domain_route` · db `main` · gate `2.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `domain` | `Domain` | — | — | relation |
| `domainId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `pathPrefix` | `String` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(domainId, pathPrefix), where: "deletedAt" IS NULL
@@index(appId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Environment`

table `environment` · db `main` · gate `2.4.4.5` · @@softDelete(cascade)

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `apps` | `App[]` | — | — | relation |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `flagOverrides` | `FlagOverride[]` | — | — | relation |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isProtected` | `Boolean` | no | `0` | — |
| `name` | `String` | no | — | **required on write** |
| `project` | `Project` | — | — | relation |
| `projectId` | `String` | no | — | **required on write** |
| `slug` | `String` | no | — | **required on write** |
| `tier` | `EnvironmentTier` | no | `'development'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `variables` | `Variable[]` | — | — | relation |
| `version` | `Int` | no | `1` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(projectId, slug)
@@index(projectId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(update, isProtected == false || auth().level >= 5)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Flag`

table `flag` · db `main` · gate `2.4.4.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `description` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isEnabled` | `Boolean` | no | `0` | — |
| `key` | `String` | no | — | **required on write** |
| `overrides` | `FlagOverride[]` | — | — | relation |
| `rollout` | `Int` | no | `100` | — |
| `tags` | `String[]` | no | `'[]'` | — |
| `type` | `FlagType` | no | `'boolean'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `variants` | `Json` | no | `'[]'` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(key, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `FlagOverride`

table `flag_override` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `environment` | `Environment` | — | — | relation |
| `environmentId` | `String` | no | — | **required on write** |
| `flag` | `Flag` | — | — | relation |
| `flagId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isEnabled` | `Boolean` | no | `0` | — |
| `rollout` | `Int` | no | `100` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `variantKey` | `String` | yes | — | — |

```
@@unique(environmentId, flagId)
@@index(environmentId)
@@deny(create, !check(environment, tenancy))
@@deny(create, !check(flag, tenancy))
@@deny(delete, !check(environment, tenancy))
@@deny(delete, !check(flag, tenancy))
@@deny(postUpdate, !check(environment, tenancy))
@@deny(postUpdate, !check(flag, tenancy))
@@deny(read, !check(environment, tenancy))
@@deny(read, !check(flag, tenancy))
@@deny(update, !check(environment, tenancy))
@@deny(update, !check(flag, tenancy))
```

### `Flow`

table `flow` · db `main` · gate `4.4.4.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `currentVersion` | `Int` | yes | — | `@allow(write: status == null \|\| status != 'active')` |
| `deletedAt` | `DateTime` | yes | — | — |
| `description` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `layout` | `FlowLayout` | — | — | relation |
| `maxWrites` | `Int` | no | `1000` | — |
| `name` | `String` | no | — | **required on write** |
| `owner` | `User` | — | — | relation |
| `ownerId` | `String` | no | — | **required on write** |
| `runsPerMinute` | `Int` | yes | — | — |
| `status` | `FlowStatus` | no | `'draft'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` | — |
| `versions` | `FlowVersion[]` | — | — | relation |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(ownerId)
@@index(status)
@@index(workspaceId)
@@allow(create, true)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(create, ownerId != null && ownerId != auth().id)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(read, ownerId == auth().id || auth().level >= 5)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(update, ownerId == auth().id)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
transition status.activate: draft, paused → active @gate(5)
transition status.archive: active, draft, paused → archived
transition status.pause: active → paused
transition status.unarchive: archived → draft
```

### `FlowCredential`

table `flow_credential` · db `main` · gate `5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `address` | `String` | no | — | **required on write** |
| `auth` | `FlowCredentialAuth` | no | `'none'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `encoding` | `String` | yes | `'json'` | — |
| `header` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `name` | `String` | no | — | **required on write** |
| `provider` | `String` | no | — | **required on write** |
| `secret` | `String` | yes | — | @encrypted |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `FlowLayout`

table `flow_layout` · db `main` · gate `4.4.4.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `flow` | `Flow` | — | — | relation |
| `flowId` | `String` | no | — | unique · **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `layout` | `Json` | no | `'{}'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` | — |

```
@@allow(create, flow.ownerId == auth().id)
@@deny(create, !check(flow, tenancy))
@@allow(delete, flow.ownerId == auth().id)
@@deny(delete, !check(flow, tenancy))
@@deny(postUpdate, !check(flow, tenancy))
@@allow(read, flow.ownerId == auth().id || auth().level >= 5)
@@deny(read, !check(flow, tenancy))
@@allow(update, flow.ownerId == auth().id)
@@deny(update, !check(flow, tenancy))
```

### `FlowVersion`

table `flow_version` · db `main` · gate `4.4.9.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `authorId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `definition` | `Json` | no | — | **required on write** |
| `flow` | `Flow` | — | — | relation |
| `flowId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `runs` | `Run[]` | — | — | relation |
| `version` | `Int` | no | — | **required on write** |

```
@@unique(flowId, version)
@@allow(create, flow.ownerId == auth().id)
@@deny(create, !check(flow, tenancy))
@@deny(create, authorId != null && authorId != auth().id)
@@deny(delete, !check(flow, tenancy))
@@deny(postUpdate, !check(flow, tenancy))
@@allow(read, flow.ownerId == auth().id || auth().level >= 5)
@@deny(read, !check(flow, tenancy))
@@deny(update, !check(flow, tenancy))
```

### `HubConfig`

table `hub_config` · db `main` · gate `7`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | yes | — | unique · @system |
| `backupKeepLocalCount` | `Int` | no | `7` | — |
| `backupKeepLocalDays` | `Int` | yes | — | — |
| `backupKeepRemoteCount` | `Int` | no | `7` | — |
| `backupKeepRemoteDays` | `Int` | yes | — | — |
| `encryptionKeyEscrowedAt` | `DateTime` | yes | — | @system |
| `encryptionKeyFingerprint` | `String` | yes | — | @system |
| `heartbeatTimeoutSeconds` | `Int` | no | `120` | — |
| `id` | `String` | no | `'hub'` | id |
| `installId` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | unique · @system |
| `isApiKeyAuthAllowed` | `Boolean` | no | `1` | — |
| `isBotUserAllowed` | `Boolean` | no | `1` | — |
| `isTwoFactorRequiredForOwners` | `Boolean` | no | `0` | — |
| `logoUrl` | `String` | yes | — | — |
| `retentionAlertDays` | `Int` | no | `90` | — |
| `retentionCheckDays` | `Int` | no | `30` | — |
| `retentionEventDays` | `Int` | no | `90` | — |
| `retentionNotificationDays` | `Int` | no | `90` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |

### `Invitation`

table `invitation` · db `main` · gate `5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `email` | `String` | no | — | **required on write** |
| `expiresAt` | `DateTime` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `invitedBy` | `String` | yes | — | — |
| `role` | `WorkspaceRole` | no | `'developer'` | — |
| `token` | `String` | no | — | unique · @secret · **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(email, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Job`

table `job` · db `main` · gate `2.4.4.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | yes | — | — |
| `command` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `cronExpression` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `JobKind` | no | `'oneShot'` | — |
| `lastRunAt` | `DateTime` | yes | — | @system |
| `lastRunStatus` | `RunStatus` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `retryCount` | `Int` | no | `0` | @system |
| `retryLimit` | `Int` | no | `3` | — |
| `runs` | `JobRun[]` | — | — | relation |
| `status` | `JobStatus` | no | `'pending'` | — |
| `timeoutSeconds` | `Int` | no | `300` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(appId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
transition status.cancel: failed, pending, running → cancelled
transition status.fail: running → failed @system
transition status.idle: running → pending @system
transition status.start: failed, pending → running @system
```

### `JobRun`

table `job_run` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `exitCode` | `Int` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `job` | `Job` | — | — | relation |
| `jobId` | `String` | no | — | **required on write** |
| `output` | `Json` | no | `'{}'` | — |
| `startedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `status` | `RunStatus` | no | `'pending'` | — |
| `trigger` | `String` | no | `'manual'` | — |

```
@@index(jobId)
@@deny(create, !check(job, tenancy))
@@deny(delete, !check(job, tenancy))
@@deny(postUpdate, !check(job, tenancy))
@@deny(read, !check(job, tenancy))
@@deny(update, !check(job, tenancy))
```

### `KvEntry`

table `kv_entry` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `expiresAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `key` | `String` | no | — | **required on write** |
| `scope` | `String` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` | — |
| `value` | `Json` | no | — | **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(key, scope, workspaceId)
@@index(expiresAt)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `LoginChallenge`

table `login_challenge` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `attempts` | `Int` | no | `0` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `expiresAt` | `DateTime` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `userId` | `String` | no | — | **required on write** |
| `value` | `String` | no | — | unique · @guarded · **required on write** |

```
@@index(expiresAt)
@@index(userId)
```

### `MaintenanceRun`

table `maintenance_run` · db `main` · gate `2.4.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `detail` | `Json` | no | `'{}'` | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `freedBytes` | `Int` | no | `0` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `keepImages` | `Int` | no | `3` | — |
| `kind` | `MaintenanceKind` | no | — | **required on write** |
| `requestedBy` | `String` | yes | — | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `RunStatus` | no | `'pending'` | — |
| `targets` | `String[]` | no | `'[]'` | — |
| `upgrades` | `Json` | no | `'[]'` | — |

```
@@index(serverId)
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(server, tenancy))
```

### `MetricHour`

table `metric_hour` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `count` | `Int` | no | — | **required on write** |
| `hour` | `Int` | no | — | id |
| `increase` | `Float` | yes | — | — |
| `max` | `Float` | no | — | **required on write** |
| `min` | `Float` | no | — | **required on write** |
| `series` | `MetricSeries` | — | — | relation |
| `seriesId` | `String` | no | — | id |
| `sum` | `Float` | no | — | **required on write** |

### `MetricPoint`

table `metric_point` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `at` | `Int` | no | — | id |
| `series` | `MetricSeries` | — | — | relation |
| `seriesId` | `String` | no | — | id |
| `value` | `Float` | no | — | **required on write** |

### `MetricSeries`

table `metric_series` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `hours` | `MetricHour[]` | — | — | relation |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `labels` | `Json` | no | `'{}'` | — |
| `labelsKey` | `String` | no | — | unique · **required on write** |
| `lastSeenAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `name` | `String` | no | — | **required on write** |
| `points` | `MetricPoint[]` | — | — | relation |
| `type` | `MetricType` | no | `'gauge'` | — |
| `unit` | `String` | yes | — | — |

```
@@index(lastSeenAt)
@@index(name)
```

### `Monitor`

table `monitor` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `acceptedStatus` | `String` | no | `'200-299'` | — |
| `appId` | `String` | yes | — | — |
| `body` | `String` | yes | — | — |
| `certExpiresAt` | `DateTime` | yes | — | @system |
| `certWarnedDays` | `Int` | yes | — | @system |
| `channels` | `MonitorChannel[]` | — | — | relation |
| `checks` | `MonitorCheck[]` | — | — | relation |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `events` | `MonitorEvent[]` | — | — | relation |
| `failStreak` | `Int` | no | `0` | @system |
| `headers` | `Json` | no | `'{}'` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `intervalSeconds` | `Int` | no | `120` | — |
| `isInverted` | `Boolean` | no | `0` | — |
| `isManaged` | `Boolean` | no | `0` | @system |
| `isTlsIgnored` | `Boolean` | no | `0` | — |
| `lastCheckedAt` | `DateTime` | yes | — | @system |
| `lastLatencyMs` | `Int` | yes | — | @system |
| `maxRedirects` | `Int` | no | `10` | — |
| `method` | `HttpMethod` | no | `'GET'` | — |
| `name` | `String` | no | — | **required on write** |
| `nextCheckAt` | `DateTime` | yes | — | @system |
| `resendEvery` | `Int` | no | `0` | — |
| `retries` | `Int` | no | `2` | — |
| `retryIntervalSeconds` | `Int` | no | `120` | — |
| `status` | `MonitorStatus` | no | `'pending'` | — |
| `tags` | `String[]` | no | `'[]'` | — |
| `timeoutMs` | `Int` | no | `10000` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `uptimeDays` | `MonitorUptimeDay[]` | — | — | relation |
| `url` | `String` | no | — | **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(appId, isManaged)
@@index(status, nextCheckAt)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
transition status.markDown: pending, up → down @system
transition status.markUp: down, pending → up @system
transition status.pause: down, pending, up → paused @gate(5)
transition status.resume: paused → pending @gate(5)
transition status.retarget: down, up → pending @system
```

### `MonitorChannel`

table `monitor_channel` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `channel` | `NotificationChannel` | — | — | relation |
| `channelId` | `String` | no | — | **required on write** |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `monitor` | `Monitor` | — | — | relation |
| `monitorId` | `String` | no | — | **required on write** |

```
@@unique(channelId, monitorId)
@@index(channelId)
@@deny(create, !check(channel, tenancy))
@@deny(create, !check(monitor, tenancy))
@@deny(delete, !check(channel, tenancy))
@@deny(delete, !check(monitor, tenancy))
@@deny(postUpdate, !check(channel, tenancy))
@@deny(postUpdate, !check(monitor, tenancy))
@@deny(read, !check(channel, tenancy))
@@deny(read, !check(monitor, tenancy))
@@deny(update, !check(channel, tenancy))
@@deny(update, !check(monitor, tenancy))
```

### `MonitorCheck`

table `monitor_check` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `at` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isOk` | `Boolean` | no | — | **required on write** |
| `latencyMs` | `Int` | yes | — | — |
| `message` | `String` | no | — | **required on write** |
| `monitor` | `Monitor` | — | — | relation |
| `monitorId` | `String` | no | — | **required on write** |
| `statusCode` | `Int` | yes | — | — |

```
@@index(monitorId, at)
@@deny(create, !check(monitor, tenancy))
@@deny(delete, !check(monitor, tenancy))
@@deny(postUpdate, !check(monitor, tenancy))
@@deny(read, !check(monitor, tenancy))
@@deny(update, !check(monitor, tenancy))
```

### `MonitorEvent`

table `monitor_event` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `at` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `fromStatus` | `MonitorStatus` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `message` | `String` | no | — | **required on write** |
| `monitor` | `Monitor` | — | — | relation |
| `monitorId` | `String` | no | — | **required on write** |
| `noticeOwedAt` | `DateTime` | yes | — | @system |
| `toStatus` | `MonitorStatus` | no | — | **required on write** |

```
@@index(monitorId, at)
@@index(noticeOwedAt)
@@deny(create, !check(monitor, tenancy))
@@deny(delete, !check(monitor, tenancy))
@@deny(postUpdate, !check(monitor, tenancy))
@@deny(read, !check(monitor, tenancy))
@@deny(update, !check(monitor, tenancy))
```

### `MonitorUptimeDay`

table `monitor_uptime_day` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `avgLatencyMs` | `Int` | yes | — | — |
| `checks` | `Int` | no | — | **required on write** |
| `day` | `DateTime` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `maxLatencyMs` | `Int` | yes | — | — |
| `monitor` | `Monitor` | — | — | relation |
| `monitorId` | `String` | no | — | **required on write** |
| `okChecks` | `Int` | no | — | **required on write** |

```
@@unique(day, monitorId)
@@deny(create, !check(monitor, tenancy))
@@deny(delete, !check(monitor, tenancy))
@@deny(postUpdate, !check(monitor, tenancy))
@@deny(read, !check(monitor, tenancy))
@@deny(update, !check(monitor, tenancy))
```

### `Network`

table `network` · db `main` · gate `2.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `appNetworks` | `AppNetwork[]` | — | — | relation |
| `cidr` | `String` | no | `'10.0.0.0/16'` | — |
| `config` | `Json` | no | `'{}'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `NetworkKind` | no | `'mesh'` | — |
| `name` | `String` | no | — | **required on write** |
| `providerKind` | `NetworkProvider` | no | `'netbird'` | — |
| `serverNetworks` | `ServerNetwork[]` | — | — | relation |
| `slug` | `String` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(slug, workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Notification`

table `notification` · db `main` · gate `0.8.1.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `data` | `Json` | no | — | **required on write** |
| `deliveryKey` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `readAt` | `DateTime` | yes | — | — |
| `subjectId` | `String` | yes | — | — |
| `subjectType` | `NotificationContext` | yes | — | — |
| `type` | `String` | no | — | **required on write** |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |

```
@@unique(deliveryKey, type, userId)
@@index(createdAt)
@@index(userId, readAt)
@@allow(read, userId == auth().id)
@@allow(update, userId == auth().id)
```

### `NotificationChannel`

table `notification_channel` · db `main` · gate `2.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `apps` | `AppChannel[]` | — | — | relation |
| `config` | `Json` | no | `'{}'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isActive` | `Boolean` | no | `1` | — |
| `isPagedForFleet` | `Boolean` | no | `1` | — |
| `kind` | `ChannelKind` | no | — | **required on write** |
| `lastDeliveryAt` | `DateTime` | yes | — | @system |
| `lastError` | `String` | yes | — | @system |
| `lastErrorAt` | `DateTime` | yes | — | @system |
| `lastTestAt` | `DateTime` | yes | — | @system |
| `monitors` | `MonitorChannel[]` | — | — | relation |
| `name` | `String` | no | — | **required on write** |
| `rules` | `AlertRuleChannel[]` | — | — | relation |
| `secret` | `String` | — | — | transient |
| `secretId` | `String` | yes | — | @system |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `NotificationPreference`

table `notification_preference` · db `main` · gate `1`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `email` | `Boolean` | no | `0` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `inApp` | `Boolean` | no | `1` | — |
| `kind` | `NotificationKind` | no | — | **required on write** |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |

```
@@unique(kind, userId)
@@index(userId)
@@allow(create, userId == auth().id)
@@allow(delete, userId == auth().id)
@@allow(postUpdate, userId == auth().id)
@@allow(read, userId == auth().id)
@@allow(update, userId == auth().id)
```

### `OauthFlow`

table `oauth_flow` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `expiresAt` | `DateTime` | no | — | **required on write** |
| `grant` | `Json` | yes | — | @guarded |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `initiator` | `String` | yes | — | — |
| `invitation` | `String` | yes | — | @guarded |
| `provider` | `String` | no | — | **required on write** |
| `returnTo` | `String` | yes | — | — |
| `state` | `String` | no | — | unique · @guarded · **required on write** |
| `verifier` | `String` | no | — | @guarded · **required on write** |

```
@@index(expiresAt)
```

### `OutpostNonce`

table `outpost_nonce` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `nonce` | `String` | no | — | id |
| `seenAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |

```
@@index(seenAt)
```

### `Project`

table `project` · db `main` · gate `2.4.4.5` · @@softDelete(cascade)

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `apps` | `App[]` | — | — | relation |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `dependencyUses` | `DependencyUse[]` | — | — | relation |
| `description` | `String` | yes | — | — |
| `environments` | `Environment[]` | — | — | relation |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `metadata` | `Json` | no | `'{}'` | — |
| `name` | `String` | no | — | **required on write** |
| `slug` | `String` | no | — | **required on write** |
| `status` | `ProjectStatus` | no | `'active'` | — |
| `tags` | `String[]` | no | `'[]'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(slug, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Recipe`

table `recipe` · db `main` · gate `4.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `description` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `lastRunAt` | `DateTime` | yes | — | @system |
| `name` | `String` | no | — | **required on write** |
| `runCount` | `Int` | no | `0` | @system |
| `runs` | `RecipeRun[]` | — | — | relation |
| `script` | `String` | no | — | **required on write** |
| `slug` | `String` | no | — | **required on write** |
| `timeoutSeconds` | `Int` | no | `300` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(slug, workspaceId)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `RecipeRun`

table `recipe_run` · db `main` · gate `2.4.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `exitCode` | `Int` | yes | — | — |
| `finishedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `recipe` | `Recipe` | — | — | relation |
| `recipeId` | `String` | no | — | **required on write** |
| `requestedBy` | `String` | yes | — | — |
| `script` | `String` | no | — | **required on write** |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `RunStatus` | no | `'pending'` | — |
| `stderr` | `String` | yes | — | — |
| `stdout` | `String` | yes | — | — |

```
@@index(recipeId)
@@index(serverId)
@@deny(create, !check(recipe, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(recipe, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(recipe, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(recipe, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(recipe, tenancy))
@@deny(update, !check(server, tenancy))
```

### `RegistryImage`

table `registry_image` · db `main` · gate `2.8.8.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `digest` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isInUse` | `Boolean` | no | `0` | — |
| `observedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `pushedAt` | `DateTime` | yes | — | — |
| `pushedBy` | `String` | yes | — | — |
| `repository` | `String` | no | — | **required on write** |
| `sizeBytes` | `Int` | no | `0` | — |
| `tag` | `String` | no | — | **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(repository, tag, workspaceId)
@@index(workspaceId)
@@index(workspaceId, repository)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Reminder`

table `reminder` · db `main` · gate `2.2.2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `at` | `DateTime` | no | — | **required on write** |
| `cancelledAt` | `DateTime` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `firedAt` | `DateTime` | yes | — | @system |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `note` | `String` | no | — | **required on write** |
| `subjectId` | `String` | yes | — | — |
| `subjectType` | `NotificationContext` | yes | — | — |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@index(firedAt, cancelledAt, at)
@@index(userId, at)
@@index(workspaceId)
@@allow(create, userId == auth().id)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(delete, userId == auth().id)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(postUpdate, userId == auth().id)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(read, userId == auth().id)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(update, userId == auth().id)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Run`

table `run` · db `main` · gate `4.8.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `actorId` | `String` | yes | — | — |
| `context` | `Json` | yes | — | @encrypted |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `currentStage` | `Int` | no | `0` | — |
| `endedAt` | `DateTime` | yes | — | — |
| `error` | `String` | yes | — | — |
| `flowVersion` | `FlowVersion` | — | — | relation |
| `flowVersionId` | `String` | no | — | **required on write** |
| `heartbeatAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `FlowRunStatus` | no | `'pending'` | — |
| `steps` | `RunStep[]` | — | — | relation |
| `trigger` | `Json` | yes | — | — |
| `waits` | `Wait[]` | — | — | relation |

```
@@index(flowVersionId, startedAt)
@@index(status, createdAt)
@@index(status, heartbeatAt)
@@deny(create, !check(flowVersion, tenancy))
@@deny(delete, !check(flowVersion, tenancy))
@@deny(postUpdate, !check(flowVersion, tenancy))
@@allow(read, actorId == auth().id || auth().level >= 5)
@@deny(read, !check(flowVersion, tenancy))
@@deny(update, !check(flowVersion, tenancy))
transition status.cancel: pending, running, waiting → cancelled
transition status.complete: running → completed
transition status.fail: pending, running, waiting → failed
transition status.resume: waiting → running
transition status.start: pending → running
transition status.suspend: pending, running → waiting
```

### `RunStep`

table `run_step` · db `main` · gate `4.8.9.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `attempts` | `Int` | no | `0` | — |
| `durationMs` | `Int` | yes | — | — |
| `error` | `String` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isFromCache` | `Boolean` | no | `0` | — |
| `logs` | `Json` | yes | — | — |
| `nodeId` | `String` | no | — | **required on write** |
| `output` | `Json` | yes | — | — |
| `run` | `Run` | — | — | relation |
| `runId` | `String` | no | — | **required on write** |
| `startedAt` | `DateTime` | yes | — | — |
| `status` | `FlowStepStatus` | no | — | **required on write** |

```
@@unique(nodeId, runId)
@@deny(create, !check(run, tenancy))
@@deny(delete, !check(run, tenancy))
@@deny(postUpdate, !check(run, tenancy))
@@allow(read, run.actorId == auth().id || auth().level >= 5)
@@deny(read, !check(run, tenancy))
@@deny(update, !check(run, tenancy))
```

### `Secret`

table `secret` · db `main` · gate `5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `createdBy` | `String` | yes | — | — |
| `data` | `String` | no | `'{}'` | @encrypted |
| `deletedAt` | `DateTime` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `SecretKind` | no | `'generic'` | — |
| `name` | `String` | no | — | **required on write** |
| `providerKind` | `ProviderKind` | yes | — | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `verifiedAt` | `DateTime` | yes | — | @system |
| `verifyError` | `String` | yes | — | @system |
| `version` | `Int` | no | `1` | — |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(name, workspaceId)
@@index(workspaceId, providerKind)
@@check(kind != 'providerKey' OR providerKind IS NOT NULL)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Server`

table `server` · db `main` · gate `2.4.4.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `actualSpecs` | `Json` | yes | — | — |
| `appServers` | `AppServer[]` | — | — | relation |
| `backupPolicy` | `Json` | yes | — | @system |
| `backupReading` | `Json` | yes | — | @system |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `dockerState` | `Json` | yes | — | — |
| `enrollExpiresAt` | `DateTime` | yes | — | — |
| `enrollTokenHash` | `String` | yes | — | @guarded |
| `events` | `ServerEvent[]` | — | — | relation |
| `health` | `Json` | yes | — | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `ipAddress` | `String` | yes | — | — |
| `ipv6Address` | `String` | yes | — | — |
| `labels` | `Json` | no | `'{}'` | — |
| `lastHeartbeatAt` | `DateTime` | yes | — | — |
| `name` | `String` | no | — | **required on write** |
| `outpostCert` | `String` | yes | — | @system |
| `outpostPublicKey` | `String` | yes | — | @system |
| `outpostVersion` | `String` | yes | — | — |
| `plan` | `Json` | no | `'{}'` | — |
| `providerKind` | `ComputeProvider` | no | `'custom'` | @system |
| `providerSecretId` | `String` | yes | — | @system |
| `providerServerId` | `String` | yes | — | @system |
| `region` | `String` | no | `'custom'` | — |
| `registerMethod` | `RegisterMethod` | no | `'imported'` | @system |
| `replication` | `Json` | yes | — | — |
| `role` | `ServerRole` | no | `'general'` | — |
| `runtime` | `Json` | yes | — | — |
| `serverNetworks` | `ServerNetwork[]` | — | — | relation |
| `slug` | `String` | no | — | **required on write** |
| `sshKeyId` | `String` | yes | — | `@values(SshKeys, strength: required)` |
| `sshPort` | `Int` | no | `22` | — |
| `sshUser` | `String` | no | `'root'` | — |
| `status` | `ServerStatus` | no | `'pending'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `volumes` | `Volume[]` | — | — | relation |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(slug, workspaceId)
@@index(lastHeartbeatAt)
@@index(status)
@@index(workspaceId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
transition status.checkIn: installing, pending, unreachable → online @system
transition status.destroy: draining, installing, online, pending, provisioning, stopped, unreachable → destroying @gate(5)
transition status.drain: online → draining @gate(5)
transition status.loseContact: online → unreachable @system
transition status.provision: pending → provisioning @gate(5)
transition status.reportDestroyed: destroying → destroyed @system @gate(5)
transition status.reportProvisioned: provisioning → installing @system @gate(5)
transition status.reportRebuilding: draining, installing, online, pending, stopped, unreachable → provisioning @system @gate(5)
transition status.reportRunning: installing, pending, provisioning, stopped, unreachable → online @system @gate(5)
transition status.reportStopped: draining, installing, online, pending, provisioning, unreachable → stopped @system @gate(5)
transition status.undrain: draining → online @gate(5)
```

### `ServerEvent`

table `server_event` · db `main` · gate `2.4.8.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `kind` | `ServerEventKind` | no | — | **required on write** |
| `message` | `String` | no | — | **required on write** |
| `metadata` | `Json` | no | `'{}'` | — |
| `noticeOwedAt` | `DateTime` | yes | — | @system |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |

```
@@index(noticeOwedAt)
@@index(serverId)
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(server, tenancy))
```

### `ServerNetwork`

table `server_network` · db `main` · gate `2.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `ipAddress` | `String` | yes | — | — |
| `joinedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `network` | `Network` | — | — | relation |
| `networkId` | `String` | no | — | **required on write** |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |

```
@@unique(networkId, serverId)
@@index(networkId)
@@deny(create, !check(network, tenancy))
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(network, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(network, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(network, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(network, tenancy))
@@deny(update, !check(server, tenancy))
```

### `ServerPosture`

table `server_posture` · db `main` · gate `2.8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `at` | `DateTime` | no | — | **required on write** |
| `controls` | `Json` | no | `'[]'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `failing` | `Int` | no | `0` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `readings` | `Json` | no | `'{}'` | — |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `unknown` | `Int` | no | `0` | — |

```
@@index(serverId, at)
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(server, tenancy))
```

### `Session`

table `session` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `clientId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `expiresAt` | `DateTime` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `impersonatingUserId` | `String` | yes | — | — |
| `impersonationEndsAt` | `DateTime` | yes | — | — |
| `impersonationReason` | `String` | yes | — | — |
| `ipAddress` | `String` | yes | — | — |
| `isEnrollmentOnly` | `Boolean` | no | `0` | — |
| `previousRefreshToken` | `String` | yes | — | @guarded |
| `reauthenticatedAt` | `DateTime` | yes | — | — |
| `refreshToken` | `String` | yes | — | unique · @guarded |
| `rotatedAt` | `DateTime` | yes | — | — |
| `token` | `String` | yes | — | unique · @guarded |
| `user` | `User` | — | — | relation |
| `userAgent` | `String` | yes | — | — |
| `userId` | `String` | no | — | **required on write** |

```
@@index(expiresAt)
@@index(userId)
```

### `User`

table `user` · db `main` · gate `1.8.1.5` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `account` | `Account` | — | — | relation |
| `accountId` | `String` | yes | — | `@allow(write: auth().isSystemAdmin)` |
| `apiKeys` | `ApiKey[]` | — | — | relation |
| `appEditors` | `AppEditor[]` | — | — | relation |
| `avatarUrl` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `deployments` | `Deployment[]` | — | — | relation |
| `email` | `String` | no | — | unique · `@allow(write: auth().isSystemAdmin)` · **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isEmailVerified` | `Boolean` | no | `0` | `@allow(write: auth().isAdmin)` |
| `isSystemAdmin` | `Boolean` | no | `0` | `@allow(write: auth().isSystemAdmin)` |
| `kind` | `UserKind` | no | `'user'` | @system |
| `memberships` | `WorkspaceMember[]` | — | — | relation |
| `name` | `String` | yes | — | — |
| `nickname` | `String` | yes | — | — |
| `status` | `UserStatus` | no | `'pendingVerification'` | `@allow(write: auth().isSystemAdmin)` |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `username` | `String` | yes | — | — |

```
@@unique(accountId, username)
@@index(accountId)
@@index(email)
@@allow(read, id == auth().id)
@@allow(read, kind == 'bot' && auth().level >= 5 && memberships.some(workspaceId == auth().workspaceId))
@@allow(read, kind == 'peer' && auth().level >= 5 && memberships.some(workspaceId == auth().workspaceId))
@@allow(update, id == auth().id)
```

### `Variable`

table `variable` · db `main` · gate `2.4.4.4` · @@softDelete

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `app` | `App` | — | — | relation |
| `appId` | `String` | yes | — | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `environment` | `Environment` | — | — | relation |
| `environmentId` | `String` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isSecret` | `Boolean` | no | `0` | — |
| `key` | `String` | no | — | **required on write** |
| `revision` | `Int` | no | `1` | @system |
| `secretValue` | `String` | yes | — | @encrypted |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `value` | `String` | yes | — | — |
| `version` | `Int` | no | `1` | — |
| `versions` | `VariableVersion[]` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(appId, key)
@@unique(environmentId, key), where: "appId" IS NULL
@@index(environmentId)
@@check(isSecret = 0 OR value IS NULL)
@@allow(create, appId != null || environment.isProtected == false || auth().level >= 5)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(delete, appId != null || environment.isProtected == false || auth().level >= 5)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@allow(update, appId != null || environment.isProtected == false || auth().level >= 5)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `VariableVersion`

table `variable_version` · db `main` · gate `2.4.4.4`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `revision` | `Int` | no | — | **required on write** |
| `revokedAt` | `DateTime` | yes | — | — |
| `secretValue` | `String` | no | — | @encrypted · **required on write** |
| `variable` | `Variable` | — | — | relation |
| `variableId` | `String` | no | — | **required on write** |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(revision, variableId)
@@deny(create, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(delete, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(postUpdate, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(read, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
@@deny(update, auth().workspaceId == null && auth().workspaceIdAdmitted == null || auth().workspaceId != null && workspaceId != auth().workspaceId || auth().workspaceId == null && workspaceId != auth().workspaceIdAdmitted)
```

### `Verification`

table `verification` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `attempts` | `Int` | no | `0` | — |
| `code` | `String` | yes | — | @guarded |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `expiresAt` | `DateTime` | no | — | **required on write** |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `identifier` | `String` | no | — | **required on write** |
| `provider` | `String` | yes | — | — |
| `purpose` | `VerificationPurpose` | no | — | **required on write** |
| `registrant` | `String` | yes | — | — |
| `secret` | `String` | yes | — | @guarded |
| `subject` | `String` | yes | — | — |
| `userId` | `String` | yes | — | — |
| `value` | `String` | no | — | unique · @guarded · **required on write** |

```
@@index(expiresAt)
@@index(purpose, identifier)
```

### `Volume`

table `volume` · db `main` · gate `2.5.5.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `containers` | `String[]` | no | `'[]'` | — |
| `discoveredAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `dockerCreatedAt` | `DateTime` | yes | — | — |
| `driver` | `String` | no | `'local'` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `isInUse` | `Boolean` | no | `0` | — |
| `kind` | `VolumeKind` | no | `'volume'` | — |
| `lastSeenAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `mountPoint` | `String` | yes | — | — |
| `name` | `String` | no | — | **required on write** |
| `server` | `Server` | — | — | relation |
| `serverId` | `String` | no | — | **required on write** |
| `sizeBytes` | `Int` | no | `0` | — |

```
@@unique(name, serverId)
@@index(serverId)
@@deny(create, !check(server, tenancy))
@@deny(delete, !check(server, tenancy))
@@deny(postUpdate, !check(server, tenancy))
@@deny(read, !check(server, tenancy))
@@deny(update, !check(server, tenancy))
```

### `Wait`

table `wait` · db `main` · gate `8`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `nodeId` | `String` | no | — | **required on write** |
| `resumeKey` | `String` | no | — | unique · **required on write** |
| `run` | `Run` | — | — | relation |
| `runId` | `String` | no | — | **required on write** |
| `timeoutAt` | `DateTime` | yes | — | — |

```
@@index(runId)
@@index(timeoutAt)
@@deny(create, !check(run, tenancy))
@@deny(delete, !check(run, tenancy))
@@deny(postUpdate, !check(run, tenancy))
@@deny(read, !check(run, tenancy))
@@deny(update, !check(run, tenancy))
```

### `Workspace`

table `workspace` · db `main` · gate `1.1.5.6` · @@softDelete(cascade)

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `account` | `Account` | — | — | relation |
| `accountId` | `String` | no | — | **required on write** |
| `alertRules` | `AlertRule[]` | — | — | relation |
| `apiKeys` | `ApiKey[]` | — | — | relation |
| `auditEvents` | `AuditEvent[]` | — | — | relation |
| `backupDestinations` | `BackupDestination[]` | — | — | relation |
| `channels` | `NotificationChannel[]` | — | — | relation |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `deletedAt` | `DateTime` | yes | — | — |
| `expiresAt` | `DateTime` | yes | — | @system |
| `flags` | `Flag[]` | — | — | relation |
| `flows` | `Flow[]` | — | — | relation |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `ingressCertExpiresAt` | `DateTime` | yes | — | @system |
| `ingressCertSecretId` | `String` | yes | — | @system |
| `ingressSecretId` | `String` | yes | — | — |
| `ingressZone` | `String` | yes | — | @system |
| `ingressZoneId` | `String` | yes | — | — |
| `invitations` | `Invitation[]` | — | — | relation |
| `jobs` | `Job[]` | — | — | relation |
| `kind` | `WorkspaceKind` | no | `'team'` | — |
| `members` | `WorkspaceMember[]` | — | — | relation |
| `monitors` | `Monitor[]` | — | — | relation |
| `name` | `String` | no | — | **required on write** |
| `projects` | `Project[]` | — | — | relation |
| `pushTopic` | `String` | yes | — | @secret |
| `secrets` | `Secret[]` | — | — | relation |
| `servers` | `Server[]` | — | — | relation |
| `settings` | `Json` | no | `'{}'` | — |
| `slug` | `String` | no | — | unique · **required on write** |
| `status` | `WorkspaceStatus` | no | `'active'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `version` | `Int` | no | `1` | — |

```
@@index(accountId)
@@check((ingressCertSecretId IS NULL) = (ingressCertExpiresAt IS NULL))
@@check((ingressSecretId IS NULL) = (ingressZone IS NULL))
@@check((ingressSecretId IS NULL) = (ingressZoneId IS NULL))
@@check((kind = 'demo') = (expiresAt IS NOT NULL))
```

### `WorkspaceMember`

table `workspace_member` · db `main` · gate `1.5`

| Field | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- |
| `acceptedAt` | `DateTime` | yes | — | — |
| `capabilities` | `Capability[]` | no | `'[]'` | — |
| `createdAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `id` | `String` | no | `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))` | id |
| `invitedAt` | `DateTime` | yes | — | — |
| `invitedBy` | `String` | yes | — | — |
| `role` | `WorkspaceRole` | no | `'viewer'` | — |
| `updatedAt` | `DateTime` | no | `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` | — |
| `user` | `User` | — | — | relation |
| `userId` | `String` | no | — | @system · **required on write** |
| `workspace` | `Workspace` | — | — | relation |
| `workspaceId` | `String` | no | — | **required on write** |

```
@@unique(userId, workspaceId)
@@index(userId)
@@allow(create, workspaceId == auth().workspaceId)
@@allow(delete, workspaceId == auth().workspaceId)
@@allow(read, userId == auth().id)
@@allow(update, workspaceId == auth().workspaceId)
@@deny(update, userId == auth().id)
```
