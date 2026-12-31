// server/posts.ts — a new post, started from the site's own template.
//
// The site says it has posts by holding `content/settings/post.md`: an ordinary
// markdown file, read from the site's branch, whose `folder:` names where a
// post goes and is not part of one. The rest is the post's starting text.
//
// A post's `date` is when it went live, so it is written when that is known: at
// `schedule` with the chosen time, at `publish` with now. Only a post the draft
// adds is dated; one that is already live keeps the date it has.

import { format } from '@frontierjs/toolbelt/datetime'
import { parseFrontmatter } from '@frontierjs/toolbelt/frontmatter'
import { slug as slugOf } from '@frontierjs/toolbelt/inflect'
import { applyEdit, pathRefusal, postFrom } from '../src/editable.js'
import { pageAddress } from '../src/editor/palette.js'
import type { Author, FileChange } from './checkout.ts'
import type { Engine } from './engine.ts'
import type { SystemSite } from './sites.ts'

export const POST_TEMPLATE = 'content/settings/post.md'

/** A post's date as its file holds it: the wall clock in `timeZone`. */
export const postDate = (at: number | string, timeZone: string): string => format(at, 'YYYY-MM-DD hh:mm:ss', { timeZone })

/** The folder the template names, or why it names none. */
function folderOf(template: string): string | { refused: string } {
  let folder: unknown
  try {
    folder = parseFrontmatter(template).frontmatter.folder
  } catch (err) {
    return { refused: `${POST_TEMPLATE} does not read, so a developer fixes it first: ${(err as Error).message}` }
  }
  const at = typeof folder === 'string' ? folder.replace(/\/+$/, '') : ''
  if (!at) return { refused: `${POST_TEMPLATE} names no folder for a new post — a developer adds one` }
  const refused = pathRefusal(`${at}/post.md`)
  return refused ? { refused: `${POST_TEMPLATE} names a folder a post cannot go in: ${refused}` } : at
}

/** The site's template and its folder, or null where the site has none a post can start from. */
async function templateOf(engine: Engine, site: SystemSite, maxAgeMs = 0): Promise<{ text: string, folder: string | { refused: string } } | null> {
  const text = await engine.core.readSiteFile(site, POST_TEMPLATE, { maxAgeMs })
  return text === null ? null : { text, folder: folderOf(text) }
}

export interface NewPost {
  folder: string
  /** The address a post's slug follows, `/` or `/blog/`; null where a post has no page of its own. */
  under: string | null
}

/** Where the site's new posts go, or null where it offers none. */
export async function newPostOf(engine: Engine, site: SystemSite, maxAgeMs: number): Promise<NewPost | null> {
  const folder = (await templateOf(engine, site, maxAgeMs))?.folder
  return typeof folder === 'string' ? { folder, under: pageAddress(`${folder}/index.md`) } : null
}

export interface PostFile { path: string, text: string, address: string | null, slug: string }

/** The file a post titled `title` starts as, or why it cannot. */
export async function startPost(engine: Engine, site: SystemSite, title: string, date: string): Promise<PostFile | { refused: string }> {
  const template = await templateOf(engine, site)
  if (!template) return { refused: 'This website has no template for a new post — a developer adds one' }
  if (typeof template.folder !== 'string') return template.folder
  const slug = slugOf(title, { max: 80 })
  if (!slug) return { refused: 'A post is titled with at least one letter or number' }
  const path = `${template.folder}/${slug}.md`
  const refused = pathRefusal(path)
  if (refused) return { refused }
  const post = postFrom(template.text, { title, date })
  return 'refused' in post ? post : { path, text: post.text, address: pageAddress(path), slug }
}

/**
 * Date each post the draft adds, as one commit on `head`, and answer the
 * draft's head after it: `head` itself where nothing changed. A draft that has
 * moved past `head` is refused.
 */
export async function stampPosts(engine: Engine, site: SystemSite, draft: string, head: string, date: string, author: Author): Promise<string> {
  const { core } = engine
  const folder = (await templateOf(engine, site))?.folder
  if (typeof folder !== 'string') return head
  const files: FileChange[] = []
  for (const { path, blob, text } of await core.addedUnder(site, draft, folder)) {
    let held: Record<string, unknown>
    // One that does not read fails the build, in words better than these.
    try { held = parseFrontmatter(text).frontmatter } catch { continue }
    if (!Object.hasOwn(held, 'date') || held.date === date) continue
    const edit = applyEdit(text, { values: { date } })
    if ('refused' in edit) engine.log.warn(`${path} keeps the date it has: ${edit.refused}`, { site: site.id, draft })
    else files.push({ path, blob, text: edit.text })
  }
  if (!files.length) return head
  return (await core.saveDraftFiles(site, draft, { files, message: 'Date the post', head }, author)).commit
}
