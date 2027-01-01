# @frontierjs/site-kit

The engine a markdown-authored marketing site takes as a dependency: its blocks,
layouts, themes and build. The site that depends on it is its `content/` folder
and nothing else, so upgrading a site is a version bump rather than a copy
(`FJS-D33`).

**Publishable, not yet released.** frontierjs.com is its first consumer,
and the Kobami client template (`fjs-prototypes/ksite`) extends it with a
cleaning-company preset over the same engine.

A site is its `content/` folder: `site-kit dev site`, `site-kit build site`,
`site-kit serve site`. `site-kit build site --binary` then compiles `site/dist`
and its server into one executable at `site/bin/site` (`./site/bin/site --port 8080`).
`site-kit deploy site` ships the last build to a Cloudflare Worker named for
`siteUrl`. A review link is `site-kit build site --preview` (every element
stamped with its source location, every path `noindex`), then `site-kit deploy
site --preview [name]`, which uploads it as a version of the same Worker at
`<branch>-<worker>.<account>.workers.dev` without deploying it. A plain deploy
refuses a preview build. The shell, the dev entry and the build config live
here. `content/settings/site.js` is the site's Sierra config, and
`content/settings/site.md` is its settings. Blocks are exported as
`@frontierjs/site-kit/blocks/<Name>.mesa`: `Marquee`, a row sliding sideways,
`ImageCompare`, two pictures with a divider to drag, and `LiteVideo`, a YouTube
video as its poster, whose player loads on the click:

```md
<script>import LiteVideo from '@frontierjs/site-kit/blocks/LiteVideo.mesa'</script>

<LiteVideo url="https://youtu.be/mNQveggx4GM" title="Meet the owner" />
```

```md
<script>import ImageCompare from '@frontierjs/site-kit/blocks/ImageCompare.mesa'</script>

<ImageCompare before="/media/before.jpg" after="/media/after.jpg" />
```

`ImageCompare` fills its container. A container sized by its content (a centered
grid or flex item) has no width until the lazy pictures load, so the comparison
is empty and the page jumps as it scrolls into view. Give that container a
width, such as `width: 100%`.

The review link, and `site-kit dev`, also carry `/site-status/`: every page of
the site with its build progress, filterable by status and searchable, each
linked to itself and to the same path on `siteUrl`. A route's front-matter
feeds it through two keys, `buildoutStatus` (Completed, Started, New, Blocked,
Redirected, 404 or N/A) and `buildoutNotes`. A plain build has no such page.

A content block names its wrapper with `layout: Block`, and site-kit ships
`Block`. A top-level block renders as a Band (`<section class="band">` holding
a `.container`), a nested one as an `<article>`, and one with a `url` as an
`<a>`. Its look is six front-matter keys, each a word `@frontierjs/css` ships:

```md
---
layout: Block
name: Solution
template: split      # a Layout helper: stack, cluster, center, split, grid
tone: muted          # primary, secondary, muted, info, success, warning, danger
treatment: outlined  # raised, outlined, ghost, glass, bordered
density: roomy       # dense, roomy
align: center        # start, center, end
background: /media/team.jpg   # a photo under the Band's scrim
---
```

A value css does not ship stops the build, naming the key and the choices.
`classes:` stops it too. A look these keys cannot state, such as one that
changes at a breakpoint, goes in the site's own stylesheet under the block's
`name`, or under `[data-block="our-mission"]`, which is the block's file name
(`OurMission.md`) and tells apart two files that share a layout.

A site can name a **preset**, a package that adds blocks, layouts, stylesheets
and build plugins: `export default { preset: '@kobami/ksite' }` in
`content/settings/site.js`. The package exports `./preset`, a function of the
site returning `{ sierra, plugins, shell, rules }`. A preset that does not load stops
the build by name. A `public/` directory at the preset's package root ships
beneath the site's own folders, so its fonts and images keep their URLs
(`/theme/fonts/…`); a file the site's `public/` also has is the site's.

A site sends three folders to the root of `dist/`, all fixed by site-kit, with
no `site.js` key (`FJS-D2466`). `content/public/` is served at `/`: a favicon, a
verification file, a site-only script. `content/media/` is served at `/media/`:
`images/`, `fonts/`, `files/`, and `icon/` when a legacy site has one. From
`content/settings/`, `robots.txt`, `llms.txt`, `_redirects` and `_headers` go to
`/`. Two sources writing one path stop the build, naming both files; a site's
file replacing its preset's is the one exception. `content/public/media/`, and a
`robots.txt`, `llms.txt`, `_redirects` or `_headers` in `content/public/`, are
refused with a pointer to the folder that owns them.

A site's own redirects are `content/settings/_redirects`, one `FROM TO [STATUS]`
per line, the format Cloudflare and Netlify read. The build merges them with
every route's `redirect:` into `dist/_redirects`, and one path sent two places
stops it. A `_redirects` or `_headers` in a preset's `public/` stops the build
by name (`FJS-D961`).

`site-kit check site` says what is broken or unfinished before a site ships,
and where: `file:line` for content, the page path for built output. It reads
`content/` (an unknown `<Tag>` or `layout:`, a `{merge_field}` no setting
holds, a divider with no blank line above, front-matter that is not YAML,
`robots.txt`, the redirects) and `dist/` when there is one (the sitemap,
canonicals, titles, descriptions, headings, `og:image`, every internal link
and image, and the JSON-LD against schema.org). It exits 1 on an error;
warnings and notes never block. `--source` skips the build, `--live` reads the
deployed site at its `siteUrl`, `--only schema` runs one group or rule,
`--json` is for scripts, and `--all` lists every location. A preset's `rules`
run beside the kit's, and one with a kit rule's id replaces it (`FJS-D962`);
any other `--flag` reaches those rules (`@kobami/ksite` reads `--launch`).

`site-kit fetch site https://example.com/sitemap.xml` starts a site from one
that exists: each page's HTML becomes a Markdown route under
`content/routes/`, its `<meta>` the front-matter. The target is a page, a
sitemap URL (an index is walked) or a local sitemap file. `--select main`
scopes what is converted, `--prefix blog` and `--strip /posts` move where a
page lands, `--limit`, `--delay`, `--retry` and `--dry` pace and preview a
run, and `--config fetch.config.js` takes the rest:

```js fragment
export const config = {
  sitemap: 'https://example.com/sitemap.xml',
  excludeList: [],               // exact URLs; exclude runs first, then
  includeList: [],               // include, when it is not empty
  select: 'main',
  frontmatter: {
    layout: 'Page',              // written into every page
    // _meta: { include: { title: 'og:title', description: 'og:description' } },
  },
  image: {                       // each <img> in the selection
    transform: (image) => {      // { src, resolvedSrc, alt, width, height }
      const source = '/media/' + image.resolvedSrc.split('/').pop().split('?')[0]
      return { component: `<Image src="${source}" alt="${image.alt}" />`, source, url: image.resolvedSrc }
    },                           // downloaded to content/media/ for a /media/ source, else content/public/
  },
  cleanup: [{ find: /\n{3,}/g, replace: '\n\n' }],   // on the Markdown body
}
```

An unknown key warns and a wrong type stops the command; a page that fails
is named and skipped, and the command exits 1.

Analytics is Sierra's `analytics` key in the same file — `analytics: {
provider: 'plausible', domain: 'example.com' }` — and the build puts the
vendor's tag in every page's `<head>`.

**A route** is a Markdown file under `content/routes/`, and its path is its
URL: `about.md` and `about/index.md` are both `/about/`. A folder named in
parentheses groups files without adding to the URL, so a site with many
top-level pages can still sort them:

```
content/routes/
  index.md                    /
  (company)/about.md          /about/
  (services)/roofing.md       /roofing/
  (services)/_module.mesa     the layout for (services) pages only
```

Two files that reach one URL, from different groups or not, stop the build.

**What a search result says** is a page's own when its front-matter has
`seo_title` (in place of `title`, which stays the heading) or `seo_description`
(in place of `description`). `seo_titleAll` replaces the suffix the site puts
after every title, and `seo_titleAll: ''` drops it. All three fill a
`{company_name}` from the settings, and in a `_module.md` they apply to its whole
folder. They reach the built page; `site-kit dev` shows the plain `title`.

**Settings** are `content/settings/site.md`'s front-matter, and every key is a
name a page uses bare: `company_name: Acme` makes `{company_name}` in prose
read *Acme*, and `[Call us](tel:{company_phone})` a link that dials. In a
page's own front-matter a `{key}` is plain text, unless the block that reads it
calls `fill` from `@frontierjs/toolbelt/fill`, or `fillHref` from
`@frontierjs/site-kit/fill-href` for an address. A key that is not a JavaScript name stops the build by name. In
`vite dev` an edited value shows on reload; a key added or removed needs the
server restarted, and the log says so. A block reads the whole object as
`import { frontmatter as settings } from '@content/settings/site.md'`.
`@content` is the site's `content/` folder wherever the block renders, so a
menu is `@content/menus/main-menu.md` the same way.

**A collection** is a folder of Markdown under `content/collections/`, one
item per file. A block lists one with an eager glob it writes itself, because
the glob has to be a literal in the `.mesa` file for the prerender to expand it:

```js fragment
import { collection } from '@frontierjs/site-kit/collection'
const reviews = collection(import.meta.glob('/content/collections/reviews/*.md', { eager: true }))
// [{ slug: '1-stacy', frontmatter: { rating: 5, … }, Body }, …] in file-name order
```

Items come in file-name order by code unit, so `9-grant.md` comes before
`91-alison.md`. A folder that does not exist is an empty list.

## Letting an app edit its sites

`@frontierjs/site-kit/server` is the half of the on-page editor an app runs. A
site never imports it. The app is a Junction app with `caravan`, `auth` and
`conduit-anthropic` installed, and it names its sites, where they build and who is told:

```ts fragment
import { siteDrafts } from '@frontierjs/site-kit/server'

const drafts = siteDrafts({
  sites,                          // which sites exist, who may edit them, their releases
  dir: '/data/sites',             // clones, and the state of each draft
  env,                            // the app's declared environment, kept out of git's
  publicUrl: 'https://app.example',
  builder: async ({ site, commit, preview, exportTree }) => { /* build it, upload it, answer its url */ },
})

app.configure(caravan())
app.configure(drafts)
```

**Which sites, and who may edit them.** `fli site-kit:install` appends two
models, `Site` and `Deployment`, to the app's `db/schema.lite`, and
`siteModels()` is `sites` over them. The app says who is asking:

```ts fragment
import { siteModels } from '@frontierjs/site-kit/server'

const sites = siteModels({
  db: () => db,
  caller: async (me) => {
    const principal = await principalOf(me)   // yours: `me` is an id alone when a preview signs in
    return { db: db.$setAuth(principal), roleOf: () => principal.isAdmin ? 'publish' : null }
  },
})
siteDrafts({ sites, observers: { previewed: sites.recordPreview }, /* … */ })
```

- A site is read on the caller's own client, so the app's gates and policies decide who sees it. `roleOf` adds `edit`, `publish` or null.
- The gates ship at administrator. To let a client in, lower them and add the `@@allow` naming that client's rows, together: the drift check compares columns, not access, so test it.
- Under row tenancy, add the tenant column to `Site` alone. `Deployment` is scoped through its site.
- The two tokens are `@secret`: pass `encryptionKey` to `createClient`.
- `githubToken` is an organization's token, for a github.com site with none of its own. `heldAt(id)` is where the app keeps a repository it holds itself.
- An app whose sites are rows of its own writes `Sites` itself instead (`server/sites.ts`).

**The two pages.** The editor links to them at fixed addresses, so an app
mounts them there:

```mesa fragment
---
title: Website
---
<!-- web/src/routes/sites/[site]/index.mesa -->
<script>
  import { page } from '@frontierjs/sierra/router'
  import SiteScreen from '@frontierjs/site-kit/screens/SiteScreen.mesa'

  $: page.params.site
</script>

<SiteScreen site={page.params.site} team="Acme" />
```

`/sites/<id>/edit/` is the same with `EditorSignIn.mesa`, and `reset: true` in
the front-matter, because it opens in a small window.

- `team` is who a client asks for help: "someone at Acme". It is required.
- `technical` on `SiteScreen` shows git, hosting and build output, and the button that records a first release. It is off unless the app says who that is.
- What is written inside `<SiteScreen>` is drawn under the title: the app's own tabs.
- `EditorSignIn` sends a signed-out person to `login`, `/login/` unless stated, with `?next=`. The app's sign-in page has to go there afterwards.

**The rest:**

- **A preview writes from its own origin.** Put `drafts.isPreviewOrigin(origin)` in the app's `cors.origins`.
- **A photo is one request.** Set `http.maxBodySize` to 10 MB; the default refuses it.
- **Asking Claude for a change.** `ask` answers where a site's asks are sent, a stream bound to an Anthropic target in the app's conduit, or why there is none. Without it an ask is refused in words:

  ```ts fragment
  import { anthropicTarget, bindStream } from '@frontierjs/conduit-anthropic'

  app.configure(conduit({ targets: [anthropicTarget()], credentials: createStaticResolver({ ANTHROPIC_API_KEY: key }) }))
  siteDrafts({ ask: () => key ? bindStream(app.conduit) : { refused: 'Ask is not set up yet' }, /* … */ })
  ```

  An ask runs in the API process on Claude Opus 5.6. It reads and changes the draft's text in memory and has no disk, shell or network. The key is an API key, billed per use: a Claude Code login may not be spent for a client. One ask is stopped at $2 or ten minutes; a change of words is about 7 cents and a new form about 60.
- **Building in docker.** `@frontierjs/site-kit/server/docker` is a `builder` over a docker daemon, a rootless one included:

  ```ts fragment
  import { dockerBox } from '@frontierjs/site-kit/server/docker'

  const box = dockerBox({ name: 'myapp' })
  siteDrafts({ builder: box.builder, /* … */ })
  ```

  The machine running the app needs `docker` and `tar`. The box builds its image the first time it needs it, and again when a new site-kit changes it, which takes a minute or two and the daemon's network.

  A build's install and upload reach whatever the network `myapp-build` reaches. Close it to the server's own private addresses with a firewall.
- **Publishing at a time.** `schedules` is where the app keeps them (`Schedules`, in `server/schedules.ts`), and the app owns the clock: at `publishAt` it marks one due and, once that is committed, calls the plugin. Without `schedules`, `schedule` is refused in words and nothing else changes.

  ```ts fragment
  const drafts = siteDrafts({ schedules, observers: { published, scheduleHeld, scheduleFailed }, /* … */ })
  await drafts.publishScheduled(app, schedule.id)   // twice publishes once
  ```

  Only the approved version goes live. An edit by somebody who may publish is approved as it is saved; one by an editor holds the schedule until it is scheduled again. Whoever scheduled it is asked for the `publish` role again when it runs. `Releases.queue` is then called with `as`, their id, since there is no signed-in caller; `siteModels()` hands it to `caller`.
- **New posts.** A site that holds `content/settings/post.md` offers them: a markdown file whose `folder:` says where a post goes, and whose other keys and text a post starts with. A `date` in it is filled in, and set again to when the post goes live.
- **A publish cut off by a restart** settles itself on the job's next attempt: the live address is asked for the commit in `site-build.txt`, so a builder that uploads none reads as failed.
- The types in `server/sites.ts`, `server/schedules.ts` and `server/engine.ts` say what each part must answer.
