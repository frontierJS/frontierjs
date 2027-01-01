# site-kit — package map

**`@frontierjs/site-kit`** — the engine of a markdown-authored static site. A
site is `content/` over this package; everything a site would otherwise copy
lives here.

**Publishable, not yet released** (`site-kit-plan.md` Phase 5 step 4): the
manifest is no longer `private`, so `fli ws:pub` and the website's package
pages, which walk `packages/*` and skip `private`, now include it.

**Its dependencies are what a site-kit build needs that a peer only offers.**
Mesa compiles Markdown and Sierra prerenders through `unified`, the
remark/rehype five and `happy-dom`, all optional peers of mesa; a workspace
link supplied them from the repo, and a registry install has nothing else
that names them (`FJS-2842`). `turndown` is `fetch`'s; it parses with the same `happy-dom`.
`@frontierjs/junction` is the one optional peer: only the owner's editor
(`src/editor/handoff.js`) imports it, so a site edited in basecamp names it
and `siteEditor()` refuses a preview build that carries the editor without it.

**Two consumers, one engine.** `website/site/`, and `fjs-prototypes/ksite`,
which names `@kobami/ksite` as its preset. A generic piece here and a ksite fork of
it is the outcome this package exists to prevent.

## Layout

A site is a directory holding `content/` and nothing else; `site-kit
dev|build|serve|deploy|check <dir>` runs it. The site directory stays the Vite root, so
`dist/` lands beside `content/` and Sierra's root-relative paths keep meaning
what they mean in any app.

- `bin/site-kit.js` — the command. Bun, because the prerender imports each
  route's companion under the running runtime. It runs the SITE's vite, its
  peer: from a linked site-kit a bare import finds the workspace's copy, and
  Vite looks for a preset's `sass` beside its own (FJS-2026).
  `build --binary` then hands `dist/` to Sierra's `compileSite`
  (`@frontierjs/sierra/site/compile`) for `<dir>/bin/site`; `fli site:build
  --binary` cannot, because it runs the `config/vite.config.js` a site-kit site
  has none of (FJS-2756).
  `deploy [--dry]` ships the dist the last build wrote, never a rebuild, through
  Sierra's `deploySite()` (`@frontierjs/sierra/site/cloudflare`, `FJS-D1684`),
  which runs the SITE's wrangler under node; `--dry` is wrangler's `--dry-run`, which
  bundles the Worker and uploads nothing. `build --preview` is Sierra's
  `preview: true`, a review build; `deploy --preview [name]` uploads it as a
  version of the same Worker, never deployed, aliased by the git branch or the
  name (`FJS-D1221`, `FJS-D1222`). `site-kit preview` is refused, naming
  `serve` (`FJS-D1223`).
- `config/vite.js` — `resolveSite({ root })`, the site as one object: its
  settings, its `site.js`, its preset and the Sierra config the three compose;
  and `siteKit({ root, port, host, site? })`, the whole Vite + Sierra config
  over it. The check reads the same resolved site, so the directories it
  searches are the build's (`FJS-D962`). `siteKit` owns `target`, `routesDir: 'content/routes'`, `outDir`, `trailingSlash`, and
  the route table's home in `<site>/.sierra/` (never `node_modules/`, which
  the browser caches `immutable`); the site's
  `content/settings/site.js` default export is spread over it. Order:
  site-kit's keys, then the preset's `sierra`, then the site's, then
  `routesDir` and `markdownLayouts`, which neither a preset nor a site can
  move. `markdownLayouts` is site-kit's `src/layouts`, then the
  preset's, then the site's `content/layouts` when it exists; a later
  directory wins a name. `autoImport.components` is the preset's directories
  then the site's, so a later one wins a name too (`FJS-D1004`); `autoImport`
  gains the settings module beside the preset's or the site's own. `document` merges key by key, the preset's then
  the site's, so a site's own `head` never costs the preset's `jsonLd`.
- `config/content.js` — `content/settings/site.md` is the site's settings, the
  data its pages and its preset read; `site.js` stays its Sierra config.
  `readSettings()` parses the front-matter with `@frontierjs/toolbelt/frontmatter`
  and refuses a key that is not a JavaScript name. `writeSettingsModule()`
  writes `.sierra/settings.js`, one named export per key, which is what
  `autoImport.modules` binds `{company_name}` to. It is a file and not a
  virtual module, because the prerender imports outside Vite and only an alias
  with an absolute target reaches it there. `siteContent()` is the `@content`
  alias and, in dev, rewrites the module when site.md changes. A key added in
  dev is logged, not bound: Vite's `server.restart()` reuses the inline config,
  so `siteKit()` does not run again.
- `config/page-head.js` — `pageHead(settings)`, the `document.page` every site
  gives Sierra (`FJS-D2605`): `seo_title`, `seo_description` and `seo_titleAll`
  front-matter as a page's head, filled from the settings. A route's
  `.meta.js` `head()` still wins. A preset or site stating its own
  `document.page` replaces it whole.
- `config/preset.js` — `loadPreset(name, site)`: the default export's `preset`
  key names a package whose `./preset` export returns `{ sierra, plugins,
  shell, rules }` (FJS-D648, FJS-D962). A rule is `{ id, group, stage, run }`
  with `stage` `source` or `built`; anything else in the list is refused by
  the preset's name. It resolves from the site, and every way of failing to
  load one stops the build by name, because a site built without its preset
  ships every page without its blocks. It also returns the preset's package
  root, the nearest `package.json` naming it.
- `check/` — `site-kit check <dir>`, exported as `@frontierjs/site-kit/check`
  (`runCheck`, the finding helpers, `withSchema`, `healthFindings`). `run.js`
  merges a preset's rules into the kit's (a shared id replaces, the rest
  append after the kit's groups), runs each, and turns a throw into one
  `check-crashed` finding. `context.js` is what a rule reads: `resolveSite()`'s
  `settings`, `sierra` and `preset`, the content files, and for the built
  stage `dist/` (or the live site), with a note when `dist/` is older than
  `content/`, the kit or the preset. `html.js` reads a page with regexes.
  `rules/` is one file per group: `content` (components, merge-fields,
  dividers, frontmatter), `crawl` (robots, redirects, sitemap, canonical),
  `meta`, `links` (`distOnly`: resolving a live site's links means crawling
  it), `schema`. `schema/` is the JSON-LD auditor forked from
  `WEBSITE-TOOLS/site-auditor/val/`, exported as
  `@frontierjs/site-kit/check/schema/*` so a preset's own checks build on it;
  it is lint-excluded so a re-sync stays a diff. The kit has no launch mode
  and no tool-page notion: a preset's rule grades its own leftovers
  (`atLaunch` is the one field the printer reads for it).
- `config/dist-root.js` — `distRoot({ content, preset })`, the ONE writer of
  what a site sends to the root of `dist/` besides pages (`FJS-D2466`):
  `content/media/` at `/media/`, `content/settings/`'s `robots.txt`,
  `llms.txt`, `_redirects` and `_headers` at `/`, and the preset's `public/`
  beneath them. Vite itself still serves and copies `content/public/`. Dev
  serves media, `robots.txt`, `llms.txt` and the preset's files from a
  middleware ahead of Vite's public one, so it checks the site's file itself.
  Two site sources claiming one path stop the build naming both files (the
  `claims` map is the only clash check); a site's file beats a preset's.
  Refused by name: `content/public/media/`, a root file in `content/public/`
  (all four), and a preset's `public/_redirects` or `_headers`, because Sierra
  merges the first with the routes' `redirect:` rules (`FJS-D920`) and writes
  the second. Sierra's post-build is still the writer of `dist/_redirects`.
  `dist/_headers` gets a sandboxing CSP on `/media/images/*` ahead of the
  site's own rules, and dev sends it too, so an owner's SVG opened at its own
  address runs nothing (`FJS-D2595`).
- `src/site-files.js` — `sourceOf('/media/x')` is `content/media/x` and any
  other `/x` is `content/public/x`; `mediaFolder(ext)` is where an upload
  lands (an image in `content/media/images/`, a font in `content/media/fonts/`,
  anything else in `content/media/files/`). The photo form (`src/editable.js`), the check
  (`check/context.js`) and `fetch` all read it; do not restate the mapping.
- `config/dialect.js` — `siteDialect()`, the Markdown dialect every site
  compiles under, ahead of a preset's own passes, and a post-build check.
  `config/dividers.js` (remark) turns `====` into a Band and `===` into an
  `<article>`, as markup rather than a `<Block>` tag, because Sierra binds a
  tag by scanning the source before a remark plugin runs. `config/prose.js`
  (rehype) emits kickers, `<mark>` and tel:/mailto: links, and labels a task
  checkbox. `config/decorators.js` (remark, after dividers, whose per-file
  reset it shares) turns a quote opening `[tag#id.class]` into that element,
  `memo` into `details` (`FJS-D2127`), whose `.open` is the open
  attribute, not a class (`FJS-D2521`). A divider or decorator word
  that is not a css look word is the site's class; the check stops the build
  when no stylesheet in the output defines it (`FJS-D918`). It runs as a
  Sierra config plugin's `closeBundle`, which Sierra calls once the pages are
  written; `vite dev` never checks.
- `config/images.js` — `siteImages()`, responsive images (`FJS-2737`): every
  local raster `<img>` in the built pages gets WebP variants and a `srcset`
  (`FJS-D932`, WebP only by `FJS-D926`). A variant is
  `dist/assets/<name>-<hash>.<width>.webp`, Vite's shape, because that is what
  Sierra's `isHashedAsset` serves immutable; any other name is revalidated on
  every view (`FJS-2755`). A tag stating one dimension gets the other from the
  photo; a stated pair is kept. The last Sierra config
  plugin, so it sees each page after the check and a preset's steps. The
  transformer is handed in and `Bun.Image` by default, so it needs Bun; the
  cache is `<site>/node_modules/.cache/site-kit/images`, keyed by the source's
  hash. A block that knows its layout states `sizes`; otherwise the step
  derives it from the rendered `width`. `data-original` opts a tag out. It
  refuses a site with `offline` set: Sierra runs config plugins after the
  offline shell digests the pages.
- `config/search.js` — `siteSearch()`, `dist/search.json` (`FJS-D2188`): per
  built page `{ url, title, headings, text }`, read from the pages with
  happy-dom after the dialect check and a preset's steps. `<main>` (the body
  when a page has none) minus nav, header and footer; headings are the h2-h4
  with an id outside `.ignore-toc`; text is capped at `TEXT_LIMIT`. `404.html`
  and a `noindex` page are left out. `url` carries no `base`; the browser adds
  it. Ahead of `siteImages()`, which stays last.
- `src/status/` + `config/status.js` — the site status page at `/site-status/`
  (`FJS-D2470`), in `site-kit dev` and `build --preview` only, gated on
  `preview` and never on the editor. `src/status/keys.js` is the one owner of
  the two front-matter keys (`buildoutStatus`, `buildoutNotes`), the status
  list and the counting, exported as `@frontierjs/site-kit/status`; ksite's
  `buildout-frontmatter` rule imports it. `page.js` lists `content/routes/`
  through the check's `routeOf`, so the page and the check agree on a URL.
  The page loads `status.css` and `status.js` from beside it, never inline and
  never the site's stylesheet, so a site's `style-src 'self'` cannot blank it.
  The Sierra step runs after the sitemap and `siteSearch()`, so neither lists
  it; a site route at the address stops dev and a review build naming the file.
- `src/site/` — what a visitor's page loads, as islands a preset places, exported
  as `@frontierjs/site-kit/site/<Name>.mesa`. `search.js` fetches the index once
  on first open and answers whole-word `results(query)` (a fuzzy run through a
  page's text matches almost anything), the word still being typed matching a
  word's start (`FJS-D2198`), beside the `pages` the palette ranks.
  `Search.mesa` is the button, Cmd/Ctrl+K and `/` (not in a field) over
  `@frontierjs/ui`'s `CommandPalette` (`FJS-D2192`). `Toc.mesa` is the
  floating outline for a page with `toc: true`, shown after the first scroll.
  Both want `client:idle`; neither shares state with another island.
- `fetch/run.js` — `site-kit fetch <dir> <url|sitemap>`: an existing site's
  pages into `content/routes/` as Markdown, `<meta>` as front-matter, and an
  image a config's `transform` names downloaded under `content/public/`. A
  sitemap index is walked three levels, and `<image:loc>`-style extension
  entries are dropped before the page list is read. The config is a module
  whose `config` export `validateFetchConfig()` grades: an unknown key warns,
  a wrong type stops the command.
- `src/collection.js` — `collection(glob)`, exported as
  `@frontierjs/site-kit/collection`: an eager glob over a collection's `.md`
  to `[{ slug, frontmatter, Body }]`, a numeric `order:` first and then
  file-name order (code unit, as ksite's sites are named), through `byOrder`,
  which the owner's reorder sorts by too (`FJS-D1403`). The glob stays a literal in the block, because
  Sierra's prerender expands one only in a `.mesa` or `.md` it compiles; a
  glob here would reach neither it nor a pre-bundled dependency.
- `src/tel.js` — `telHref(phone)`, exported as `@frontierjs/site-kit/tel`:
  the one owner of a number as an E.164 `tel:` href, used by the prose pass
  and by a preset's blocks that link `company_phone`. The check's
  `tel-format` rule flags any other spelling on every page.
- `src/fill-href.js` — `fillHref(href, settings)`, exported as
  `@frontierjs/site-kit/fill-href`: toolbelt's `fill` for an address, with the
  braces Markdown percent-encodes and a phone through `telHref`. `config/prose.js`
  runs it on every Markdown link and image; a preset's block runs it, or `fill`
  itself, on a front-matter value.
- `src/editable.js` — `pathRefusal(path)`, `lockedKeysChanged(before,
  after)` and `changeRefusal(path, beforeText, afterText)`, the two together
  over a file's texts (null for absent), exported as `@frontierjs/site-kit/editable`: what a site's owner may
  write (`FJS-D1226`): `content/**/*.md` and photos under `content/`, an SVG included (`FJS-D2595`),
  every top-level front-matter key but `LOCKED_KEYS` (`layout`, `name`, Block's
  six look keys, read off `block-look.js`). `formOf(source)` is a file as an
  owner's form, with `bodyLine` the file line its body starts on and each
  key's `line`; `applyEdit(source, { body, values })` writes one, replacing
  only the named keys' lines and refusing a result that reads back with any
  other key changed (`FJS-D1249`), or a body holding more code than the old
  one — a `<script>`, a `{…}`, a tag with its attributes — or a `javascript:`
  link (`FJS-D1250`), because a build runs a body's script. `{ field: { line,
  old, next } }` is the other edit: the words of the one value written on that
  line, at any depth, refused when they are no longer `old` (`FJS-D1231`). A
  value gains no code its old value lacked (`FJS-D1508`). `{ entry: { line, act } }` moves,
  copies or removes the list item written on that line, line spans cut and
  pasted then read back (`FJS-D1404`, `FJS-D1405`), and `formOf` lists every
  entry. `arrangeCollection(files, { path, act })` is the same four acts on a
  file under `content/collections/<name>/`, answered as the files to write:
  a move writes `order:` on each item whose place is new (`FJS-D1403`), a copy
  is the file whole beside it. `photoOf(value)` is a front-matter value naming
  one of the site's photos, `/x` being `content/public/x`;
  `applyPhoto(source, { key, alt, src? })` writes its new address with the
  words as `?text=` (`FJS-D1406`), and `photoName` names an upload. Basecamp's
  save, arrange and photo and the grade of a model's diff all call it.
- `src/editor/` + `config/editor.js` — the owner's Edit button on a draft's
  preview (`FJS-D1225`, `FJS-D1358`), built only by `build --preview` with
  `SITE_EDITOR` (basecamp's page for the draft, set by Outpost). Emitted as
  `assets/fjs-editor.js` because Sierra's prune keeps only chunks a page names
  under `assets/`, and with `build.minify` stated, since Sierra skips minifying
  a bundle it expects no page to reach. Each page loads it through
  `document.bodyEnd`. `handoff.js` is the PKCE sign-in (`FJS-D1357`), in a popup that hands its code back to the opener, with a redirect when the popup is blocked; the key is in `localStorage`, one sign-in for every tab of the preview (`FJS-D2128`).
  Signed in, a click on the page is a pick: `pick.js` turns the clicked
  element's `data-fjs-loc` into a field. On a `.md` the draft lists,
  `Inline.mesa` lays a textarea over the element and saves its words as
  `drafts.save`'s `text` edit (line, old words, new). A value a block reads off
  a loaded `.md` is stamped with its own line (Mesa records it), so it lands
  the same way and saves as `applyEdit`'s `field`; words basecamp cannot
  place alone open `Field.mesa`, Phase 1's form, at that line with the reason.
  A click on a link is a pick too, so Cmd/Ctrl+K opens ui's `CommandPalette`,
  portaled into the editor's root (`FJS-D2197`): the draft's route files as
  pages to go to, named by this page's menu link to each (`palette.js`), the
  visitor's search results, every file to edit and the bar's actions. While the
  owner is signed in `<html data-fjs-editing>` is up and the visitor's
  `Search.mesa` hands its key and button to it (`FJS-D2191`).
  A template's stamp shows a passing note; a click on it lists the editable files. `live.js` shows what is typed
  on the page before the save, words only (`FJS-D1399`): a leaf showing the old
  words of a changed block or value takes the new ones, and new words with
  markup wait for the rebuild; a raw-HTML line whose tags held is compared on
  the one run of words that changed, and lands in an element holding child
  elements when exactly one of its direct text nodes shows the old words
  (`wordsIn`: that node's text is replaced, the children stay). After a save the bar polls `drafts.list`
  until `live.js`'s `rebuildOf` says the preview has built that commit
  (`FJS-4270`). Then, when that save left something waiting (`saveNeedsReload`:
  `show`'s waiting count from Inline or the form, or a save nothing of which
  showed: code saved whole, an arrangement, a photo), and when Ask's preview has
  built past a change this page could not show all of, `reload.js` reloads the page once by itself if the
  owner is idle (no unsaved form or inline edit, nothing typed in Ask, no ask
  running), after a second saying so; otherwise the note or Reload button
  stays. sessionStorage holds `fjs-editor:reloaded` (`<draft>@<commit>`, never
  removed, so one reload per rebuilt commit) and `fjs-editor:restore` (whether
  Ask was open and picking was on, removed by the first read).
  A server whose `drafts.files` answers `code` (Mojo's components, `.mesa`
  under `content/`) gets them as code: `Field.mesa` shows a `read` of
  `kind: 'code'` as one unwrapped monospace box saved whole, with an info mark;
  a refused click-to-edit on one offers "Open the code" at that line; the
  palette and Ask's diff badge them. Basecamp answers no `code`, and none of
  this shows there. The form also arranges lists, its entries and
  the file's place in its collection, through `drafts.arrange`, held still
  while words are unsaved. A photo key is a picker and its words, not a text
  box: `photo.js` shrinks the file to 2560 px before `drafts.photo`, which
  re-encodes it anyway (`FJS-D1408`); an SVG goes as it is, and basecamp commits
  it byte for byte only when `src/svg.js`'s `svgRefusal` finds nothing in it
  that can run (`FJS-D2595`). `Ask.mesa` is a change across the draft
  in the owner's words (`FJS-D1242`), sent with the page it was typed on, whose
  files basecamp puts in the prompt whole (`FJS-D2126`): `drafts.ask` commits what passes the
  grade at once (`FJS-D2120`), and the panel swaps its lines onto the page
  through `live.js`'s `hunkChanges`, then polls `drafts.asked` until the
  preview has built past the head the ask read (`FJS-D2121`). Undo is one
  revert. The editor renders in a shadow root on
  an `<fjs-editor>` host carrying its own copy of `@frontierjs/css`, so a site's
  stylesheet never reaches it (`FJS-4269`); a lookup of its own elements goes
  through its root, never `document`. The host and everything inside carry
  `data-fjs-editor-ui`, which is how a click on it is not taken for a pick.
- `server/` — the server half of the owner's editor, which an app installs and
  runs itself (`FJS-D2597`, `FJS-D2598`), exported as
  `@frontierjs/site-kit/server`. TypeScript, alone in this package
  (`FJS-D2602`). A site's build must never import it (`test/boundary.mjs`). Mojo runs on it;
  basecamp still runs its own copy, so a fix here is owed there until it moves
  (`IDEAS/site-kit-server.md` Phase 3).
  - `plugin.ts` is `siteDrafts(options)`, the Junction plugin: the drafts
    service, its four jobs, and `/drafts` at the origin, where the editor posts
    whatever the app's `apiPrefix`. `engine.ts` holds the options and the types
    an app fills in, `Builder` and `AskFor` among them, and the one build a
    preview and a publish both run. It waits for the address to serve the commit
    (`await-address.ts`), so a builder never does.
  - `sites.ts` is `Sites`, the contract an app implements over its own rows.
    Every service method starts at `Sites.open`; nothing here reads an app's tables.
    So the methods are graded VISITOR, anyone signed in, and a caller `open`
    answers for needs no other standing in the app. `cloudflare` is a function,
    asked once a build: every call an editor makes reads the site, and Basecamp
    has to ask Cloudflare for the account.
  - `site-models.ts` is `siteModels()`, `Sites` over the two models `db/site.lite`
    ships (`./schema.lite`, copied into an app by `fli site-kit:install`). A site
    is read and a release queued on the caller's own client; what a run reports
    is written as the system. The gates ship at administrator. Mojo runs one per
    client file and lowers them; a column renamed here is a migration there.
  - `drafts.ts` is the service, `jobs.ts` the queued runs, `previews.ts`,
    `publish.ts` and `ask.ts` the work of each, `editable.ts` the files an owner
    may change with `components` on or off.
  - `schedules.ts` is `Schedules`, the app's rows for a draft that goes live at a
    time, and the run once one is due. The app owns the clock and calls
    `publishScheduled`. The approved `head` moves with a publisher's own save
    (`draftMoved` in `jobs.ts`) and with nobody else's, and is read again at the
    merge. A save calls `draftMoved`; a rebuild of the same version calls
    `queuePreview`, or it would approve an editor's work. `inTurn` is one release
    decision at a time per site, and does not nest.
  - `posts.ts` is a new post from the site's `content/settings/post.md`, and the
    `date` a post is given when it is scheduled or published.
  - `publish.ts` settles a release its process died in, on the job's next
    attempt: nothing uploaded before `Build and deploy`, and from there the live
    address says. It never builds again.
  - `checkout.ts` is `siteCheckout({ dir, env })`, the git core: drafts as
    branches, saves, merge, revert, an ask's copy. `repository.ts` is the
    address, the login and the one place a token is bound to an origin.
  - `cloudflare.ts` is an entry of its own, so an app that does not check a
    pasted token installs no conduit.
  - `docker/` is an entry of its own: `dockerBox({ name })` answers the
    `builder` and the ask box an app with a docker daemon passes in. `image.ts`
    builds the two images, tagged by the hash of `build-box/` and `ask-box/`, so
    an edit there is a new image. `client.ts` owns every call to docker.
    **Files are streamed into volumes, never bind-mounted**, so one box
    serves an app in a container and a rootless daemon. A volume mount needs
    `nocopy`, or docker hands an empty one back to root. `name` prefixes every
    image, network, volume and container, so two apps on one daemon take two.
  - **The editor on a preview is older than this folder**: a site carries the
    site-kit it was built with, so a method the editor calls keeps accepting the
    last released editor's arguments. `test/server/released-editor/` proves it.
  - **An ask is `runToolLoop` over a map** (`FJS-D2657`): `ask.ts` reads the
    draft's text into a map, `ask-tools.ts` is the two tools that change it, and
    what changed is written back, graded and committed. The app hands over a
    `Stream`, so no key is in reach. `writeRefusal` is the one rule for what an
    ask may leave behind; a tool refuses by it and `gradeAsk` checks again.
    Tests script Claude through `test/server/claude.ts`.
  - **Nothing in the suite tells whether an ask's edits are good.** A change to
    the words in `ask-prompt.ts`, the tools or the model owes the hand-run asks
    (`IDEAS/ask-on-the-api.md` 2.5).
- `screens/` — the two pages an app mounts over `server/`, exported as
  `@frontierjs/site-kit/screens/<Name>.mesa`: `SiteScreen` (a site's status,
  drafts, publish, history) and `EditorSignIn` (where the preview's Edit opens).
  `words.js` is every sentence that depends on who is reading. No app's name
  goes in here: `team` is passed, and `technical` is off by default, so a client
  is never shown a builder's word. `STOPPED` is keyed by the step names in
  `server/publish.ts`. The page reads `drafts.site` first, which runs no git, so a repository
  that is down still gets its title and tabs. A `data-*` attribute here is what
  Mojo's `verify:website` finds the page by.
- `src/block-look.js` — the one owner of what a look word may be and where its
  class lands, imported by both `Block.mesa` and `config/dividers.js`.
- `config/shell.js` — `siteShell({ html, entry })`, the kit's own pair or a
  preset's `shell`. Serves `index.html` for a site whose root has none: a dev
  middleware for HTML requests, and a `load` of the root's `index.html` id in the
  build, so it emits as `dist/index.html`, the file the prerender reads. Also
  resolves `virtual:site-kit/styles` to the site's `content/settings/site.css`
  (empty without one); the entry imports it after `@frontierjs/css`, so it
  reaches every prerendered page as a main-build stylesheet.
- `index.html`, `src/main.js` — the dev shell and the dev entry. The entry is
  `/@site-kit/main.js`: a package name in a script `src` 404s in dev, and an
  inline module script needs an `index.html` on disk.
- `src/layouts/Block.mesa` — what `layout: Block` names (FJS-D654), exported
  as `@frontierjs/site-kit/layouts/Block.mesa`. The element follows position:
  a Band with a `.container` at the top, an `<article>` nested (inside another
  Block, known through `$context`, or stated `nested`), an `<a>` with
  a `url`, the stated `tag` otherwise. Six typed keys, each checked against
  `@frontierjs/css/vocabulary.json` at render, so the list of good values is
  css's, never a copy (FJS-D823); `classes:` is refused. A consumer that runs
  without css's reset must clip `overflow-x` on the root, because a Band
  outside any container is viewport-wide and a classic scrollbar makes that
  wider than the page.
- `src/blocks/` — content blocks, one `.mesa` each, exported as
  `@frontierjs/site-kit/blocks/<Name>.mesa`.
  - `Marquee.mesa` — a row sliding sideways forever, CSS only so a static page
    needs no script. The slot renders twice; the second copy is `aria-hidden`.
  - `LiteVideo.mesa` — a YouTube poster that becomes the player on a click, over
    ui's `display/LiteVideo.mesa`. **An interactive block is this shape**: the
    component is ui's, and the block is one line that forwards `$attributes` and
    states `client:visible`, so a page or a preset places it as plain markup.
    The island is ui's component, so the block itself ships no script. An
    island's name is global to the site (Sierra keeps the first), so a second
    component called `LiteVideo` marked `client:*` would not mount.
  - `ImageCompare.mesa` — two pictures and a divider to drag, over ui's
    `display/ImageCompare.mesa`, the same shape as `LiteVideo.mesa`.
- `test/blocks.mjs` — every block and layout compiles to parseable JS, plus
  each one's render assertions. Renders pass `tmpDir: test/`, because Mesa
  otherwise writes its temp module inside mesa's own package, where
  `@frontierjs/css` does not resolve.
- `test/lite-video.mjs` — a built page in Chrome: the prerendered poster, the
  click, the dialog. Every request that leaves the page is answered by the
  test. An interactive block's proof is copied from here.
- `test/image-compare.mjs` — a built page in Chrome: the prerendered pictures,
  the drag, the keys.
- `test/preset.mjs` — a named preset is loaded, or `siteKit()` refuses by name;
  dev serves its `public/` and steps aside for the site's.
- `test/content.mjs` — `collection()`, the settings module and its refusals,
  and the owner's form, field, entry and collection edits.
  `test/content-build.mjs` is a real `site-kit build` that binds a setting
  bare, lists a collection and reads a nested menu, through the prerender,
  and ships a preset's `public/` beneath the site's, and serves
  `content/settings/_redirects` beside a route's `redirect:` through serveSite.
- `test/editor.mjs` — the editor's `.mesa` files compile, `live.js` swaps on a
  happy-dom page (words beside a child element, two matches waiting), and
  `reload.js`'s idle and once-per-commit rules. `bun`, for happy-dom.
- `test/screens.mjs` — the two screens compile, ship and name no app, and their
  words cover every step a release can stop at. Mojo's `verify:website` draws them.
- `test/dialect.mjs` — the dialect through Mesa's `compileMd`, and the check
  called by hand. `test/words-build.mjs` runs `site-kit build` on a site it
  writes under `test/`, which is the only proof Sierra calls the check.
- `test/check.mjs` — a site written and built under `test/`: each kit group
  fires on the defect planted for it, a preset rule runs with the settings
  and flags, one replaces `headings` by id, a throwing one is `check-crashed`,
  the command exits 1 and `--json` parses. `bun`, for `Bun.YAML`.
- `test/images.mjs` — the image step over a `dist/` it draws, with the real
  `Bun.Image`, so `bun test/images.mjs` and never `node`.
- `src/shots.js` — `site-kit shots <dir> [--accept]` (`FJS-2265`): the built
  site in Chrome over `@frontierjs/mesa/drive` at 390/768/960/1024/1280/1536,
  every page. `--accept` saves PNGs to `<dir>/.site-kit/shots/before/`
  (gitignored; nothing is committed as a baseline); a plain run compares bytes
  by hash and writes both PNGs of a difference to `.site-kit/shots/diff/`,
  exit 1. `test/shots.mjs` proves a #F0F4F8 → white stripe is seen.
- `test/server/` — `bun test`: the git core over a real remote, a login against
  a real authenticated server, `siteModels()` under row tenancy, and the drafts service with real auth, a real
  queue and a `Sites` held in memory. `test/server/docker/` runs real containers
  on a stand-in for `wrangler`, and skips, saying so, without docker
  (`FRONTIER_CI_REQUIRE_DOCKER` makes that a failure). A change to the box is
  also run with `DOCKER_HOST` at a rootless daemon (`docker:dind-rootless`). What an app decides is proven in the app:
  Mojo's `api/test/drafts.test.ts` and `ask.test.ts`, and its `verify:edit`.
- `test/server/released-editor/` — the last released editor in a real Chrome
  against today's server, over `siteModels()`: every call it makes, proven in
  the repository. `editor.js.gz` is its bundle, built from the release's git tag
  with the Junction client it shipped with; `editor.json` names the version.
  After a release that changed `src/editor/` or Junction's client the test fails until
  `bun test/server/released-editor/freeze.mjs` is run. Without Chrome it skips
  (`FRONTIER_CI_REQUIRE_CHROME` makes that a failure). A failure here is a server
  that broke sites already built: fix the server, never the bundle.
- `test/boundary.mjs` — a site builds, release and preview, against a copy of
  this package with no `server/`, no `screens/` and none of the peers only they use.
- `test/fetch.mjs` — `site-kit fetch` against a site it serves: a sitemap
  index, the image swap and download, `--prefix`/`--strip`, and a bad config
  refused.

## Proving a change

`bun run test` here for the blocks, then `website/`'s own `bun run test` — the build and the verify drive over the site
that consumes it. A change to the preset seam is proved by ksite as well:
`bun run build` in `fjs-prototypes/ksite`, graded with
`baseline/playwright.port.config.ts`. Those baselines use Playwright's
default color threshold, which passes a page whose light stripe went white,
so a change to what a block emits also needs an exact pixel diff of the
build before against the build after: `site-kit build <dir> && site-kit
shots <dir> --accept` before the change, `build` and `shots <dir>` after. A linked workspace never puts a file
under `node_modules/`, so a defect that only a published engine has
(`FJS-1552`, `FJS-2842`) shows only from a registry install:
`bun run proof:upgrade` in `fjs-prototypes/ksite` publishes site-kit, ksite
and the four framework peers to a local registry, builds each client from
`content/` alone, then proves a bump reaches it (`FJS-D988`). Moving this
package breaks every `link:` consumer until `bun link` is run here again.
