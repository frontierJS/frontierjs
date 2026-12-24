---
id: mcp-oauth
status: proposed
dated: 2026-11-05
---

# MCP sign-in — an App as the OAuth server its own MCP needs

**Status: PROPOSED.** Dated 2026-11-05. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`.

The want: a person adds an App's `/mcp` to their own claude.ai (or Claude Code,
Desktop, mobile) as what Anthropic calls a custom connector, signs in as themselves, and every tool
call is graded at their own gate level. Today nobody can, against any App: a
Claude client signs in only over OAuth, and FrontierJS is not an OAuth server.

`FJS-D1922` ruled the shape: `@frontierjs/auth` becomes the authorization
server, and its access tokens are signed rather than stored, so a copy staged
before a token was minted still accepts it. It came out of
`read-only-copy.md` 0.3, which needs it for step 3.5, but the live App needs it
first. "Connector" below is Anthropic's word only; in this repo a `conduit-*`
connector is an outbound integration (`FJS-D1559`), and what a person makes
here is a **connection**. "Claude replaces the UI" only holds if a teammate's Claude can reach the
App, not just the developer's Claude Code with a pasted key.

---

## What a Claude client needs

Read 2026-11-05 from Anthropic's
[connector authentication](https://claude.com/docs/connectors/building/authentication)
and the MCP authorization spec
[2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

- **A `401` with `WWW-Authenticate: Bearer resource_metadata="…"`** on an
  unauthenticated call. A header on a `200` is ignored, so no 401 means no
  sign-in.
- **Protected-resource metadata** (RFC 9728) whose `resource` equals the MCP URL
  exactly. Only the first `authorization_servers` entry is used.
- **Authorization-server metadata** (RFC 8414 or OIDC discovery), reachable from
  Anthropic's egress range `160.79.104.0/21`.
- **Client identity by CIMD**, used only when the metadata advertises
  `client_id_metadata_document_supported: true` and `"none"` in
  `token_endpoint_auth_methods_supported`. Otherwise DCR.
- **S256 PKCE** on every request, advertised in
  `code_challenge_methods_supported`. A form-encoded `/token`.
- **Redirects** to `https://claude.ai/api/mcp/auth_callback`, plus a
  port-agnostic loopback for Claude Code on both `localhost` and `127.0.0.1`.
- **Refresh tokens rotate** for a public client: the response that issues a new
  one invalidates the old.
- **Timeouts**: 10 s on discovery and token, 30 s on refresh.
- **No `client_credentials` grant.** `static_headers` is beta and
  organization-wide, and names no user. `FJS-D1922` set it aside.

## What exists

- **One Bearer door.** Junction's transport calls `auth.verifySession(token)`
  and nothing else. It already routes by prefix: an API key (`API_KEY_PREFIX`,
  `crypto.ts`) skips the `Session` lookup (`auth.ts`, `verifySession`). A signed
  access token is a third arm of that branch, not a second door.
- **Every first factor ends at `firstFactorProven()`** (`FJS-D888`,
  `FJS-D915`), which issues a session or a TOTP ticket. An `/authorize` that
  ends there inherits the second factor. One that calls `issueSession` itself
  is a way past it.
- **PKCE and HMAC are already in `crypto.ts`**: `pkceChallenge` (S256),
  `hashHandoff` (a code bound to its challenge), `hashApiKey`. `oauth.ts` is the
  *client* half, used to sign in with Google and the like. It has no HTTP, no
  database and no session, and stays that way.
- **The MCP surface grades by the caller**: `@frontierjs/mcp` reads `ctx.user`
  and grades each tool by `standingOf`. An agent over `/mcp` is already refused
  every credential write (`refuseDelegated`, keyed on `ctx.transport === 'mcp'`,
  `FJS-D628`), but only over `/mcp`. `transport: 'mcp'` is set where a tool call
  is dispatched (`mcp/src/plugin.ts`, `run`), so the same token sent to a REST
  route arrives as `http` and is not refused today. 3.3 closes that.
- **An unauthenticated `/mcp` call answers `200` with the level-0 tools**
  (`plugin.ts`, `standingOf(app, null)`), so a connector never starts a sign-in.
  That is Q1.
- **Sessions already have a full lifecycle**: `listSessions`, `revokeSession`,
  `endOtherSessions` on a credential change (`FJS-D1208`), `@@expires` with the
  sweep, and, on a read-only copy, a move into the writable `sessions` block
  (`FJS-D1921`). That is why Q4 recommends a connection be a `Session` row.
  `listSessions` answers only `{ id, createdAt, expiresAt, current }`, so 4.1
  grows it.
- **`resource` has no owner yet.** Nothing in junction reads
  `FRONTIER_API_URL`, the name `FJS-D1102` gave where a client reaches the API.
  auth's provider sign-in states its own `oauth.publicUrl`, and local-files
  builds API file URLs from `FRONTIER_APP_URL`, the SPA's origin. That is Q9.
  `junction/src/core/public-url.ts` is the SSRF guard (`assertPublicUrl`,
  `pinTo`), which 2.2's fetch uses.
- **Junction owns "a throw becomes a 401"** (`http.ts`, the error mapper), and
  `mcp` and `auth` each depend on junction alone, so neither may import the
  other. The issuer is the one value `mcp` needs from `auth`, and it crosses
  through junction config (Q9), not between the two packages.

## Prior art

- **[Better Auth's MCP plugin](https://better-auth.com/docs/plugins/mcp)**, built
  on its [OAuth 2.1 Provider](https://better-auth.com/docs/plugins/oauth-provider):
  - The app becomes the authorization server and the protected resource.
  - Unauthenticated requests get "a JSON-RPC `401` with the RFC 9728
    `WWW-Authenticate` header".
  - JWT access tokens are verified against a JWKS from its `jwt()` plugin.
  - "CIMD is the recommended client identity mechanism", and DCR is never
    enabled implicitly because "MCP deprecates Dynamic Client Registration".
  - The app supplies `loginPage` and `consentPage` paths.
  - It uses seven tables (`oauthClient`, `oauthAccessToken`,
    `oauthRefreshToken`, `oauthConsent`, …).
  - `refreshTokenReuseInterval` defaults to 30 seconds for MCP clients, so reuse
    of a rotated token inside the window is "not treated as replay".
  - It has scopes, with `403 insufficient_scope`.
- **[Supabase Auth's OAuth 2.1 server](https://supabase.com/docs/guides/auth/oauth-server)**
  and its [MCP guide](https://supabase.com/docs/guides/auth/oauth-server/mcp-authentication):
  - The authorization code flow with PKCE, plus DCR for MCP clients.
  - The consent screen is the app's own, from an "OAuth Consent block".
  - The overview page says it is in beta.
  - The MCP page states no token format and says nothing of `resource`. A
    third-party tutorial says the parameter is ignored; not verified here.
- **Both put the login and consent screens in the app's web frontend.** That
  assumes a web surface, which an API-only App and a read-only copy do not have.
  That is Q2.

---

## Phases

### Phase 0 — Read and probe before building

Goal: the facts the build rests on, observed rather than assumed.
Done when: each step has a line under it saying what was observed and how.

- [x] 0.1 Read the client metadata documents claude.ai and Claude Code publish
      for CIMD: the `client_id` URLs, their `redirect_uris` and
      `grant_types`. Record them verbatim, because 2.2 checks against them.
      **Observed 2026-11-05** by `curl` of each URL (both `200`,
      `application/json`, `cache-control: public, max-age=300`).
      Claude Code's URL is linked from Anthropic's authentication page, and
      claude.ai's is named in its Enterprise Managed Auth page.
  - **claude.ai**, which web, Desktop, mobile and Cowork share:
    `{"client_id":"https://claude.ai/oauth/mcp-oauth-client-metadata","client_name":"Claude","client_uri":"https://claude.ai","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"token_endpoint_auth_method":"none"}`
  - **Claude Code**:
    `{"client_id":"https://claude.ai/oauth/claude-code-client-metadata","client_name":"Claude Code","client_uri":"https://claude.ai","redirect_uris":["http://localhost/callback","http://127.0.0.1/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}`
  - **A confidential twin** exists only for claude.ai, at
    `…/mcp-oauth-client-metadata/confidential_client`
    (`token_endpoint_auth_method: "private_key_jwt"`, `jwks_uri:
    "https://claude.ai/v1/mcp/jwks"`). Claude presents it only when the
    metadata lists `private_key_jwt`. 1.3 lists `"none"` alone, so the
    public document is the one 2.2 sees. Claude Code has no twin (`404`).
  - **`jwt-bearer`** is Enterprise Managed Auth. 1.3 does not advertise it,
    and 3.1 refuses it like any grant it does not name.
  - **Both are public clients**, so the token request proves nothing about who
    sends it (`anthropics/claude-ai-mcp#1221`). For claude.ai the fixed
    `https` redirect is what binds the code to it. For Claude Code any local
    process can bind the port, so 2.1 warns on a loopback-only client, as
    the MCP spec asks.
  - **Lazy authentication** is Anthropic's name for a fourth spelling of Q1,
    not weighed there: `initialize` and `tools/list` answer `200` to anyone,
    and only a `tools/call` for a protected tool answers `401`, after which
    Claude shows an inline Connect card and retries the call. It needs
    `tools/list` to show an anonymous caller tools above its standing, which
    `standingOf(app, null)` hides today. `FJS-D1924` stands. If 0.2 finds an
    App that relies on level-0 tools, this is the spelling to price.
  - **`offline_access`**: Claude adds it to the request only when
    `scopes_supported` lists it. Q8 means no scopes, so 3.1 issues a refresh
    token without being asked for one.
- [x] 0.2 Which apps rely on level-0 MCP tools for an anonymous caller? Search
      this tree and `fjs-prototypes` for `/mcp` used without a Bearer, since Q1
      would end that.
      **Observed 2026-11-05** by `rg` for `@frontierjs/mcp` beside
      `@frontierjs/auth`, then each hit's callers read: `example`, `basecamp`,
      `ela`, `charter`. **No product caller relies on it.** Two tools do, and
      1.1 moves both in the same change:
  - **`example`'s `verify:mcp`** (`web/test/verify-mcp.mjs`) opens a client
    with no credential and checks that a stranger is offered tools and the
    catalog's views. Under A those checks become *a stranger is answered
    `401` with `WWW-Authenticate`*. The level-0 projection stays proved by
    `packages/mcp/test/plugin.test.ts`, whose app installs no `auth()`, and by
    `/levels`.
  - **The terminal client's `login`** (`mcp/src/client/run.ts`) lists tools
    with the key and again without, because a Bearer the app cannot verify is
    read as nobody. Under A the second list answers `401`, so `login` fails
    against every App with `auth()`, which turns `basecamp`'s `verify:cli` red.
    A `401` to the keyed list is now the refusal itself, and the comparison
    goes.
  - **Not affected**: `basecamp`, `ela` and `charter` always send a Bearer.
    The mcp package's own tests install no `auth()`. `sierra/src/mcp/host.js`
    is `postMessage`.
  - **Lazy authentication** (0.1) has no App to serve, so it is not priced.
- [x] 0.3 Price Q2's mechanism: the page authored in Mesa and shipped as its
      compiled output, a string module inside `auth`, so `auth` takes no
      runtime dependency on Mesa (Invariant 1) and the output is reproducible
      (Invariant 12). Check it against SSR string mode (`FJS-D1634`) and
      `@frontierjs/css` (Invariant 13). Plain HTML is a second UI origin
      against `FJS-D38`, so it is the fallback, not the default.
      **Observed 2026-11-05** on a prototype page (all three steps, props, an
      `{#if}` chain), compiled `target: 'server'` and bundled with
      `Bun.build`. The mechanism holds, so plain HTML is not needed. Ruled
      `FJS-D1934`.
  - **The output imports two runtimes**, `@frontierjs/mesa/runtime` (the
    signals) and `runtime/server` (`esc`, `attrs`). Shipped raw, that is a
    runtime dependency, so the page ships bundled.
  - **Bundled, it is 13.5 KB minified (5.3 KB gzipped).** It is byte-identical
    across two builds and renders in plain Bun with no `document` and no
    happy-dom. `<` in the App's name and `"` in a hidden value come out
    escaped.
  - **Calling it through `renderToHTML` brings in happy-dom**: 908 KB. The page
    needs `_renderString`'s synchronous core as a Mesa export that does not
    import `render.js`.
  - **The CSS subset** (reset, tokens, default and dark themes, tones, chip,
    surface, layout, typography, buttons, alerts, cards, form-core,
    `a11y/focus`) is 31 KB minified (6.4 KB gzipped), and also reproducible.
    The whole bundle is 120 KB.
  - **The `snapshots` phase already fits.** It takes any `*.snapshot.<ext>`,
    its `GENERATOR` pattern reads a `/* generated by: … */` header, and `fli`
    is in `SNAPSHOT_BINS`. No API-realm package depends on Mesa today, and
    none needs to, because the generator runs from `fli`.
  - **Chromium enforces `form-action` on the redirect.** A probe page posted
    to a route that answers `302` to another origin. Under `form-action
    'self'`, Chromium 1234 stayed on the page, and Firefox 1538 followed the
    redirect. Naming the redirect's origin, or no `form-action` at all, let
    both through. WebKit did not launch. Junction's helmet default is `form-action
    'self'` (`FJS-D1192`), so the consent page sets its own header, which the
    transport keeps rather than doubles.
- [x] 0.4 Settle the seams with `bridge-index`:
  - **The 401.** `mcp` throws Junction's `Unauthorized`, and Junction's mapper
    adds `WWW-Authenticate`. Check whether `Unauthorized` can carry a header
    today.
  - **The metadata.** It is `mcp`'s, and reads the issuer from an
    `app.own('…')` value that `auth()` takes.
  - **`resource`.** It comes from `public-url.ts`.
  - **The `.well-known` routes.** They sit at the root, outside both packages'
    prefixes.

  **Observed 2026-11-05** by reading each owner the seam names. Two seams
  were not where the plan put them: Q9 (`FJS-D1935`) and Q10 (`FJS-D1936`).
  - **The 401 cannot carry a header today.** `FrameworkError` has `code`,
    `data`, `cause` and `retryable`, and `errorResponse` (`bridge.ts`) writes
    a fixed `JSON_HEADERS`. No junction 401 sends `WWW-Authenticate`, though
    RFC 9110 § 11.6.1 says a 401 must. A 401 passes `sanitizeError`
    unchanged, and `_finalizeWithHeaders` (`http.ts`) adds only CORS,
    security, rate-limit and correlation headers, so a header the mapper
    writes reaches the client. Q10.
  - **`resource` has no owner.** `public-url.ts` is the SSRF guard, which
    2.2 uses. Q9 makes the API's origin a junction config value, and
    `resource` derives as `publicUrl + apiPrefix + path`.
  - **The metadata splits by owner.** The protected-resource document is
    `mcp`'s. The authorization-server document lists `/authorize` and
    `/token`, which only `auth` mounts, so it is `auth`'s. Both read Q9's
    origin from junction config, so neither needs an `app.own` value, and
    `auth` takes none today. It fills junction's `app.auth` slot.
  - **Root routes go through `app.http.router`**, the documented escape
    beneath `app.get` (`app.ts`, Route shortcuts). It applies no
    `apiPrefix`. Today only junction's `example/fullstack` uses it.
  - **A front door can hide the root.** When the web surface proxies `/api`
    on one origin, `/.well-known/…` reaches the static host and not the API.
    The `401`'s `resource_metadata` URL can sit under the prefix, since a
    client follows the header first. The authorization-server document has
    no header, so 1.3 handles it.
  - **CSRF passes `/token`.** It is a form `POST` from claude.ai's servers or
    a local process, with no `Origin`, `Referer` or `Sec-Fetch-Site`, and
    `csrf()` step 5 lets that through (`middleware.ts`). The consent form is
    same-origin (step 1). Neither needs a change.

### Phase 1 — Discovery

Goal: a connector learns where to sign in.
Done when: `claude mcp add --transport http <example>/mcp` opens a browser at
the App's `/authorize`.

- [x] 1.1 `/mcp` answers `401` with `WWW-Authenticate: Bearer
      resource_metadata=…` per Q1. That covers a Bearer that fails to verify
      as well as none, because Claude refreshes an expired token only on a
      `401`. The check sits in the route and not in `app.mcp.answer`, which
      devtools calls as a named principal. `example`'s `verify:mcp` and the
      client's `login` move in the same change (0.2).
  - **First, two junction changes, each its own change.** Q9's `publicUrl`
    (in `loadConfig`, with a `config-surface.test.ts` row), which moves
    auth's provider callback and local-files' `publicBase` onto it, and
    Q10's `challenge` (`errorResponse`, `errors.snapshot.md`).
  - **The route throws** `Unauthorized` with `challenge: { resource_metadata }`.
    A test asserts the exact header string, because a connector missing it
    silently shows "not signed in".

  **Built 2026-11-05.** Proved by `verify:mcp` 38/38, `verify:oauth` 28/28,
  basecamp `verify:cli` 39/39, and the junction, auth and mcp suites. All
  three changes landed in one uncommitted tree. Seven things the plan did not
  say:
  - **`publicUrl` is read only where a host boots.** `FRONTIER_API_URL` fills
    it in the `load-config` phase, which is `needsHost`, so an in-process
    `createTestApp` sees only what its config states. auth's `oauth` now
    refuses to boot without it, naming the env var. `example` and basecamp
    state it with a dev fallback.
  - **Basecamp's dev Google sign-in now ends on the API port.** The callback
    moved off the web origin. The owner kept Q9 over a callback-origin option.
  - **The local-files URL is the API's origin**, where it was
    `FRONTIER_APP_URL`. The route is the API's, so a web surface on another
    origin need not proxy it.
  - **"Installs `auth()`" is the plugin name** `@frontierjs/auth` in
    `app._plugins`, because `mcp` may not import `auth`. An App with a
    verifier and no `auth()` still lists level-0 tools to a stranger.
  - **The metadata URL sits under the prefix**:
    `<publicUrl><apiPrefix>/.well-known/oauth-protected-resource<mcp path>`.
    This is so it survives a front door (0.4). With no `publicUrl` it falls
    back to the request's own origin, which only a dev boot reaches.
  - **A Bearer that fails also carries `error="invalid_token"`** (RFC 6750
    § 3.1), and the CLI's `login` reads that 401 as the refusal. It compares
    no second tool list.
  - **Hand-written 401s carry no header.** `ctx.json(…, 401)` and
    `new Response(…, { status: 401 })` in health, webhooks, export, devtools,
    `bearer.ts` and `http.ts` bypass `errorResponse`. None of them is `/mcp`.
- [x] 1.2 `/.well-known/oauth-protected-resource` (and the path-suffixed form)
      names the MCP URL as `resource` and the App's issuer as its one
      authorization server. `mcp` mounts it through `app.http.router` (0.4),
      and under the prefix too, at the URL 1.1's header names.
  **Built 2026-11-05.** Proved by `verify:mcp` 40/40, whose two new rows run
  the SDK's own `discoverOAuthProtectedResourceMetadata` from the header's URL
  and from the root, and the mcp suite 195/195. Four things the plan did not
  say:
  - **The issuer is the origin alone** (`FJS-D1946`, Q11). The document is
    `{ resource, authorization_servers: [publicUrl], bearer_methods_supported:
    ["header"] }`.
  - **The root route is one wildcard**, `/.well-known/oauth-protected-resource/*`,
    which also matches the bare path. The suffix is compared at request time,
    because `apiPrefix` can move after `register()` (`FJS-3072`). Any other
    suffix is `404`.
  - **An App without `auth()` answers both copies `404`**, since it has no
    sign-in to describe.
  - **`example` and basecamp `app.snapshot.md`** gained the two routes and
    were regenerated.
- [x] 1.3 `/.well-known/oauth-authorization-server`: issuer, the two endpoints,
      `code_challenge_methods_supported: ["S256"]`,
      `token_endpoint_auth_methods_supported: ["none"]`,
      `client_id_metadata_document_supported: true`, the grant types.
      `auth` mounts it at the root, since it names `auth`'s endpoints (0.4),
      and its `issuer` is `publicUrl` (`FJS-D1946`). `cli/core/edge.js` adds
      `/.well-known/oauth-*` to the paths it proxies to the API beside
      `apiPaths`. An App behind a front door `edge.js` does not write (a
      hand-written Caddyfile, a Vite proxy) is told per Q12. Check the
      two-origin shape (`deploy.api.domain`), where the API origin is the
      issuer and needs no extra route.
  **Built 2026-11-05.** Proved by `verify:mcp` 42/42, whose two new rows run
  the SDK's `discoverAuthorizationServerMetadata` from the server 1.2's
  document names, `verify:oauth` 28/28, and the auth (690), cli (4379) and
  mcp (195) suites. Three things the plan did not say:
  - **The glob is not in `routePrefixes`.** Its two other readers, a Basecamp
    `DomainRoute` and Outpost's `paths`, refuse a `*` by name, and a glob
    there would 400 the release. `OAUTH_WELL_KNOWN` is appended to the
    one-origin Caddy matcher alone; the plaintext `:80` route still redirects
    it like a page. Caddy's prefix match is asserted by a stand-in, not a
    live Caddy.
  - **The endpoints are computed per request** under `apiPrefix` + auth's
    prefix, so the document names `/authorize` and `/token` before Phases 2–3
    mount them.
  - **The startup warning is not built.** The App has no signal that says
    which front door it sits behind; Q12 holds the options.

### Phase 2 — Authorize

Goal: a person signs in as themselves and approves the connector.
Done when: a test runs password plus TOTP through `/authorize` and gets a code
back at a loopback redirect, and the same run with a wrong redirect is refused
before any page is shown. A document whose own `client_id` is not the URL
fetched is refused too. A document naming itself `Claude` from another host
shows that host on the page and not the name, and the Claude Code fixture shows
the loopback warning.

- [x] 2.1 The sign-in and consent page per Q2: the password, then the TOTP
      code if one is owed, then "Allow `<client_id host>` to act as you in
      `<App>`", with the redirect's host shown and a warning when every
      redirect is loopback (0.1). The host and not `client_name`, because
      the document asserts its own name. The sign-in ends at
      `firstFactorProven()` and never at
      `issueSession` directly. A magic link or a provider click returns to the
      web surface (`FRONTIER_APP_URL/sign-in/link`) and would have to carry the
      pending request through, so both are outside v1.
  - **Planned per `FJS-D1934`** (0.3). The source is `auth`'s `Authorize.mesa`.
    `fli mesa:pack` writes `authorize-page.snapshot.js` beside it, and
    `auth`'s `files` lists it.
  - **The string render's synchronous core becomes a Mesa export** that
    `render.js`'s `_renderString` calls. It comes first, in its own change.
  - **Styling** uses tones and treatments only (Invariant 13). The page has no
    script. `style-src` is the hash the generator writes.
  - **`form-action`** is `'self'` plus the checked redirect's origin.
  - **Tests** check that the hash equals the inlined style, that `form-action`
    names no other origin, and that a hostile `client_name` and host render
    escaped.
  - **A drive in Chromium** follows Allow through to the redirect.
  - **Built 2026-11-05.** The route is `auth`'s `authorize.ts` (`mountAuthorize`,
    called from `plugin.ts`), mounted only when the auth has an
    `encryptionKey`, the way `requestRegistration` is. Check order: client
    document, redirect, repeated parameter — each a plain-text 400 and no
    redirect — then `response_type`, S256, a 43-character challenge and
    `resource` (`<publicUrl><apiPrefix>/mcp`, the default mount) as a 302
    carrying `error` and `state`. Steps `password` → `totp` → `consent` on one
    POST reader of its own (`/auth/login` reads nothing new); a refused proof
    re-renders at 200, a limiter at 429. Consent is a `Credential`
    `type: 'consent'` ticket (`issueConsent` / `redeemConsent`, ten minutes,
    HMAC `consent:` over the request's PKCE challenge), because a handoff is
    spent with the client's verifier, which the server never holds; a replay
    or a forged ticket returns the person to the password step. Headers:
    `no-store` and `default-src 'none'; style-src '<STYLE_HASH>'; form-action
    'self' <redirect origin>; frame-ancestors 'none'; base-uri 'none'`.
    Proved by `authorize-route.test.ts` 17, the auth suite 754, cli
    `mesa-pack` 5, mesa 2596, `example` `verify:oauth` 28, `verify:mcp` 42
    and `verify:users` 106. In bearer mode the POST has no Origin check;
    the ticket's binding is the defense. A wrong `resource` answers
    `invalid_request`; RFC 8707's `invalid_target` is owed with 3.1. No
    RFC 9207 `iss` on the redirect. The Chromium drive through Allow is
    owed: it needs a served client document and a loopback listener.
  - **The page and its packer**, proved first:
    `Authorize.mesa`, `authorize-page.snapshot.js` (47.5 KB, `render(props)`
    and `STYLE_HASH`), `fli mesa:pack` (`commands/mesa/pack.md`,
    `core/mesa-pack.js`, `--css`/`--check`/`--stdout`/`--out`, byte-identical
    across runs), and Mesa's `renderString` / `startRender` — in
    `runtime.js`, not `runtime/server`, because the compiler imports the
    server runtime and that placement made a cycle that broke `mount()`'s
    browser detection. `render.js`'s `_renderString` shares `startRender`.
    Proved by mesa 2596, cli 4385, auth 696, `example` `verify` 72 and
    `verify:site` 47. Owed to the route: the `<title>` (the pack's `render`
    takes `out.head` into the document head), `themes/dark` dropped from the
    subset (it applies only under `.theme-dark`, which a page with no script
    never sets), `form-action`, and Q14's verbs (`FJS-D1948`).
- [x] 2.2 Fetch the client metadata document per Q7: https only, a public
      address through `public-url.ts`'s `gradePublicUrl` and `pinTo`, size
      and time caps, cached no longer than its `max-age`. Its
      own `client_id` must equal the URL fetched. Check `redirect_uri`
      against it exactly, except a loopback port, on both `localhost` and
      `127.0.0.1`. A redirect that is neither `https` nor loopback `http` is
      refused, so 2.1's `form-action` never meets an opaque origin. The test fixtures are 0.1's two documents verbatim.
  **Built 2026-11-05.** `auth`'s `clients.ts` over junction's
  `fetchPublicJson` (`FJS-D1947`: 64 KiB, 5 s, graded and pinned per hop;
  `FJS-4045` moves conduit onto it). Proved by `clients.test.ts` 17 and the
  auth suite 736. Three things the plan did not say:
  - **The confidential twin is refused** (`token_endpoint_auth_method` other
    than `none`), as is a document without `authorization_code`.
  - **The cache is bounded**: `max-age` capped at an hour, 256 entries, a
    refusal never kept, the clock the auth object's `sys.$now()`.
  - **A redirect while fetching the document is refused** (`maxHops: 0`): a
    client id is a URL its owner serves, and a hop hands that trust to the
    host it lands on. Owed to the route: the cache hangs on the auth object.
- [x] 2.3 Issue the code bound to its challenge, as a row in the table
      `hashHandoff` already writes rather than a new one: short-lived, single
      use, and naming the client, the redirect and the `resource`.
  **Built 2026-11-05** per `FJS-D1949`: `Credential` `type: 'authCode'` with
  `clientId` and `redirectUri`, `label` the resource, five minutes, HMAC
  domain `authcode:` so a handoff and a code cannot be spent as each other;
  `issueAuthorizationCode` / `redeemAuthorizationCode` on `IAuth`, every
  refusal one `InvalidGrantError` with its own audit reason. Proved by
  `authorization-code.test.ts` 12, `example` `verify` 72, and the six db
  snapshots regenerated. `cleanup.ts` sweeps expired codes with handoffs.
  The audit names are `authcode.issued` / `authcode.refused`; the
  `connection` noun is Q16's.

### Phase 3 — Token

Goal: a code becomes a token the one door accepts.
Done when: a test trades a code for tokens, calls `/mcp` with the access token
at the person's gate level, refreshes, and shows the old refresh token refused.

- [x] 3.1 `/token`, `authorization_code` grant: verify PKCE, client and
      redirect; refuse a `resource` that is not the MCP URL.
  **Built 2026-11-05.** `auth`'s `token.ts` (`mountToken`, beside
  `mountAuthorize`, behind `encryptionKey`): form body only, a JSON body or
  a repeated parameter `invalid_request`, an absent `resource`
  `invalid_request` and a wrong one `invalid_target` (RFC 8707; `authorize.ts`
  splits the same way), a missing `client_id` `invalid_client`, a wrong one
  `invalid_grant`; `answerRefusal` is the one place a refusal becomes a 400
  JSON `{ error, error_description }`, every answer `no-store`, a success
  `pragma: no-cache`; `loginLimiter` keeps junction's 429. The verb is
  `authorizeApp` on the auth object (`AuthorizedAppVerbs`, not `IAuth`): it
  loads the person, runs the app's `onLogin` veto through the same `appVeto`
  `issueSession` runs (a lockout that held at sign-in and not at an approval
  was the gap), writes the row, audits `app.authorized`.
- [x] 3.2 The access token per Q3, one hour by default. It carries the user, the
      client, the audience and the expiry, and nothing a gate reads, so the
      level is graded at call time as for any session.
  **Built 2026-11-05.** `crypto.ts`: `ACCESS_TOKEN_PREFIX = 'fja_'`,
  `signAccessToken` / `readAccessToken` — `fja_<b64url claims>.<b64url
  HMAC-SHA256>` over `access:` + payload under `encryptionKey`, claims
  `sub cid aud exp iat sid?`, compared with `timingSafeEqual`. `auth.ts`:
  `issueAccessToken({ userId, clientId, audience, sessionId? })` behind
  `requireEncryptionKey`, option `accessTokenTtl = '1 hour'`, no audit row
  (3.1's route audits), on `IAuth` as optional.
- [x] 3.3 `verifySession` takes the access token's prefix as its third arm and
      answers the `User` with `authorizedApp` set (Q16). `refuseDelegated`
      (`junction/src/auth/delegation.ts`, its one owner) refuses on that field
      as it does on `support`, whatever the transport. Test: an authorized app's
      token is refused `createApiKey` and a password change over REST, and the
      same token's data write at the person's level succeeds over `/mcp` on
      the live App. Only the copy is read-only; an authorized app is not.
  **Built 2026-11-05.** The arm sits after the `fjs_` branch and reads no
  `Session` row (Phase 6 needs that): `exp` against `sys.$now()`, then the
  user; every miss is anonymous. The context is `toContext(user,
  'accessToken')` plus `authorizedApp: { clientId, audience, sessionId? }` —
  junction's `SessionContext` gains the field and the `authMethod` literal,
  and `refuseDelegated` refuses on it as its third arm. Proved by
  `access-token.test.ts` 12 (incl. `POST /api-keys` and `changePassword` 403
  over REST with the token, and a gated write at the person's level 201),
  auth 766, junction 3531, mcp 195, `verify:oauth` 28, `verify:mcp` 42. The
  `/mcp` write with a live client's token waits for 3.1. `authorize.ts` now
  answers `invalid_target` for a wrong `resource`.
- [x] 3.4 The authorized app per Q4 (Q16's noun), created when the code is spent. It holds the
      refresh token hashed and `@guarded`. Test: its refresh token presented as
      a Bearer is anonymous.
  **Built 2026-11-05.** `Session` gains `clientId`, `refreshToken` (unique,
  `@guarded`, the HMAC under `refresh:`), `previousRefreshToken`, `rotatedAt`;
  `token` is nullable. `sessionByToken` is the one lookup by a presented
  token and refuses an empty string or an `fjr_` prefix before the query
  (`verifySession`, `startSupport`, `endSupport`, `logout` share it). Option
  `refreshTokenTtl = '30 days'`, fixed from approval (Q17, `FJS-D1931`).
  Six db snapshots regenerated.
- [x] 3.5 `refresh_token` grant: rotate, and handle reuse per Q5.
  **Built 2026-11-05.** `refreshAuthorizedApp`: rotate and audit
  `app.refreshed`; the previous token inside 30 s answers a fresh pair whose
  refresh token replaces the current one (only a hash is stored, so the
  current one cannot be handed back; the window still runs from the first
  rotation, nothing audited); outside it the row is purged, `app.reuse-refused`
  written with the user in `meta` (no actor: the presenter is unknown).
  Proved by `token-route.test.ts` 15 (incl. `changePassword` ending the
  app's next refresh, which is 4.2), auth 780, `verify:oauth` 30, `verify`
  72, `verify:mcp` 42, `verify:users` 106; `fli done` 0 unfinished. Owed:
  the `/mcp` write with a live client's token (mcp's test app is a stand-in
  auth, and mcp takes no dependency on auth), which 5.2/5.3 prove.

### Phase 4 — Living with it

Goal: a person can see and end what they connected, and the trail says what
happened.
Done when: revoking an authorized app from the sessions list, or a password change,
stops its next refresh. An access token already minted answers until it
expires.

- [x] 4.1 Authorized apps show in `listSessions` with the client's name, and
      `revokeSession` ends one. `AuthSessionInfo` grows a `client` field.
  **Built 2026-11-05.** `client: { id, host } | null` (the CIMD URL and its
  host, `clientHost`); a browser session is `null`. No screen in the repo
  renders the list (`sessions.find` and `people.get` are its readers), so no
  UI changed.
- [x] 4.2 A credential change ends authorized apps through `endOtherSessions`.
  **Proved 2026-11-05** in `token-route.test.ts` (`changePassword`) and
  `authorized-apps.test.ts` (`confirmTotp`): the app's next refresh is
  `invalid_grant`.
- [x] 4.3 Audit entries `app.authorized`, `app.refreshed`, `app.reuse-refused`
      and `app.revoked` (Q16).
      The tokens are `@guarded` columns, so Invariant 7 redacts them.
  **Built 2026-11-05.** `deleteSessions(where, actorId)` is the one owner
  of ending sessions: one `deleteMany` with `PURGE`, then `app.revoked` per
  app row it removed (`meta.clientId`). `revokeSession` on an app writes
  `app.revoked` instead of `session.revoked`, so one query on `operation`
  tells a sign-out from a revocation; `endOtherSessions`, `revokeSessions`
  and every other path that ends a person's sessions go through it
  (`resetTotp`, a password reset, `deleteUser`, a provider sign-in evicting
  an unverified account), so "which apps lost access" has one answer.
  Proved by `authorized-apps.test.ts` 9 (no entry holds a token or a hash;
  an image shows `[redacted]`; another person cannot revoke the row), auth
  802.
- [x] 4.4 The sweep removes expired authorized apps and codes (`@@expires`,
      `PURGE`).
  **Proved 2026-11-05** with `sweepNow()`: an expired app row goes, a live
  one stays, every unspent `authCode` goes and trades as `invalid_grant`.

### Phase 5 — Proved with a real connector

Goal: it works from the clients people actually use.
Done when: the owner adds example's `/mcp` to claude.ai over a tunnel, signs
in, and a tool call answers at their level. Claude Code's loopback flow passes
the same run.

- [x] 5.1 A conformance test against § What a Claude client needs, item by item:
      the 401 header, the exact `resource`, S256 only, form-encoded `/token`,
      rotation.
  **Built 2026-11-05** as one checklist across two files whose headers name
  each other: `example/web/test/verify-oauth.mjs` § what a Claude client
  needs (the 401 header, both metadata documents, form-only `/token`, the
  `client_credentials` refusal, answers under 2 s) against the real example
  App, and `auth`'s `conformance.test.ts` for the bullets that need a client
  document (CIMD, S256 only — `plain` is `invalid_request` with no code —
  claude.ai's callback and a loopback on any port on both hosts, rotation
  refused after the grace). `verify:oauth` 39. No option or env hook seeds a
  client document into the example App; the live runs are 5.2/5.3.
- [ ] 5.2 The claude.ai run (owner's: it needs their account and a public URL).
- [ ] 5.3 The Claude Code run.

### Phase 6 — On a read-only copy

Goal: `read-only-copy.md` 3.5.
Done when: a connector signed in on the live App answers on a copy staged before
it signed in, until its access token expires, and then handles refresh per Q6.

- [x] 6.1 The copy accepts access tokens the live App signed: same key, no row.
  **Proved 2026-11-05** in `conformance.test.ts`: a second auth over a fresh
  database with the same key and user accepts the first's access token with
  `authorizedApp` set and no `Session` row.
- [x] 6.2 Authorized apps move with `Session` into the copy's `sessions` block
      (`FJS-D1921`), so a sign-in on the copy can write one.
  **Built 2026-11-06** as `read-only-copy.md` 1.7: an authorized app is a
  `Session` row, so it moves with the model under `placeModels`, and nothing
  here was owed beyond that. A live copy serving it waits on that paper's 1.1.
- [x] 6.3 Refresh on the copy per Q6.
  **Proved 2026-11-05** in `conformance.test.ts`: the live App's refresh token
  on the copy is `invalid_grant`, the copy writes no `app.reuse-refused`, and
  the same token still refreshes on the live App.

---

## Open questions

- ~~**Q1 — Does an unauthenticated `/mcp` call answer `401`?**~~ **Answered 2026-11-05 (`FJS-D1924`): A — yes, whenever the App installs `auth()`. Anonymous level-0 tools end for that App.**
  - **A** — yes, whenever the App installs `auth()`. Anonymous level-0 tools end
    for that App.
  - **B** — only when the App turns connector sign-in on.
  - **C** — two paths: `/mcp` stays anonymous, and a second path is the
    signed-in one.
  - **Recommend A** — a connector starts sign-in only on a 401, so an App with
    accounts that answers 200 cannot be connected. B is an option every App
    with auth would set. C is two URLs for one surface, and a person pastes the
    wrong one. 0.2 says what A ends.
- ~~**Q2 — Where does the person sign in and consent?**~~ **Answered 2026-11-05 (`FJS-D1934`): A — one page `@frontierjs/auth` serves at `/authorize`: the password, the TOTP code, consent. It needs no web surface for the factors that finish on the page; a magic link and a provider click are outside v1 (2.1).**
  - **A** — one page `@frontierjs/auth` serves at `/authorize`: the password,
    the TOTP code, consent. It needs no web surface for the factors that finish
    on the page; a magic link and a provider click are outside v1 (2.1).
  - **B** — redirect to the App's web surface's own sign-in and consent
    screens, as Better Auth and Supabase do.
  - **Recommend A** — an API-only App and the read-only copy have no web
    surface, and the copy is where this matters most. B can follow as a skin
    for an App that has one. 0.3 prices A as Mesa output shipped inside `auth`
    (`FJS-D38`), with plain HTML only as the fallback.
- ~~**Q3 — What is the access token?**~~ **Answered 2026-11-05 (`FJS-D1926`): A — a prefixed HMAC token in `crypto.ts`'s style, signed with a key derived from the App's `encryptionKey` and domain-separated the way `hashHandoff` is (`access:` + …). The prefix cannot start with `fjs_`, because `verifySession` tests `API_KEY_PREFIX` first and would read it as an API key. `fja_`, say. An App that turns sign-in on without an `encryptionKey` is refused at construction, as `requireSecondFactor` is.**
  - **A** — a prefixed HMAC token in `crypto.ts`'s style, signed with a key
    derived from the App's `encryptionKey` and domain-separated the way
    `hashHandoff` is (`access:` + …). The prefix cannot start with `fjs_`,
    because `verifySession` tests `API_KEY_PREFIX` first and would read it as
    an API key. `fja_`, say. An App that turns sign-in on without an
    `encryptionKey` is refused at construction, as `requireSecondFactor` is.
  - **B** — a JWT signed HS256 with the same key.
  - **C** — a JWT signed with an asymmetric key, plus a JWKS endpoint (Better
    Auth, Supabase).
  - **Recommend A** — the issuer and the only verifier are the same App, so a
    public key buys nothing until a separate server verifies tokens. A routes in
    `verifySession` by prefix the way an API key does, and needs no JOSE
    dependency. C is the answer when a second verifier appears. Rotating
    `encryptionKey` ends every access token at once, and each connection
    refreshes into a new one (disproved 2026-12-23: the refresh hash is keyed on
    it too, so each ends, `FJS-D1926`). One hour is the default lifetime because a
    revoke or a password change takes effect only at the next refresh. Fifteen
    minutes would narrow that, at four refreshes an hour.
- ~~**Q4 — Where does a connection live?**~~ **Answered 2026-11-05 (`FJS-D1927`): A — a `Session` row: a new nullable `clientId`, `token` made nullable (a connection has no session token, and `findFirst({ where: { token } })` never matches a null), and two `@guarded` refresh columns, the current hash and the previous one with its `rotatedAt` for Q5.**
  - **A** — a `Session` row: a new nullable `clientId`, `token` made nullable
    (a connection has no session token, and `findFirst({ where: { token } })`
    never matches a null; disproved 2026-12-23, `FJS-D1927`), and two `@guarded` refresh columns, the current hash
    and the previous one with its `rotatedAt` for Q5.
  - **B** — its own model, `OauthConnection`, in `auth.lite`.
  - **Recommend A** — listing, revoking, ending on a credential change, the
    sweep, and the copy's move to `sessions` (`FJS-D1921`) all come with the
    row. B rebuilds each of them, and Better Auth's seven tables are what B
    grows into. The hazard A brings is that a refresh token must never pass
    `verifySession` as a session token, so it lives in its own column with its
    own prefix, and the session lookup never reads those columns. 3.4 has a
    test for it. "Grant row" is already the Bearer's (`VOCABULARY.md`), so this
    paper says connection.
- ~~**Q5 — What happens when a rotated refresh token is presented again?**~~ **Answered 2026-11-05 (`FJS-D1931`): B — a 30-second grace window, then revoke (Better Auth's MCP default).**
  - **A** — strict: the connection is revoked at once.
  - **B** — a 30-second grace window, then revoke (Better Auth's MCP default).
  - **Recommend B** — Anthropic times a refresh out at 30 s, so a client that
    retries after a timeout presents the token the server just rotated.
    Under A that retry signs the person out. The cost is a stolen refresh token
    replayed inside the window, which Better Auth's page names.
- ~~**Q6 — On the copy, how does a connection refresh?**~~ **Answered 2026-11-05 (`FJS-D1931`): A — the refresh is refused, the connector asks the person to sign in again, and the sign-in writes a connection in the copy's `sessions` block. After the switch back, the live App does not know that connection either, so the person signs in once more.** The copy is restored daily
  and tokens rotate hourly, so the copy almost never holds the connector's
  current refresh token.
  - **A** — the refresh is refused, the connector asks the person to sign in
    again, and the sign-in writes a connection in the copy's `sessions` block. After
    the switch back, the live App does not know that connection either, so the
    person signs in once more.
  - **B** — signed refresh tokens carrying a generation the copy honors when it
    is newer than its own row.
  - **Recommend A** — the copy's sign-in already works (`FJS-D1920`). The
    lifeboat banner says people sign in again (`read-only-copy.md` 3.2a). B is
    a second rotation scheme for a mode that runs during outages only. An
    unknown token is refused, not treated as reuse, so A revokes nothing.
- ~~**Q7 — How does the App know the client?**~~ **Answered 2026-11-05 (`FJS-D1929`): A — CIMD only, fetched with guards.**
  - **A** — CIMD only, fetched with guards.
  - **B** — CIMD, and DCR as a fallback.
  - **C** — an allowlist of client ids the App declares.
  - **Recommend A** — every Claude client supports CIMD, and the MCP spec
    deprecates DCR, which lets anyone register a name and logo (Better Auth's
    warning). C is an option every App must keep current. The fetch is the
    risky part, so 2.2 refuses a private address. A shuts out a client that
    supports only DCR (Cursor, ChatGPT and the MCP inspector may be among
    them, unchecked), and B can follow for one. "Every Claude client supports
    CIMD" is read from Anthropic's page; 0.1 observes it.
- ~~**Q8 — Does a token carry scopes?**~~ **Answered 2026-11-05 (`FJS-D1930`): A — no: the token is the person, graded by the schema's gates like any session.**
  - **A** — no: the token is the person, graded by the schema's gates like any
    session.
  - **B** — a `read` scope a person can pick at consent, refused at the tool
    call.
  - **Recommend A** — access is declared in the schema (Invariant 6), and a
    scope is a second place that narrows it. Under A a connection writes to the
    live database at the person's level, which the owner wants kept open
    (2026-11-05); only credential writes are refused (3.3). B is the first thing to add if
    people ask to connect Claude read-only, and it would need one owner for
    the refusal.
- ~~**Q9 — Who states the API's public origin?**~~ **Answered 2026-11-05 (`FJS-D1935`): A — junction config: one `publicUrl`, defaulting from `FRONTIER_API_URL`, refused at startup when it carries a path or a trailing slash. auth's issuer and provider callback, mcp's `resource` and local-files' `publicBase` read it, and `oauth.publicUrl` is removed with every caller moved.** The issuer and `resource` are
  exact strings, and so is a provider's redirect URI (0.4).
  - **A** — junction config: one `publicUrl`, defaulting from
    `FRONTIER_API_URL`, refused at startup when it carries a path or a
    trailing slash. auth's issuer and provider callback, mcp's `resource` and
    local-files' `publicBase` read it, and `oauth.publicUrl` is removed with
    every caller moved.
  - **B** — `auth()` takes a top-level `publicUrl`, owns it through `app.own`,
    and `mcp` reads it there. local-files keeps its own reading.
  - **C** — each package states its own, two values that must agree exactly.
  - **Recommend A** — junction already owns config and `apiPrefix`, and
    `FJS-D1102` named `FRONTIER_API_URL` as where a client reaches the API. B
    makes `mcp` read a value from `auth` that is not `auth`'s, and leaves
    local-files reading the SPA's origin. C fails only at the client. Prior
    art states one base URL: Better Auth's `baseURL` (`BETTER_AUTH_URL`),
    Laravel's `APP_URL`, Supabase's `API_EXTERNAL_URL`. Moving local-files
    off `FRONTIER_APP_URL` changes file URLs for an App whose SPA and API
    origins differ, so that move carries its own test.
- ~~**Q10 — How does a 401 carry its challenge?**~~ **Answered 2026-11-05 (`FJS-D1936`): A — `Unauthorized` takes a narrow `challenge` of auth-params. `errorResponse` writes `WWW-Authenticate: Bearer` on every 401, with the params quoted when a challenge is given, on fresh headers rather than the shared `JSON_HEADERS`. The challenge never reaches `toJSON()`.** No junction 401 sends
  `WWW-Authenticate` today (0.4).
  - **A** — `Unauthorized` takes a narrow `challenge` of auth-params.
    `errorResponse` writes `WWW-Authenticate: Bearer` on every 401, with the
    params quoted when a challenge is given, on fresh headers rather than the
    shared `JSON_HEADERS`. The challenge never reaches `toJSON()`.
  - **B** — `FrameworkError` takes generic `headers` that the mapper copies.
  - **C** — `mcp` builds its own 401 `Response`.
  - **Recommend A** — `errorResponse` stays the one place a thrown value
    becomes a status and its headers (Invariant 4), and every 401 meets RFC
    9110. B lets any throw set `Set-Cookie`, `Location` or `Cache-Control`
    (`FJS-1662`). C is a second 401 beside the owner and leaves every other
    one bare. A second header-carrying error, `Retry-After` on a 429, would
    be added the same narrow way.
- ~~**Q11 — What is the issuer?**~~ **Answered 2026-11-05 (`FJS-D1946`): A — the origin alone, `publicUrl`. The document sits at the root, so 1.3 has `cli/core/edge.js` proxy `/.well-known/oauth-*` to the API beside `apiPaths`, and the App warns at startup only behind a front door `edge.js` does not write.** 1.2 writes it into `authorization_servers`,
  and 1.3 serves the authorization-server document at a URL derived from it,
  whose `issuer` must equal it (RFC 8414 § 3.3). The MCP client SDK 2.3.1
  tries `/.well-known/oauth-authorization-server<path>`, then
  `/.well-known/openid-configuration<path>`, then
  `<path>/.well-known/openid-configuration`, and parses the two OIDC forms
  with a schema that requires `jwks_uri`, `subject_types_supported` and
  `id_token_signing_alg_values_supported`.
  - **A** — the origin alone, `publicUrl`. The document sits at the root, so
    1.3 has `cli/core/edge.js` proxy `/.well-known/oauth-*` to the API
    beside `apiPaths`, and the App warns at startup only behind a front door
    `edge.js` does not write.
  - **B** — `publicUrl` + `apiPrefix`. The RFC 8414 form is still at the
    root. Only the third, OIDC form sits under the prefix, and it must
    publish a JWKS and ID-token fields `FJS-D1926` gives no meaning.
  - **Recommend A** — one value, already ruled origin-only by `FJS-D1935`, and
    both documents read it from junction config. B makes a second string that
    must agree with the first, and escapes the front door only by publishing
    fields that are false. B reopens only if the App ever serves real OIDC.
- ~~**Q12 — How is an App told its root `.well-known` is unreachable behind a front door `edge.js` did not write?**~~ **Answered 2026-11-05 (`FJS-D1946`): A — a post-deploy probe in `_steps-docker/07b-edge.md`, which already warns rather than aborts: fetch `<public origin>/.well-known/oauth-authorization-server` and warn on a 404 or a non-JSON body, only when the snapshot shows `auth()`'s routes. Catches a hand-written Caddyfile and edge.js's own Caddy alike; does not see a Vite dev proxy.** 1.3 found the App has no signal that
  says which front door it sits behind: `FRONTIER_TRUST_PROXY` says a proxy is
  declared, not who wrote it, and `fli deploy`'s health check
  (`_steps-docker/06-swap.md`) reads the loopback port only.
  - **A** — a post-deploy probe in `_steps-docker/07b-edge.md`, which already
    warns rather than aborts: fetch `<public origin>/.well-known/oauth-authorization-server`
    and warn on a 404 or a non-JSON body, only when the snapshot shows
    `auth()`'s routes. Catches a hand-written Caddyfile and edge.js's own
    Caddy alike; does not see a Vite dev proxy.
  - **B** — a startup warning in the App when a request's `Host` differs from
    `publicUrl`'s. A heuristic that fires per process and per hop.
  - **C** — A, plus the scaffold's Vite proxy block forwards
    `/.well-known/oauth-` so a dev connector pointed at the page's origin
    discovers too.
  - **Recommend A** — one place, after the deploy that could have broken it,
    and the App's boot stays untouched. In dev the API port is the origin the
    document names, so C only matters for a connector pointed at Vite, which
    no drive does. Kamal and Dokku both probe the public URL after a deploy
    rather than asking the app to guess (Kamal `healthcheck`, Dokku `CHECKS`).
- ~~**Q13 — Where does the bounded fetch of a client metadata document live?**~~ **Answered 2026-11-05 (`FJS-D1947`): A — one helper in junction beside `public-url.ts`, `fetchPublicJson(url, { maxBytes, timeoutMs, maxHops })` over `gradePublicUrl` and `pinTo`; `auth` calls it, and moving conduit's transport onto it is filed as a follow-up.**
  2.2 needs https-only, a public address (`gradePublicUrl` + `pinTo`), a byte
  cap, a timeout, `redirect: 'manual'` with a hop cap, and `max-age` caching.
  `public-url.ts` answers only "may we send a request there". The only bounded
  fetch of a URL someone else chose is `conduit/src/transports/http.ts`
  (`DEFAULT_MAX_BYTES`, `MAX_REDIRECT_HOPS`, pinned), and `auth` depends on
  `junction` alone.
  - **A** — one helper in junction beside `public-url.ts`,
    `fetchPublicJson(url, { maxBytes, timeoutMs, maxHops })` over
    `gradePublicUrl` and `pinTo`; `auth` calls it, and moving conduit's
    transport onto it is filed as a follow-up.
  - **B** — `auth` depends on `conduit` and calls its transport.
  - **C** — the caps live in `auth` beside the CIMD cache.
  - **Recommend A** — the guard and the bounded fetch are one noun with one
    owner (Invariant 4), and B reverses nothing but adds a package of
    transports to every App with accounts. C is the second copy of conduit's
    caps that diverges. The cache stays in `auth`: it is the client registry,
    not a transport concern.
- ~~**Q14 — How does `/authorize` learn who is proven without a session?**~~ **Answered 2026-11-05 (`FJS-D1948`): A — two named verbs on the auth object, `authenticate(email, password)` and `completeAuthenticate(challenge, code)`, each returning `{ userId }` or `{ challenge, expiresAt }`, sharing the throttle, the bcrypt cost, the audit and the TOTP step with `login` through a private ending parameter (session vs proof) on `firstFactorProven` and `completeLogin`. An account owing enrollment is refused with a pointer to the web surface.**
  `login` and `completeLogin` both end in `issueSession`, so calling either
  from the consent page mints a browser session nobody asked for and a
  `login.succeeded` entry.
  - **A** — two named verbs on the auth object, `authenticate(email, password)`
    and `completeAuthenticate(challenge, code)`, each returning `{ userId }`
    or `{ challenge, expiresAt }`, sharing the throttle, the bcrypt cost, the
    audit and the TOTP step with `login` through a private ending parameter
    (session vs proof) on `firstFactorProven` and `completeLogin`. An
    account owing enrollment is refused with a pointer to the web surface.
  - **B** — a `proveIdentity` option on `firstFactorProven` itself.
  - **C** — call `login`, then delete the minted session.
  - **Recommend A** — Django splits `authenticate()` from `login()` on exactly
    this line, and Laravel `Auth::validate()` from `Auth::attempt()`; the proof
    is a different answer from a session, and `issueHandoff` / `redeemHandoff`
    are the precedent for a named verb. B changes a return type behind a flag
    a magic-link caller could reach. C leaves the trail wrong.
- ~~**Q15 — Where does an authorization code keep its client, redirect and resource?**~~ **Answered 2026-11-05 (`FJS-D1949`): A — a `Credential` row, `type: 'authCode'`, with two new nullable columns `clientId` and `redirectUri`; `label` keeps the audience, here the `resource`. The HMAC input carries the type, so a handoff and a code cannot be spent as each other.** 2.3 says the table `hashHandoff` writes, which is `Credential`:
  it has `label` (the audience) and `scope` free and no column for a redirect
  or a client.
  - **A** — a `Credential` row, `type: 'authCode'`, with two new nullable
    columns `clientId` and `redirectUri`; `label` keeps the audience, here the
    `resource`. The HMAC input carries the type, so a handoff and a code
    cannot be spent as each other.
  - **B** — the three packed into `label` as JSON.
  - **C** — a new `AuthorizationCode` model with `@@expires`.
  - **Recommend A** — the plan already rules out a new table, and B is a
    parse with no owner. `Session` gains `clientId` for Q4 in the same shape,
    so one column name serves both. C is the reopen path if a third column
    group arrives.
- ~~**Q16 — What is the noun for what a person makes when they approve a client?**~~ **Answered 2026-11-05 (`FJS-D1950`): B — the provider link keeps `connections`, and the approved client is an **authorized app**: the `Session` row with a `clientId` (Q4 stands), `AuthSessionInfo.client`, audit `app.authorized` / `app.refreshed` / `app.reuse-refused` / `app.revoked`, and this paper's "connection" read as "authorized app" from here on.** This paper says connection (Q4), but `auth` already has a
  `connections` service, `GET /connections` and `removeConnection` for an
  OAuth PROVIDER link, which Basecamp's hub calls. One package, one word, two
  things. Prior art splits the same way: Auth0, Discord and Twitch call a
  provider link a connection, while GitHub, Google and Discord call a client a
  person approved an authorized app (GitHub "Authorized OAuth Apps", Google
  "Third-party apps with account access", Discord "Authorized Apps").
  - **A** — the approved client keeps "connection", and the provider link is
    renamed `links` (`GET /links`, `listLinks`, `removeLink`) with every
    caller moved, Basecamp's hub included.
  - **B** — the provider link keeps `connections`, and the approved client is
    an **authorized app**: the `Session` row with a `clientId` (Q4 stands),
    `AuthSessionInfo.client`, audit `app.authorized` / `app.refreshed` /
    `app.reuse-refused` / `app.revoked`, and this paper's "connection" read as
    "authorized app" from here on.
  - **C** — both keep "connection", told apart by context.
  - **Recommend B** — both words then have the precedent their users already
    know, and no live route moves. A renames a working surface for a word
    the industry also uses for providers. C is the collision kept.
- ~~**Q17 — Does a refresh extend an authorized app's expiry?**~~ **Answered 2026-11-05 (`FJS-D1931`): A — fixed: 30 days from approval however often it refreshes, and the person approves the connector again (the connector re-runs the flow on `invalid_grant`). A forgotten or leaked token ends by itself.** Its `Session`
  row's `expiresAt` is `refreshTokenTtl` (30 days) from approval, and every
  other expiry in `auth` is fixed from issuance; a refresh already writes
  (the rotation), so the no-write reason sessions do not slide is not the
  reason here. Auth0 and Okta cap a refresh chain by an absolute and an
  inactivity lifetime; Google and GitHub refresh tokens last while used.
  - **A** — fixed: 30 days from approval however often it refreshes, and the
    person approves the connector again (the connector re-runs the flow on
    `invalid_grant`). A forgotten or leaked token ends by itself.
  - **B** — sliding: each refresh pushes `expiresAt` forward by
    `refreshTokenTtl`, so an app in use never ends until a revoke, a
    credential change or the sweep.
  - **C** — sliding under an absolute ceiling (Auth0's shape): a second TTL
    and a column or constant.
  - **Recommend A** — one origin for the expiry (`@@expires` sweeps it), and
    the failure mode is a visible re-consent, not a connector that never
    ends. C is the reopen path if monthly re-approval proves to grate.
