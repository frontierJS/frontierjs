/**
 * build/mesa-check.js — compile `.mesa` files without building, for a gate.
 *
 * `fli check` runs this over every surface and every tracked `.mesa` an app
 * ships outside one (`FJS-D2520`). Without it the UI realm had no
 * grader short of `vite build`: an unclosed `{#if}` or a RULE 7 watch passed
 * rules, lint, typecheck and tests, and failed at the first deploy (`FJS-1228`).
 *
 * The source goes through `prepareForCompile`, the preparation both builds use
 * (`FJS-1491`), so a file is judged as the build would judge it. Auto-imports are not
 * applied: Mesa compiles an undefined name without complaint, so they change
 * no verdict here.
 *
 * The compile is 'strict', as the plugin's is, and a reactivity hint or a
 * reactivity warning fails the file: the dev server prints it and a read that
 * renders once is no better for having been printed (`FJS-3173`). They come
 * back apart from the compile errors, from the compiler's named lists and
 * never by a message's wording, so a gate can excuse a stale read kept on
 * purpose without excusing a file that does not compile (`FJS-D2520`).
 *
 * A compile with no errors is not a module that loads (Invariant 15), so the
 * output is parsed too — with the acorn the resolved compiler depends on.
 * `{@const t = { w, h }}` compiled clean to a memo `vite build` stopped on,
 * and this gate passed it (`FJS-2489`).
 *
 * @module sierra/check
 */

import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { pathToFileURL } from 'url'
import { findMesaFile, prepareForCompile } from './mesa-plugin.js'

/**
 * @param {string[]} files — absolute paths
 * @param {{ root?: string }} [opts] — where `@frontierjs/mesa` resolves from
 * @returns {Promise<{ file: string, errors: string[], reactivity: string[] }[]>}
 *   one entry per file that fails; a clean file is absent. `errors` holds the
 *   compile errors and an emitted module that does not parse; `reactivity`
 *   holds `analysis.reactivityHints` and `analysis.reactivityWarnings`
 */
export async function checkMesaFiles(files, { root = process.cwd() } = {}) {
  const path = findMesaFile('compiler.js', root)
  if (!path) throw new Error(`[Sierra] Could not find the @frontierjs/mesa compiler from ${root}`)
  const compiler = await import(pathToFileURL(path).href)
  const acorn = createRequire(path)('acorn')

  const failed = []
  for (const file of files) {
    const content = prepareForCompile(readFileSync(file, 'utf8'), file)
    if (content === null) continue
    try {
      const ctx = await compiler.compileSource(content, { filename: file, externalReactivityHints: 'strict' })
      const errors = (ctx.analysis?.errors ?? []).map(String)
      const reactivity = [...(ctx.analysis?.reactivityHints ?? []), ...(ctx.analysis?.reactivityWarnings ?? [])].map(String)
      if (!errors.length) {
        try {
          acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
        } catch (err) {
          errors.push(`compiled clean but the emitted JavaScript does not parse: ${err.message}`)
        }
      }
      if (errors.length || reactivity.length) failed.push({ file, errors, reactivity })
    } catch (err) {
      failed.push({ file, errors: [err.message], reactivity: [] })
    }
  }
  return failed
}
