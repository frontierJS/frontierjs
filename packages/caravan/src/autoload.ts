// src/autoload.ts
// Scans a directory for *.job.ts files and registers their default exports.
// An app hands it its root: a job sits in its domain folder, found by its suffix
// rather than by the folder it is in (`FJS-D1141`).
// Mirrors Junction's autoloadServices pattern exactly.
//
// A job in `jobs/` is NAMED BY ITS FILE, and the loader stamps the name onto
// a definition that states none. A stated `name:` that disagrees with the file
// is refused here rather than registered: the symptom otherwise is a handler
// answering to `send-emial` while every dispatch says `send-email`, and a job
// that silently never runs is the worst failure this package has.
//
// Two things the file name cannot say, and both are handled here rather than by
// bending the rule above. A job name is commonly NAMESPACED with a colon
// (`deployment:run`), and a colon is not a legal filename character on Windows
// — so `deployment-run.job.ts` is accepted for it, since a dash is the only
// thing a colon can become on the way to a file. And the scan is recursive
// while the name is the BASENAME, so two files in different subdirectories can
// claim one name; that is refused by naming both files, because the registry is
// a map and the loser would simply stop existing.

import type { JobDefinition, JobRegistrar } from './types.ts'

const JOB_SUFFIX = /\.job\.(ts|js)$/

/** Where a definition takes the name its file gives it. A symbol, so no job
 *  declaration can state it and nothing but the loader can set it. */
export const JOB_STAMP = Symbol.for('frontierjs.caravan.stamp')

/** The loader's half of the file-name rule: a definition that states no name is
 *  named by its file. A name it states is left to the check below. */
function stampJobName(def: JobDefinition, name: string): void {
  ;(def as unknown as Record<symbol, (n: string) => void>)[JOB_STAMP]?.(name)
}

/** The name a job file declares by existing: `jobs/send-email.job.ts` → `send-email`. */
export function jobNameFromFile(path: string): string {
  const base = path.split('/').pop() ?? path
  return base.replace(JOB_SUFFIX, '')
}

/** The file name a job name asks for. Only `:` is translated — every other
 *  character a name may hold is one a file may hold too. */
export function fileNameForJob(name: string): string {
  return name.replaceAll(':', '-')
}

/**
 * Every job file under `dir`, as paths relative to it, skipping node_modules
 * and dot names.
 *
 * A walk rather than one glob scan. The scan throws on the first folder it
 * cannot open, so a database volume mounted 0700 under the app root took every
 * other folder's jobs with it. A folder that cannot be read is that folder's
 * problem, as a file that cannot be loaded is that file's: named, and stepped
 * over. Only `dir` itself throws, and the caller reads that as no jobs.
 */
async function findJobFiles(dir: string, sub = ''): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  const found: string[] = []
  for (const e of await readdir(sub ? `${dir}/${sub}` : dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const path = sub ? `${sub}/${e.name}` : e.name
    if (e.isFile() && JOB_SUFFIX.test(e.name)) found.push(path)
    if (!e.isDirectory()) continue
    try {
      found.push(...await findJobFiles(dir, path))
    } catch (err) {
      console.error(`[Caravan] Could not read ${path}/, so any job file under it is not registered:`, err)
    }
  }
  return found
}

/**
 * Autoload all *.job.ts (or *.job.js) files from a directory.
 * Each file must export a default created by defineJob(), named for the file.
 *
 * @example
 * // jobs/send-email.job.ts
 * export default defineJob({
 *   queue: 'email',
 *   maxAttempts: 5,
 *   handler: async (ctx) => { await mailer.send(ctx.data) },
 * })
 */
export async function autoloadJobs(
  rawDir: string,
  caravan: JobRegistrar,
): Promise<string[]> {
  const loaded: string[] = []

  /** name → the file that claimed it, for the duplicate refusal below. */
  const claimed = new Map<string, string>()

  // `dir` must outlive the try — the loop below builds absolute paths from it.
  let dir: string
  let entries: string[]
  try {
    const { resolve } = await import('node:path')
    dir = resolve(process.cwd(), rawDir)
    entries = await findJobFiles(dir)
  } catch {
    // Directory doesn't exist or isn't readable — silent skip
    return loaded
  }

  for (const entry of entries) {
    const fullPath = `${dir}/${entry}`

    // Only the import is guarded. A file that cannot be loaded is one file's
    // problem; a file that loads and declares the wrong name is a defect the
    // app must not start with, so the check below throws past this.
    let mod: { default?: unknown }
    try {
      mod = await import(fullPath)
    } catch (err) {
      console.error(`[Caravan] Failed to load ${entry}:`, err)
      continue
    }

    const def = mod.default as JobDefinition | undefined

    if (!def || typeof def !== 'object' || def.__caravanJob !== true) {
      console.warn(`[Caravan] ${entry}: default export is not a defineJob() result — skipped`)
      continue
    }

    const expected = jobNameFromFile(entry)
    stampJobName(def, expected)
    if (def.name !== expected && fileNameForJob(def.name) !== expected) {
      throw new Error(
        `[Caravan] ${entry}: defineJob({ name: '${def.name}' }) does not match the file name. ` +
        `A job is named by its file, so this would register '${def.name}' ` +
        `while every dispatch naming '${expected}' waits for a handler that never arrives. ` +
        `Rename the file to '${fileNameForJob(def.name)}.job.ts', or the job to '${expected}'.`
      )
    }

    const first = claimed.get(def.name)
    if (first) {
      throw new Error(
        `[Caravan] ${entry}: '${def.name}' is already registered by ${first}. ` +
        `The scan is recursive and a job is named by its BASENAME, so two files in ` +
        `different directories claim one name and the registry keeps only the last. ` +
        `Rename one of them.`
      )
    }
    claimed.set(def.name, entry)

    // The DEFINITION, not its keys re-listed. `handle()` already reads every
    // field off a definition, and restating them here made this the third
    // whitelist a job file's declaration had to pass — so a `timeout` written in
    // a job file was accepted by `defineJob`, dropped here, and reported as
    // having no bound. A key added to `JobDefinition` now reaches the registry
    // without anyone remembering this line exists.
    caravan.handle(def)

    loaded.push(def.name)
  }

  return loaded
}
