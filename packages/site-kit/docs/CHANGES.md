# Changes — @frontierjs/site-kit

## 2026-12-31 — Basecamp runs on `siteDrafts()`

- **`SystemSite.cloudflare` is a function**, asked once a build. `siteModels()` answers it, so only an app with a `Sites` of its own changes. Its `workerName` may be null, for a builder that reads the site's own wrangler config; `dockerBox` refuses one.
- **The drafts methods are open to anyone signed in** (`VISITOR`, was `USER`): `Sites.open` decides. `firstRelease` is still an administrator's.
- **The three jobs run on a `site` queue.** Size it with `caravan({ queues: { site: { concurrency } } })`; unset, two run at once.
- **`Sites.recordKey(site, key)`**, optional, is handed the key a preview signs in with. A throw revokes the key and refuses the sign-in.
- **`siteDrafts()` answers `siteBranch(siteId)`**, for an app that deploys a site itself.
- **A preview whose build died with the app reads as failed**, where it said it was building for good.
- **An app with no `apiPrefix` can install it.** It refused to start: `/drafts` was registered twice.

## 2026-12-31 — an ask runs on the Claude API (`FJS-D2657`)

- **`siteDrafts({ ask })` answers a connection**, `bindStream(conduit)` on an Anthropic target, or `{ refused }`. It answered an `AskBox`, which is gone.
- **`dockerBox()` is a builder alone.** `askBox`, `askImage` and the `ask-box` image are gone, and `boxImage(name)` takes no second argument. An ask needs no docker.
- **`@frontierjs/conduit-anthropic` is an optional peer** and `@frontierjs/claude` stops being one.
- **An app that ran asks on a Claude Code login needs an API key** from platform.claude.com. The login does not work here.
- **An ask that writes a file it may not is told as it writes**, and what else it changed is kept. Before, the whole run was dropped after it ended. An ask can no longer delete a file.

## 2026-12-28 — `site-kit dev` picks up edits to `site.css`

- **An edit to `content/settings/site.css` now reaches the open page.** The dev server watched `site.md` by name, which left the rest of `content/settings/` unwatched, so it kept serving the stylesheet it first read.

## 2026-12-25 — ImageCompare, a before/after pair

- **`@frontierjs/site-kit/blocks/ImageCompare.mesa`** puts two pictures of one scene on a static page with a divider the visitor drags, or moves with the arrow, Home and End keys. Both pictures and the starting split are in the prerendered HTML.
- The component is `@frontierjs/ui`'s `display/ImageCompare.mesa`, which lists the props; the block adds `client:visible`.

## 2026-12-24 — LiteVideo, a YouTube video as its poster

- **`@frontierjs/site-kit/blocks/LiteVideo.mesa`** puts a video on a static page as an image and a play button, both in the prerendered HTML. The player loads on the click. `url` takes a `watch?v=`, `youtu.be`, `/shorts/`, `/embed/` or `/live/` link, or the bare id; a `/shorts/` video plays in a dialog.
- The component is `@frontierjs/ui`'s `display/LiteVideo.mesa`, which lists the other props; the block adds `client:visible`.

## 2026-12-23 — a page's own search title and description (`FJS-D2605`)

- **`seo_title`, `seo_description` and `seo_titleAll`** in a page's front-matter, or a folder's `_module.md`, set that page's `<title>`, meta description and title suffix, share tags included. The heading stays `title`. Before, every page went out under its heading and the site-wide description.
- A page with no title at all takes `seo_title` from `site.md`, and a `{company_name}` in `title` or `description` is filled in the head.

## 2026-12-23 — an app runs the site editor's server (`FJS-D2597`)

- **`@frontierjs/site-kit/server` exports `siteDrafts()`**, a Junction plugin: the drafts service the editor calls, its preview, publish and ask jobs, and the `/drafts` path the editor posts to. An app fills in which sites exist and who may edit them (`Sites`), where a build runs (`Builder`) and where Claude does (`AskBox`).
- **`@frontierjs/site-kit/server/cloudflare`** checks a pasted Cloudflare token against its account.
- **`caravan`, `claude`, `conduit` and `conduit-cloudflare` are optional peers.** A site installs none of them.
- **`@frontierjs/site-kit/server/docker` exports `dockerBox()`**: a builder and an ask box in throwaway containers, over images it builds itself. Files are streamed to the daemon, so the app shares no folder with it and a rootless daemon works.
- **`@frontierjs/site-kit/schema.lite` ships `Site` and `Deployment`**, which `fli site-kit:install` appends to an app's schema, and **`siteModels()`** is `Sites` over them: the app answers whose client to read on and what role a caller has. Their gates ship at administrator.
- An `AskBox` that keeps its own copy of a run's files has `prepare(dir, name)` put them there and answer the function that brings them back. `stop(name)` is called when any run is over, not only at a timeout.
- A builder that wants "ready" to mean "served" uploads `site-build.txt` holding the commit and answers it as `marker`.

## 2026-12-09 — publishable

- **No longer `private`.** The manifest carries what every published FrontierJS package does: `publishConfig.access: public`, `license`, `repository`, a `LICENSE` and a `files` list (`bin`, `check`, `config`, `fetch`, `src`, `index.html`, `README.md`). Tests stay out of the tarball.
- **The framework peers are `workspace:^`**, not `*`, so the packer writes each as a range on the version released beside it. A typed `*` is refused by the release preflight (`hand-typed-range`).
- **`@frontierjs/site-kit/check` no longer re-exports `walk`.** Nothing imported it, and as a public name it collided with Sierra's scanner `walk` in the workspace exports check. site-kit's own modules still import it from `check/context.js`.
- Nothing is on npm yet: the first release is `fli ws:pub minor --filter site-kit --to npm` (0.1.0), which is `site-kit-plan.md` Phase 5 step 4.

## 2026-12-09 — junction is an optional peer

- **`@frontierjs/junction` moved from `dependencies` to an optional peer.** Only the owner's editor uses it (`src/editor/handoff.js`, the client for basecamp's `drafts`), and the editor is built only by `build --preview` with `SITE_EDITOR` set. A site that is never edited in basecamp no longer installs it.
- **A site edited in basecamp names it:** `bun add @frontierjs/junction`. Outpost installs the site's own lockfile, so without it the draft preview's build stops, naming that command, rather than failing to resolve an import inside the editor.

## 2026-12-03 — media, and the settings' root files, reach `dist/` (`FJS-D2466`, `FJS-4746`)

- **`content/media/`** is served at `/media/` in dev and copied to `dist/media/` in the build, the top-level folder every legacy ksite client kept. It replaces `content/public/media/`, which is refused with a pointer. URLs stay `/media/…`.
- **`robots.txt`, `llms.txt`, `_redirects` and `_headers` in `content/settings/`** go to the root of `dist/`. The same four names in `content/public/` are refused, naming `content/settings/`.
- **Two sources writing one path stop the build**, naming both files. A site's file replacing its preset's `public/` file is not a clash.
- **One module, `config/dist-root.js`**, replaces `config/public.js` and `config/redirects.js`. No `site.js` key: a fourth folder reopens `FJS-D2466`.
- **The owner's editor** lists `.txt` beside `.md` in `content/settings/` and `content/public/`; `.js` stays hidden. A new upload lands in `content/media/images/` (an image), `content/media/fonts/` (a font) or `content/media/files/`.
- **`fetch`** downloads a `/media/…` image under `content/media/`, any other under `content/public/`.
- **Move a site:** `mv content/public/media content/media`, and move `robots.txt`, `llms.txt` and `_headers` from `content/public/` to `content/settings/`.

## 2026-11-13 — Launch Editor signs in through a popup (`FJS-D2128`)

- **The preview's Edit button is now Launch Editor**, a single floating button rather than a card holding a button.
- **Signing in opens a small basecamp window** that closes itself, so the preview never leaves the page. If the browser blocks the popup, the whole tab goes to basecamp and comes back, as before.
- **One sign-in covers every tab of the preview** until the key lapses, after 8 hours. Sign out in any tab signs out all of them.
- After a redirect sign-in, the one-time code no longer reappears in the address bar once the site's router loads.

## 2026-11-13 — a quote can name its element (`FJS-D2127`)

- **`> [.checklist]`** as a quote's first line makes the quote `<div class="checklist">`, and the line is dropped. `> [section#faq.wide] Title` gives `<section id="faq" class="wide" title="Title">`. Any lowercase tag works. A capitalized word, or a bracket that is not `tag#id.class` (`[Note]`, `[!NOTE]`), stays a quote.
- **`> [memo] ### Question`** or **`> [memo][### Question]`** gives `<details>` with the question as its `<summary>`. `> [memo.open]` renders it expanded (`<details open>`); on a memo `open` is that attribute, not a class (`FJS-D2521`).
- A decorator's class words are checked at build like a divider's: a class no stylesheet defines stops `site-kit build`.
- A task-list checkbox (`- [ ] item`) carries `aria-label` with its item's words.

## 2026-10-18 — preview deploys (`FJS-D1221`–`FJS-D1223`)

- **`site-kit build <dir> --preview`** writes a review build. Every element is stamped `data-fjs-loc` with its source location, and `_headers` sends `X-Robots-Tag: noindex` on every path.
- **`site-kit deploy <dir> --preview [name]`** uploads that build as a version of the site's Worker without deploying it, at `<alias>-<worker>.<account>.workers.dev`. The alias is the git branch, or the name given.
- **Refused by name:** a plain `deploy` of a preview build, and a `deploy --preview` of a production build.
- **`site-kit preview` is now `site-kit serve`.** The old command fails and names the new one. ksite's `serve:site` script moved with it.

## 2026-10-13 — `site-kit check` (`FJS-D962`)

- **`site-kit check <dir>`** is the pre-ship check every site-kit site has: content/ without a build (unknown `<Tag>` or `layout:`, a `{merge_field}` no setting holds, dividers, front-matter, robots.txt, the redirects) and dist/ when there is one (sitemap, canonicals, titles, descriptions, headings, og:image, links, images, JSON-LD against schema.org). Exits 1 on an error. Exported as `@frontierjs/site-kit/check`.
- **A preset returns `rules`**, a fourth key beside `sierra`, `plugins` and `shell`: `[{ id, group, stage, run }]`. A rule with a kit rule's id replaces it. Any `--flag` the command does not read reaches a preset's rules.
- **The check reads the resolved site**, not a copy of its directories: `resolveSite({ root })` is what `siteKit()` now builds from.

`@kobami/ksite` deleted its `ksite-check` bin, runner, context and the forked auditor, and `config/names.js`, which restated the layout order; it keeps the template's rules (leftovers under `launch_date`, `buildoutOnly` pages) and its structured-data rule, which replaces the kit's with ksite's fix hints. `bun run check:site` there is `site-kit check site` and reports the same 9 errors, 16 warnings and 2 notes, finding for finding. On frontierjs.com the first run reports 50 pages without a canonical and 48 without an `og:image` (`FJS-2829`).

## 2026-10-13 — a site's own redirects (`FJS-D961`)

- **`content/settings/_redirects`** reaches the build again, where every legacy ksite client keeps its campaign links. Sierra merges it with every route's `redirect:` into `dist/_redirects`, the routes' rules first, and stops the build when one path is sent two places. Before, site-kit never read the file, and Sierra overwrote any `_redirects` in the output as soon as one route redirected.
- **Refused by name:** `content/public/_redirects` (move it to `content/settings/`), and `_redirects` or `_headers` in a preset's `public/`, which Sierra writes.

## 2026-10-12 — a preset's `public/` ships with it

- **`public/` at a preset's package root** is served in dev and emitted in the build beneath the site's `content/public/`. A file at the same path in the site's `public/` wins, so a client replaces one theme image without copying the rest. It is found, not configured: a preset returns no key for it.

`@kobami/ksite` deleted `config/theme-assets.js`, its own plugin for the same thing. Its built `dist/` is byte-identical to the build before, fonts and images included. From a tarball install of both packages the pages differ only in the stylesheet's hashed name, as before. Dev serves `/theme/…` from the preset.

## 2026-10-12 — the head is Sierra's `document` (`FJS-1539`)

- **`document` merges key by key**: the preset's, then the site's. Before, a site's `document` replaced the preset's whole, so a site stating its own `head` would have lost the preset's body id and JSON-LD.
- Sierra's `document` now also takes `meta`, `links` and `jsonLd`, the keys a companion's `head()` answers, for every page. They are written before the page's own and escaped by the same owner, so a preset states a site-wide graph as data, not as HTML it escapes itself.

`@kobami/ksite` deleted `config/site-scripts.js`, the post-build rewrite of every page. Its preset states `document: { bodyAttrs: { id: 'app' }, bodyEnd, jsonLd }`. The built `dist/` matches the build before apart from one line: the JSON-LD `<script>` is byte-identical but now sits before the stylesheet link rather than at the end of `<head>`. ksite's Playwright grade is 4/4.

## 2026-10-12 — settings, menus and collections are Markdown again (`FJS-D549`)

- **Settings.** A site's settings are `content/settings/site.md`'s front-matter, nesting included, and every key is a name a page uses bare (`{company_name}`). site-kit writes `.sierra/settings.js`, one named export per key, and binds those names through `autoImport.modules`. A key that is not a JavaScript name stops the build by name. `content/settings/site.js` keeps only the Sierra config: `preset` and any Sierra key. A preset's `settings` argument is now the front-matter object.
- **`@content`.** The alias for the site's `content/` folder moved here from `@kobami/ksite`. A block reads a menu as `@content/menus/main-menu.md`'s `frontmatter`.
- **Collections.** `@frontierjs/site-kit/collection` turns a block's eager glob into `[{ slug, frontmatter, Body }]` in file-name order. The glob stays in the block, because the prerender expands one only in a file it compiles.

ksite gave up its JS copies. `site.md`, `whats-included.md` and the four menus are its legacy files again, and each parses to exactly what the `.js` it replaces exported (legacy's `site_fbPixel` keeps ksite's name, `site_metaPixel`). Its blocks import the `.md`, and its four collection readers call `collection()`. Its built `dist/` is byte-identical to the build before. From a tarball install of both packages, each page is identical apart from its stylesheet's hashed name, and that stylesheet lacks one UnoCSS inspector rule (`.\?, .where`) that no element uses, which only the workspace scan picks up. Dev renders every route with no console error of its own, from the workspace and the tarball, and an edit to `site.md` reaches a bare `{company_name}` on reload.

## 2026-10-12 — the Markdown dialect is site-kit's (`FJS-D918`, `FJS-D614`)

Every site now compiles under site-kit's dialect, which runs ahead of a preset's own Markdown passes.

- `====` opens a Band: `<section class="band …">` holding a `.container`, up to the next `====`. Text before the first `====` is a Band of its own, and `====|block` returns to plain flow.
- `===` starts an `<article>` inside the current Band, or inside the whole file when the page has no `====`.
- The words after `|` are classes (`====|.duo.split.muted`). A css look word goes where Block puts it: a Layout helper on the container, and a tone, treatment, density or `align-*` on the Band. Two words on one axis stop the build. Any other word is the site's own class, and `site-kit build` stops, naming the file, the divider and the word, when no stylesheet in the output defines it. `vite dev` does not check.
- A paragraph in capitals is `<p class="kicker">`, including one right before a heading. `==text==` is `<mark>`. A phone number or an email address in prose becomes a `tel:` or `mailto:` link, but not inside a link or code.

Position emits no class, so `segment-N`, `article-N` and the `article` class are gone. `src/block-look.js` holds what each look word may be and where its class lands, and both `Block.mesa` and the divider plugin read it.

`@kobami/ksite` gave up its copy. `remark-articles.js` is deleted, and `rehype-content.js` keeps only ksite's `heading` and `link` classes. Its four routes are identical to the pixel against the build before the change, at 390, 768, 960, 1024, 1280 and 1536 px, from the workspace and from a tarball install of both packages. Dev renders the same bands with no console error of its own. `check:site` output is unchanged.

## 2026-10-09 — `layout: Block` is site-kit's (`FJS-D654`, `FJS-D823`)

`src/layouts/Block.mesa` moved here from `@kobami/ksite`, under its own name. A top-level block is css's Band, `<section class="band">` holding a `.container`; a nested one is an `<article>`; one with a `url` is an `<a>`; a stated `tag` is that element, or none with `tag={false}`. Its look is six typed keys: `template` (a Layout helper), `tone`, `treatment`, `density`, `align` and `background`. The allowed values are read from `@frontierjs/css/vocabulary.json`, so a value css does not ship stops the build naming the key and its choices. `classes:` stops it as well, naming the block's class as the place for a look the keys cannot state.

`markdownLayouts` is now site-kit's: its own `src/layouts`, then the preset's, then the site's `content/layouts` when it exists. The package exports `./layouts/*.mesa`.

ksite moved onto it with no visible change. Its four routes are identical to the pixel against the build before the change, at 390, 768, 960, 1024, 1280 and 1536 px, in build and dev, from the workspace and from a tarball install. The one exception is one heading's antialiasing on `/services/` at 960 and 1024 px (0.045%), where the Band starts at x = −4.5px. That exact diff is the grade, not ksite's Playwright baselines, which pass with a stripe's fill removed (Playwright's default color threshold cannot see `#F0F4F8` against white). `test/blocks.mjs` covers each position and each refusal.

## 2026-10-08 — analytics is `analytics:` in `content/settings/site.js` (`FJS-D608`, `FJS-D658`)

The site-kit side needs no new code. The site's settings are spread over the Sierra config, and Sierra's static build now writes the vendor's tag into every page (`FJS-2058`). The README names the key. A probe copy of the website with `analytics: { provider: 'plausible', domain }` tagged 51/51 pages.

## 2026-10-08 — a site names its preset (`FJS-D605`, `FJS-D648`)

`preset: '@kobami/ksite'` in the default export of `content/settings/site.js` names a package that adds to the site. Its `./preset` export is a function of `{ root, content, settings }`, where `settings` is the whole module, named exports included. It returns `sierra` (merged over site-kit's config and under the site's own keys), `plugins` (Vite plugins after Sierra's), and `shell` (`{ html, entry }`, the dev document and the file `/@site-kit/main.js` resolves to). `config/preset.js` loads it, and every way of failing to load one stops the build by name: a package that does not resolve from the site, one with no `./preset` export, a default that is not a function, a returned key outside those three, or a shell missing a half. A site that built without its preset would ship every page without its blocks.

A preset can move neither the routes folder (`content/routes`, `FJS-D606`) nor `_configPath`, which stays the site's settings file, so the browser always reads the site's `theme`. `siteShell()` now takes `{ html, entry }`.

`bin/site-kit.js` runs the site's vite, its peer, through `Bun.resolveSync('vite', root)` (`FJS-2026`). A bare import from a linked site-kit found the frontierjs workspace's copy, and Vite looks for a preset's `sass` beside its own copy.

ksite is the first preset. It builds through `site-kit build site`, 4/4 pixel-exact from the workspace and from a tarball install, in dev and in the build. `test/preset.mjs` covers the loader. The website's `bun run test` is identical to its run before the change.

## 2026-10-04 — `--host` opens a server to the LAN

`site-kit dev` and `site-kit preview` both take `--host`, which makes them listen on every interface. Without it, both answer on localhost only. Before this, `dev` was localhost-only with no way to change it, while `preview` was always on `0.0.0.0` through Sierra's `serveSite` default. `--host` takes no value, so `site-kit dev --host site` still reads `site` as the directory.

## 2026-10-04 — a site without settings runs in dev (`FJS-1709`)

A site with no `content/settings/site.js` hung in dev. With no settings file, site-kit named no `_configPath`, so Sierra pointed `virtual:sierra` at `config/sierra.config.js`, which a content-only site never has. Sierra's hard failure there is deliberate for an app, so the fix is here: site-kit names its own `config/no-settings.js`, an empty default export. The `verify:ask` drive no longer writes a settings file to get past this.

## 2026-10-04 — the route table leaves node_modules

The generated route table is now `<site>/.sierra/routes.js`, gitignored, and
no longer under `node_modules/.sierra/`. Vite treats a file under `node_modules`
as a dependency: it does not watch it, and it serves it as `?v=<hash>` with
`Cache-Control: immutable`. So when a route was added while the dev server ran,
the table on disk had it but the browser kept the old one, even across reloads.
The URL fell through to `[pkg]`, and saving the new file updated nothing. This
was found with a browser drive. A route added mid-session now renders, and an
edit to it swaps in place.

## 2026-10-01 — a site's own stylesheet

`content/settings/site.css` is loaded after `@frontierjs/css` when it exists:
the entry imports `virtual:site-kit/styles`, which `config/shell.js` resolves to
that file or to nothing. Through the entry it is a main-build stylesheet, so the
prerender links it into every page.

## 2026-10-01 — a site is its content/ folder

`site-kit dev|build|preview <dir>` runs a site whose directory holds only
`content/`. The shell (`index.html`), the dev entry (`src/main.js`) and the
Vite + Sierra config (`config/vite.js`) moved here out of `website/site/`;
`config/shell.js` serves the shell to a root that has no `index.html`. The
site's own keys are `content/settings/site.js`, and the generated route table
moved under `node_modules/.sierra/`. The website's build and verify drive are
unchanged by the move, check for check.

## 2026-10-01 — Marquee, the first block

`src/blocks/Marquee.mesa`, exported as `./blocks/*`. CSS only: hover and focus
pause it, `prefers-reduced-motion` stops it and leaves the row scrollable by
hand, and the edge fade is a mask so it fades into any theme's surface. Written
fresh rather than ported from ksite, where no marquee existed; the reference was
a client site's Svelte block, minus its vertical directions and its JS pause.
The website's splash is the first consumer. `test/blocks.mjs` landed with it and
the package's CI exemption went in the same change.

## 2026-09-30 — the package exists, private and empty

A workspace member through the root `website/packages/*` glob, the engine
frontierjs.com and then ksite build on. No exports yet.
