// server/index.ts — the server half of the site editor, which an app installs
// and runs itself (`FJS-D2597`, `FJS-D2598`). A site's own build must never
// import this folder.

export { siteDrafts } from './plugin.ts'
export type { SiteDraftsPlugin } from './plugin.ts'
export type {
  AskFor, Builder, BuildRequest, BuildResult, DraftWaiting, Previewed, Published, ScheduleFailed, ScheduleHeld, SiteDraftsOptions,
} from './engine.ts'
export type { Schedule, Schedules, ScheduleState } from './schedules.ts'
export type {
  Caller, EditorKey, Person, Release, ReleaseEnd, ReleaseOutcome, Releases, Site, SiteCloudflare, SiteRole, Sites, SystemSite,
} from './sites.ts'

export { siteCredential, siteModels } from './site-models.ts'
export type { SiteDb, SiteModels, SiteModelsOptions, SiteRow, SiteTable, Standing } from './site-models.ts'

export { MARKER_FILE } from './await-address.ts'
export { checkRepository, defaultGitUsername, gitCredential, httpsRemote, remoteOf, repoUrl } from './repository.ts'
export type { GitCredential, GitLogin, GitSite, Remote, RepositoryCheck } from './repository.ts'
export { originOf } from './previews.ts'
