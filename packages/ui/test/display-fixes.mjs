/*
 * display-fixes.mjs
 * FJS-2610: the display components' small defects that a server render can
 * see -- a page past the last or typed as a string, and a breadcrumb limit of
 * one.
 *
 * Run: node test/display-fixes.mjs
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderComponent } from '../../mesa/src/render-component.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function render(file, data) {
  const out = await renderComponent(readFileSync(join(ROOT, file), 'utf8'), {
    data, cwd: ROOT, filename: file, styleTag: false,
    tmpDir: join(ROOT, 'components', '.mesa-tmp'),
  })
  return out.html
}

let failed = 0
const check = (ok, label) => { if (!ok) { console.error(`✗ ${label}`); failed++ } }
const PAGINATION = 'components/display/Pagination.mesa'

// Past the last page: 30 items at 25 a page is two pages, and page 9 is page 2.
{
  const html = await render(PAGINATION, { page: 9, total: 30, perPage: 25 })
  check(html.includes('Showing 26–30 of 30'), `a page past the end reads as the last page's range: ${html.match(/Showing[^<]*/)?.[0]}`)
  check(/aria-current="page"[^>]*>\s*2\s*</.test(html) || /aria-label="Page 2"[^>]*aria-current="page"/.test(html), 'and marks the last page current')
  const prev = html.match(/<button[^>]*aria-label="Previous page"[^>]*>/)?.[0] ?? ''
  check(!/disabled/.test(prev), 'so Previous is live')
}

// A page off a URL or an <input> is a string, and '3' + 1 is '31'.
{
  const html = await render(PAGINATION, { page: '3', total: 200, perPage: 20, compact: true })
  check(html.includes('Page 3 of 10'), `a string page reads as its number: ${html.match(/Page [^<]*/)?.[0]}`)
  check(html.includes('Showing 41–60 of 200'), `and so does its range: ${html.match(/Showing[^<]*/)?.[0]}`)
}

// maxItems of one is the current page alone, not every crumb.
{
  const items = [{ label: 'Home', href: '/' }, { label: 'Settings', href: '/s' }, { label: 'Keys' }]
  const html = await render('components/display/Breadcrumbs.mesa', { items, maxItems: 1 })
  check((html.match(/<li/g) ?? []).length === 1 && html.includes('Keys') && !html.includes('Home'),
    `maxItems={1} shows only the current page: ${(html.match(/<li/g) ?? []).length} crumbs`)
}

// The title and the body are two blocks: css reads a <strong> beside bare text as
// emphasis, so a body not wrapped would pull the title onto its first line.
for (const file of ['components/feedback/Alert.mesa', 'components/display/Callout.mesa']) {
  const html = await render(file, { title: 'Save failed' })
  check(/<strong[^>]*>Save failed<\/strong>\s*(<!--.*?-->\s*)*<div/.test(html), `${file} puts a block after its title: ${html.slice(-300)}`)
}

// FJS-2120: a size writes a type-scale rung, never a literal rem -- a theme that
// rescales --text-* has to reach a sized control. The rung is a .text-* class,
// never an inline font-size, which no caller's class could override.
{
  const SIZED = [
    ['components/forms/Button.mesa',   ['xs', 'sm', 'lg']],
    ['components/display/Badge.mesa',  ['xs', 'md']],
    ['components/display/Pill.mesa',   ['xs', 'md']],
    ['components/display/Kbd.mesa',     ['xs', 'md']],
    ['components/display/Mono.mesa',   ['xs', 'md']],
  ]
  for (const [file, sizes] of SIZED) {
    for (const size of sizes) {
      const html = await render(file, { size })
      const cls  = html.match(/class="([^"]*)"/)?.[1] ?? ''
      const rung = cls.split(/\s+/).some(c => /^text-(2xs|xs|sm|md|lg|xl)$/.test(c))
      check(rung && !/font-size/.test(html),
        `${file} size=${size} reads the type scale: ${html.slice(0, 80)}`)
    }
    // FJS-D1782: two rungs in one class list tie, and the larger wins.
    const html = await render(file, { size: sizes[0], $class: 'text-xl' })
    const cls  = (html.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/)
    check(cls.includes('text-xl') && !cls.some(c => /^text-(2xs|xs|sm|md|lg)$/.test(c)),
      `${file} size=${sizes[0]} class="text-xl" keeps only the caller's rung: ${html.slice(0, 80)}`)
  }
}

// FJS-3233: a hue that is the data reaches a Slider as --data-accent, the one
// custom property name Invariant 13 lets carry a raw color; the tone is the fallback.
{
  const file = 'components/forms/Slider.mesa'
  const out = await renderComponent(readFileSync(join(ROOT, file), 'utf8'), {
    data: {}, cwd: ROOT, filename: file, styleTag: false,
    tmpDir: join(ROOT, 'components', '.mesa-tmp'),
  })
  const accent = (out.css ?? '').match(/--slider-accent:\s*([^;]*);/)?.[1] ?? ''
  check(/^var\(--data-accent,\s*var\(--bg-mix,/.test(accent), `--slider-accent reads --data-accent before the tone: ${accent}`)
}

// FJS-3402: a Table that sorts its own rows holds no schema, so a column the
// schema declares nocase is told to it; unstated, a column is BINARY.
{
  const host = (attrs) => `<script>
  import Table from './display/Table.mesa'
  const columns = [{ name: 'name', label: 'Name', sortable: true }]
  const rows = [{ name: 'BNI' }, { name: 'Bing' }, { name: 'apple' }]
</script>
<Table {columns} {rows} orderBy="name" ${attrs}>
  {#snippet row(r)}<tr><td class="n">{r.name}</td></tr>{/snippet}
</Table>`
  const names = async (attrs) => {
    const out = await renderComponent(host(attrs), {
      data: {}, cwd: ROOT, filename: 'components/Host.mesa', styleTag: false,
      tmpDir: join(ROOT, 'components', '.mesa-tmp'),
    })
    return [...out.html.matchAll(/<td class="n[^"]*">([^<]*)</g)].map(m => m[1]).join(',')
  }
  const nocase = await names(`collations={{ name: 'nocase' }}`)
  check(nocase === 'apple,Bing,BNI', `a column stated nocase sorts apple, Bing, BNI: ${nocase}`)
  const binary = await names('')
  check(binary === 'BNI,Bing,apple', `an unstated column stays BINARY: ${binary}`)
}

// FJS-3603: initials come from the words of a name, not its whitespace runs; the
// image names the person only where the avatar stands alone; a stored color
// is --data-accent, which the fill reads before the tone.
{
  const AVATAR = 'components/display/Avatar.mesa'
  const initialsOf = async (name) => (await render(AVATAR, { name })).match(/<span class="(?:[^"]* )?avatar[ "][^>]*>\s*([^<\s]*)\s*</)?.[1]
  check(await initialsOf('Smith & Sons') === 'SS', `"Smith & Sons" draws SS: ${await initialsOf('Smith & Sons')}`)
  check(await initialsOf('acme.com') === 'AC', `"acme.com" draws AC: ${await initialsOf('acme.com')}`)
  check(await initialsOf('Dana Ortiz') === 'DO', `"Dana Ortiz" still draws DO: ${await initialsOf('Dana Ortiz')}`)
  const img = (data) => render(AVATAR, { src: '/u/12.jpg', name: 'Dana Ortiz', ...data })
  const beside = await img({})
  check(/alt=""/.test(beside), `an image beside a printed name has an empty alt: ${beside.slice(0, 160)}`)
  check(/decoding="async"/.test(beside) && /width="\d+"/.test(beside) && /height="\d+"/.test(beside),
    `the image carries width, height and decoding: ${beside.slice(0, 160)}`)
  check(/alt="Dana Ortiz"/.test(await img({ standalone: true })), 'a standalone image keeps the name as its alt')
  const css =readFileSync(join(ROOT, '../css/src/components/avatar.css'), 'utf8')
  check(/--tone-fill:\s*var\(--data-accent,/.test(css), 'the avatar fill reads --data-accent before the tone')
}

// FJS-3609: a StatCard draws a trend line from `spark` and tints its icon chip
// with the card's tone.
{
  const host = (attrs) => `<script>
  import StatCard from './display/StatCard.mesa'
</script>
<StatCard label="MRR" value="$12" ${attrs}>
  {#snippet icon()}<svg class="glyph"></svg>{/snippet}
</StatCard>`
  const html = async (attrs) => (await renderComponent(host(attrs), {
    data: {}, cwd: ROOT, filename: 'components/Host.mesa', styleTag: false,
    tmpDir: join(ROOT, 'components', '.mesa-tmp'),
  })).html
  const plain = await html('')
  check(!plain.includes('fjs-sparkline'), 'a StatCard without spark draws no trend line')
  const sparked = await html('spark={[1, 4, 2, 8]} tone="danger"')
  check(/<svg[^>]*class="[^"]*fjs-sparkline[^"]*danger/.test(sparked), `spark draws a Sparkline in the card's tone: ${sparked.slice(0, 300)}`)
  check(/aria-hidden="true"/.test(sparked.match(/<svg[^>]*fjs-sparkline[^>]*>/)?.[0] ?? ''), 'and the trend line is decorative')
  check(/class="[^"]*fjs-tile-icon[^"]*danger/.test(sparked), `the icon chip takes the card's tone: ${sparked.match(/<div[^>]*fjs-tile-icon[^>]*>/)?.[0]}`)
  check(!/fjs-tile-icon[^"]*text-muted/.test(sparked), 'and is no longer text-muted')
}

console.log(failed ? `${failed} display-fixes case(s) failed` : 'display-fixes cases hold')
if (failed) process.exit(1)
