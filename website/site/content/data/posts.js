// site/content/data/posts.js — the entries of a folder of posts, read off the files.
//
// A post is a `.mesa` or `.md` page in content/routes/<folder>/ and its frontmatter is the
// one place its title, date and summary are written. A list kept here as well
// would be a second copy, and the index would drift the first time a title
// changed in one and not the other.

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFrontmatter } from '@frontierjs/toolbelt/frontmatter'

const ROUTES = join(dirname(fileURLToPath(import.meta.url)), '..', 'routes')

const LONG = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' })

/** Newest first. A post with no `date` is a draft and is not listed. */
export async function loadPosts(folder) {
  const dir = join(ROUTES, folder)
  const files = (await readdir(dir))
    .filter((f) => /\.(mesa|md)$/.test(f) && f !== 'index.mesa' && !f.startsWith('_') && !f.startsWith('['))
  const posts = await Promise.all(files.map(async (f) => {
    const { frontmatter: fm } = parseFrontmatter(await readFile(join(dir, f), 'utf8'))
    return {
      slug:  f.replace(/\.(mesa|md)$/, ''),
      title: fm.title?.replace(/ — (The journey|FrontierJS updates)$/, '') ?? f,
      date:  fm.date ?? null,
      when:  fm.date ? LONG.format(new Date(fm.date + 'T00:00:00Z')) : null,
      summary: fm.description ?? '',
    }
  }))
  return posts.filter((p) => p.date).sort((a, b) => b.date.localeCompare(a.date))
}
