// site/content/data/extend.js — the four ways into an app, one sample each.
//
// Shown on the home page: [language, source] per concept.

export const EXTEND = {
  DECLARATION: ['lite', `model Invoice {
  total Float @gte(0)
  @@gate(0.4.4.8)
  @@allow(read, ownerId == auth().id)
  @@trail(audit)
}`],
  HOOK: ['js', `// Same four phases in the API and the UI.
hooks: {
  around: { all:    [timing] },
  before: { create: [setDefaults] },
  after:  { create: [broadcast] },
  error:  { all:    [report] },
}`],
  PLUGIN: ['js', `export function audit(opts) {
  return {
    name: 'audit',
    register(app) { app.own('audit', inst) },
    async boot(app)     { await inst.init() },
    async shutdown(app) { await inst.close() },
  }
}

app.configure(audit({ … }))`],
  PROVIDER: ['ts', `// A Plugin adds. A Provider replaces.
const auth: IAuth = {
  verifySession, login, logout,
  createUser, deleteUser, createApiKey,
}

createApp({ db, auth })`],
}
