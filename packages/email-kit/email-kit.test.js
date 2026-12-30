/**
 * email-kit.test.js
 *
 * Run from the email-kit package root:
 *   npx vitest run
 *
 * Requires @frontierjs/mesa to be installed (peer dep).
 * In the monorepo, run from the workspace root where both packages are present.
 */

import { describe, it, expect } from 'vitest'
import path from 'path'
import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'

const __dirname  = path.dirname(fileURLToPath(import.meta.url))
const COMPONENTS = path.join(__dirname, 'components')
const TEMPLATES  = path.join(__dirname, 'templates')

// Resolve mesa render-component relative to mesa package
// In real usage this comes from @frontierjs/mesa/render-component
async function getRender() {
  // Try peer dep first, fall back to sibling package in monorepo layout
  for (const candidate of [
    '@frontierjs/mesa/render-component',
    '../mesa/render-component.js',
  ]) {
    try {
      const mod = await import(candidate)
      return { renderComponent: mod.renderComponent, renderFile: mod.renderFile }
    } catch { continue }
  }
  throw new Error('Cannot resolve @frontierjs/mesa — install it as a peer dependency')
}

const render = await getRender()

// The kit's own renderer, not mesa's — it is what expands the MSO placeholders.
const { renderEmailFile: renderKit } = await import('./render.js')

const renderEmail     = (source, data = {}) =>
  render.renderComponent(source, { cwd: COMPONENTS, target: 'email', data })

const renderEmailFile = (file, data = {}) =>
  render.renderFile(path.join(COMPONENTS, file), { cwd: COMPONENTS, target: 'email', data })

// ── render.js API ─────────────────────────────────────────────────────────────

describe('@frontierjs/email-kit render API', () => {
  it('renderEmail renders from source string', async () => {
    const { renderEmail: re } = await import('./render.js')
    const result = await re(
      `<script>import Section from './Section.mesa'
import Row from './Row.mesa'
import Column from './Column.mesa'
export let name = ''</script>
<Section><Row><Column><p>Hello {name}</p></Column></Row></Section>`,
      { data: { name: 'World' }, cwd: COMPONENTS }
    )
    expect(result.html).toContain('<!DOCTYPE html>')
    expect(result.html).toContain('Hello World')
    expect(result.text).toContain('Hello World')
  })

  it('renderEmailFile renders from disk', async () => {
    const { renderEmailFile: ref } = await import('./render.js')
    const result = await ref(path.join(TEMPLATES, 'WelcomeEmail.mesa'), {
      cwd: COMPONENTS,
      data: { firstName: 'Alice', planName: 'Pro', amount: '$49', nextBilling: 'May 1', dashboardUrl: 'http://x', reviewerName: 'Sarah' }
    })
    expect(result.html).toContain('<!DOCTYPE html>')
    expect(result.html).toContain('Alice')
    expect(result.subject).toBe('Welcome to the platform!')
  })
})

// ── WelcomeEmail template ─────────────────────────────────────────────────────

describe('WelcomeEmail template', () => {
  let result

  it('renders without error', async () => {
    result = await render.renderFile(path.join(TEMPLATES, 'WelcomeEmail.mesa'), {
      cwd: COMPONENTS,
      target: 'email',
      data: { firstName: 'Alice', planName: 'Pro', amount: '$49.00',
              nextBilling: 'May 1, 2025', dashboardUrl: 'https://app.example.com',
              reviewerName: 'Sarah K.' }
    })
    expect(result).toBeDefined()
    expect(result.html.length).toBeGreaterThan(3000)
  })

  it('produces a full HTML document', () => {
    expect(result.html).toContain('<!DOCTYPE html>')
    expect(result.html).toContain('xmlns:v=')
    expect(result.html).toContain('[if mso]')
  })

  it('extracts subject from <script module>', () => {
    expect(result.subject).toBe('Welcome to the platform!')
  })

  it('@media in head only', () => {
    const head = result.html.match(/<head[\s\S]*?<\/head>/)?.[0] ?? ''
    const body = result.html.replace(/<head[\s\S]*?<\/head>/, '')
    expect(head).toContain('@media')
    expect(body).not.toContain('@media')
  })

  it('CSS inlined into style attributes, no bare style in body', () => {
    expect(result.html).toContain('style=')
    const body = result.html.replace(/<head[\s\S]*?<\/head>/, '')
    expect(body).not.toContain('<style>')
  })

  it('renders prop data', () => {
    expect(result.html).toContain('Alice')
    expect(result.html).toContain('Pro')
    expect(result.html).toContain('$49.00')
  })

  it('renders SVG stars and review', () => {
    expect(result.html).toContain('<svg')
    expect(result.html).toContain('Sarah K')
  })

  it('renders footer', () => {
    expect(result.html).toContain('Unsubscribe')
  })

  it('produces plain-text fallback', () => {
    expect(result.text?.length).toBeGreaterThan(50)
  })
})

// ── Individual components ─────────────────────────────────────────────────────

describe('Email components', () => {
  it('the base sheet reaches slotted content', async () => {
    const { renderComponent } = await getRender()
    const { html } = await renderComponent(
      `<script>import Email from './Email.mesa'</script><Email><h1>Hi</h1><a class="email-btn" href="#">Go</a></Email>`,
      { filename: path.join(COMPONENTS, 'Slotted.mesa'), target: 'email' })
    expect(html.match(/<h1[^>]*>Hi/)[0]).toContain('font-size:30px')
    expect(html.match(/<a[^>]*>Go/)[0]).toContain('padding:12px 24px')
    expect(html).toMatch(/@media[^{]*\{\s*\.email-container/)
  })

  it('Button: VML + anchor', async () => {
    // Through the KIT renderer, not mesa's renderComponent — the VML lives in
    // a placeholder attribute until expandMsoPlaceholders() splices it back,
    // which is what keeps it out of the DOM that would mangle it.
    const r = await renderKit('components/Button.mesa', {
      cwd: __dirname,
      data: { href: 'https://example.com', text: 'Click', bgcolor: '#9fc612' },
    })
    expect(r.html).toContain('https://example.com')
    expect(r.html).toContain('v:roundrect')
    expect(r.html).toContain('background-color:#9fc612')
  })

  it('Button: rendering through raw renderComponent leaves the placeholder', async () => {
    // Documenting the trade-off rather than hiding it. Bypassing the kit's
    // renderer drops the Outlook fallback — silently, which is why it is
    // pinned. Use renderEmail/renderEmailFile from '@frontierjs/email-kit/render'.
    const r = await renderEmailFile('Button.mesa', { href: 'https://example.com', text: 'Click' })
    expect(r.html).toContain('data-mso')
    expect(r.html).not.toContain('v:roundrect')
  })

  it('Stars: correct filled/empty count', async () => {
    const r = await renderEmailFile('Stars.mesa', { count: 4, total: 5, color: '#f59e0b', empty: '#ddd' })
    expect((r.html.match(/fill="#f59e0b"/g) ?? []).length).toBe(4)
    expect((r.html.match(/fill="#ddd"/g) ?? []).length).toBe(1)
  })

  it('Avatar: SVG with initial', async () => {
    const r = await renderEmailFile('Avatar.mesa', { name: 'Alice Johnson', bgcolor: '#9fc612' })
    expect(r.html).toContain('<svg')
    expect(r.html).toContain('>A<')
  })

  it('Card: heading and border', async () => {
    const r = await renderEmailFile('Card.mesa', { heading: 'Order Summary' })
    expect(r.html).toContain('Order Summary')
    expect(r.html).toContain('border:')
  })

  it('DataTable: columns and rows', async () => {
    const r = await renderEmailFile('DataTable.mesa', {
      columns: [{ key: 'name', label: 'Item' }, { key: 'price', label: 'Price', align: 'right' }],
      rows: [{ name: 'Lawn mowing', price: '$85.00' }]
    })
    expect(r.html).toContain('Lawn mowing')
    expect(r.html).toContain('$85.00')
    expect(r.html).toContain('Item')
  })

  it('Contact: hides empty fields', async () => {
    const r = await renderEmailFile('Contact.mesa', { name: 'Bob', email: '', phone: '', url: '' })
    expect(r.html).toContain('Bob')
    expect(r.html).not.toContain('mailto:')
  })

  it('Address: map link', async () => {
    const r = await renderEmailFile('Address.mesa', { line1: '123 Main St', city: 'Phoenix', state: 'AZ', zip: '85001' })
    expect(r.html).toContain('123 Main St')
    expect(r.html).toContain('maps.google.com')
  })

  it('Divider: no <hr>', async () => {
    const r = await renderEmailFile('Divider.mesa', { color: '#ccc' })
    expect(r.html).toContain('background-color:#ccc')
    expect(r.html).not.toContain('<hr')
  })

  it('Spacer: correct height, zero font-size', async () => {
    const r = await renderEmailFile('Spacer.mesa', { height: 32 })
    expect(r.html).toContain('32px')
    expect(r.html).toContain('font-size:0')
  })

  it('KeyValue: label, value, bold', async () => {
    const r = await renderEmailFile('KeyValue.mesa', { label: 'Status', value: 'Active', bold: true })
    expect(r.html).toContain('Status')
    expect(r.html).toContain('Active')
    expect(r.html).toContain('font-weight:700')
  })

  it('Footer: unsubscribe and privacy links', async () => {
    const r = await renderEmailFile('Footer.mesa', {
      company: 'ACME', unsubscribe: 'https://x.com/unsub', privacy: 'https://x.com/privacy'
    })
    expect(r.html).toContain('ACME')
    expect(r.html).toContain('Unsubscribe')
    expect(r.html).toContain('Privacy Policy')
  })

  it('Image: src, alt, width, fluid', async () => {
    const r = await renderEmailFile('Image.mesa', { src: 'https://x.com/img.jpg', alt: 'Hero', width: 600 })
    expect(r.html).toContain('https://x.com/img.jpg')
    expect(r.html).toContain('alt="Hero"')
    expect(r.html).toContain('width:600px')
  })

  it('Image: hides when display=false', async () => {
    const r = await renderEmailFile('Image.mesa', { src: 'https://x.com/img.jpg', display: false })
    expect(r.html).not.toContain('<img')
  })
})

// ── The Outlook fallback survives the DOM ─────────────────────────────────────
//
// A bulletproof button is two branches of one conditional comment: VML that
// only Outlook sees, and an <a> that only everything else sees. Both have to
// come out the other side of a render intact, and until 2026-08-03 neither
// did — happy-dom, which the static renderer runs in, ends a conditional
// comment early for several shapes of tag inside it, so `<!--[if mso]>`
// serialized as `<!--[if mso]-->`. The comment closed, and the VML after it
// became live markup on every client.
//
// The failure is silent: the HTML stays well-formed, so nothing complains —
// every recipient just sees the button twice.

describe('MSO conditional comments', () => {
  const button = () => renderKit('components/Button.mesa', {
    cwd: __dirname,
    data: { href: 'https://x.test/go', text: 'CLICK ME' },
  })

  it('the MSO conditional comment survives the DOM', async () => {
    const { html } = await button()
    expect(html).toContain('<!--[if mso]>')
    // `<!--[if mso]-->` is the mangled form: a closed comment, VML exposed.
    expect(html).not.toContain('<!--[if mso]-->')
  })

  it('keeps the VML element namespaced rather than split into an attribute', async () => {
    const { html } = await button()
    expect(html).toContain('<v:roundrect')
    expect(html).not.toContain('<v :roundrect')
    expect(html).not.toContain('<w :anchorlock')
  })

  it('keeps the downlevel-revealed branch, which is the real anchor', async () => {
    const { html } = await button()
    expect(html).toContain('<!--[if !mso]><!-->')
    expect(html).toContain('<!--<![endif]-->')
    expect(html).toContain('href="https://x.test/go"')
  })

  it('leaves no placeholder behind', async () => {
    const { html } = await button()
    expect(html).not.toContain('data-mso')
  })

  it('counts the CTA once in the plain-text part, not twice', async () => {
    // The VML branch carries the same label as the anchor. It is Outlook-only
    // markup and must not reach the text alternative at all.
    const { text } = await button()
    expect((text.match(/CLICK ME/g) ?? []).length).toBe(1)
    expect(text).not.toMatch(/roundrect|anchorlock/)
  })
})

// ── The plain-text alternative ────────────────────────────────────────────────

describe('plain-text alternative', () => {
  const welcome = () => renderKit('templates/WelcomeEmail.mesa', {
    cwd: __dirname,
    data: { firstName: 'Alice', planName: 'Pro', dashboardUrl: 'https://x.test/dash' },
  })

  it('decodes numeric character references instead of printing them', async () => {
    // Preheaders are padded with `&#847;`. A fixed six-entity decode list left
    // it in the text as the literal string "&#847;".
    const { text } = await welcome()
    expect(text).not.toMatch(/&#\d+;/)
    expect(text).not.toMatch(/&#x[0-9a-f]+;/i)
  })

  it('drops the hidden preheader', async () => {
    // Its whole job is to be invisible, and its sentence repeats the opening
    // line — so in plain text it is duplication plus zero-width padding.
    const { text, html } = await welcome()
    expect(html).toContain('display:none')   // still present for the inbox preview
    expect(text.split('\n')[0]).not.toMatch(/account is ready — here/)
  })

  it('keeps link URLs', async () => {
    const { text } = await welcome()
    expect(text).toContain('https://x.test/dash')
  })

  it('does not leak stylesheet text', async () => {
    const { text } = await welcome()
    expect(text).not.toContain('@media')
    expect(text).not.toContain('!important')
  })
})

// ── every component is rendered by something ─────────────────────────────────
//
// `Header` and `Link` were in neither this file nor the `WelcomeEmail`
// template: nothing in the repo had ever rendered them, so they worked by luck
// rather than by evidence. Four more — `Heading`, `Text`, `Review`, `TwoCol` —
// were reached only through the whole-document template render, which asserts
// the document and not the component, so a break in one showed up as a byte
// count nobody checked.
//
// The list is derived from the directory rather than written out, because a
// hand-kept list is what let two components fall out of it.

import { readdirSync } from 'fs'
import { resetContentWarnings } from '@frontierjs/mesa/runtime'
import { resetSlotGuard } from './components/slot-guard.js'

const ALL = readdirSync(COMPONENTS).filter((f) => f.endsWith('.mesa')).map((f) => f.replace('.mesa', ''))

// The props each needs to render anything at all. A component absent from here
// takes none, which is itself an assertion — add the entry when you add a prop
// that is required.
const PROPS = {
  Button:  'href="https://x" text="Go"',
  Image:   'src="https://x/i.png" alt="a photo"',
  Link:    'href="https://x"',
  Address: 'line1="1 St" city="Town"',
  Avatar:  'name="Ada"',
  Stars:   'rating={4}',
  Heading: 'text="Hi"',
  KeyValue: 'label="Kay" value="Vee"',
  Contact: 'name="Ada" email="a@b.c"',
  Footer:  'unsubscribeUrl="https://x"',
}

const renderOne = (name) => renderEmail(
  `<script>import ${name} from './${name}.mesa'</script>` +
  `<${name} ${PROPS[name] ?? ''}>SLOTMARK</${name}>`)

describe('every component in the directory renders', () => {
  it('the list is the directory, and it is not empty', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(20)
    expect(ALL).toContain('Header')
    expect(ALL).toContain('Link')
  })

  for (const name of readdirSync(COMPONENTS).filter((f) => f.endsWith('.mesa')).map((f) => f.replace('.mesa', ''))) {
    it(`${name} renders markup`, async () => {
      const r = await renderOne(name)
      expect(r.html).toContain('<!DOCTYPE html>')
      const body = r.html.slice(r.html.indexOf('<body'))
      expect(body).toMatch(/<(table|td|tr|a|img|p|div|h[1-6]|span)\b/i)
    })
  }
})

// ── every conditional comment is well formed (FJS-D1376) ─────────────────────
//
// Nothing here is opened in Outlook, so this is the guard on the shape Outlook
// reads. A hidden block (`<!--[if mso]> … <![endif]-->`) is one HTML comment:
// any `-->` inside it ends it early and shows the Outlook branch to everyone.
// A revealed block (`<!--[if !mso]><!--> … <!--<![endif]-->`) is live markup
// between two comments, and closing it with the hidden form leaves the opener
// unmatched. Outlook does not nest them.

const MSO_TOKEN = /<!--\[if [^\]]+\]><!-->|<!--\[if [^\]]+\]>|<!--\[if [^\]]+\]-->|<!--<!\[endif\]-->|<!\[endif\]-->|<!--|-->/g

function lintMso(html) {
  const problems = []
  let open = null
  let plain = false
  for (const { 0: token, index } of html.matchAll(MSO_TOKEN)) {
    const at = `${token} at ${index}`
    if (plain) { if (token.endsWith('-->')) plain = false; continue }
    if (token.startsWith('<!--[if')) {
      if (token.endsWith(']-->'))    problems.push(`opener mangled into a closed comment: ${at}`)
      else if (open)                 problems.push(`nested inside ${open.token}: ${at}`)
      else open = { token, index, revealed: token.endsWith('<!-->') }
    } else if (token === '<!--<![endif]-->') {
      if (open?.revealed) open = null
      else problems.push(`${open ? 'closes a hidden block with the revealed form' : 'no block to close'}: ${at}`)
    } else if (token === '<![endif]-->') {
      if (open && !open.revealed) open = null
      else problems.push(`${open ? 'closes a revealed block with the hidden form' : 'no block to close'}: ${at}`)
    } else if (token === '-->') {
      problems.push(open && !open.revealed ? `ends the hidden block early: ${at}` : `stray: ${at}`)
    } else if (open && !open.revealed) {
      // `<!--` inside a comment is text; only a `-->` would end it.
    } else {
      plain = true
    }
  }
  if (open) problems.push(`never closed: ${open.token} at ${open.index}`)
  return problems
}

describe('every conditional comment is well formed (FJS-D1376)', () => {
  it('the lint refuses each broken shape', () => {
    expect(lintMso('<!--[if mso]>x<![endif]--><!--[if !mso]><!-->y<!--<![endif]--><!-- note -->')).toEqual([])
    expect(lintMso('<!--[if mso]>x')).toEqual([expect.stringContaining('never closed')])
    expect(lintMso('<!--[if mso]-->x<![endif]-->')[0]).toContain('mangled')
    expect(lintMso('<!--[if mso]>a --> b<![endif]-->')[0]).toContain('ends the hidden block early')
    expect(lintMso('<!--[if mso]><!--[if gte mso 9]>x<![endif]-->')[0]).toContain('nested')
    expect(lintMso('<!--[if !mso]><!-->y<![endif]-->')[0]).toContain('revealed block with the hidden form')
    expect(lintMso('<!--[if mso]>x<!--<![endif]-->')[0]).toContain('hidden block with the revealed form')
    expect(lintMso('x<![endif]-->')[0]).toContain('no block to close')
  })

  for (const name of ALL) {
    it(`${name}`, async () => {
      expect(lintMso((await renderOne(name)).html)).toEqual([])
    })
  }

  it('WelcomeEmail', async () => {
    const { html } = await renderKit('templates/WelcomeEmail.mesa', { cwd: __dirname })
    expect(lintMso(html)).toEqual([])
  })
})

// ── a component that cannot take children is named by Mesa ──────────────────
//
// Fourteen of these take children and nine cannot. Every refusal is PAIRED with
// a component that legitimately keeps its children, because a warning on
// everything would satisfy any test that only asked about the refusal.

const CANNOT = ['Address', 'Avatar', 'Button', 'Contact', 'Divider', 'Image', 'Spacer', 'Stars', 'TwoCol']
const CAN    = ['Section', 'Row', 'Column', 'Card', 'Header', 'Footer', 'Text', 'Heading', 'Link']

describe('children handed to a component that cannot render them', () => {
  // Mesa names the component and the props it declares (FJS-926, FJS-938); the
  // kit adds nothing of its own, so a drop is graded on that one message.
  const warnings = async (name) => {
    resetContentWarnings()
    const seen = []
    const real = console.warn
    console.warn = (...a) => seen.push(a.join(' '))
    try { await renderOne(name) } finally { console.warn = real }
    return seen.filter((w) => w.includes('[Mesa]'))
  }

  for (const name of CANNOT) {
    it(`${name} names itself and the props it takes`, async () => {
      const w = await warnings(name)
      expect(w.length).toBe(1)
      expect(w[0]).toContain(`<${name}>`)
      expect(w[0]).toMatch(/It takes: /)
      const src   = sources[name]
      const props = [...src.matchAll(/export let (\w+)/g)].map((m) => m[1])
      for (const n of props) expect(w[0], `${name} lists ${n}`).toContain(n)
    })
  }

  for (const name of CAN) {
    it(`${name} keeps its children and says nothing`, async () => {
      resetContentWarnings()
      const seen = []
      const real = console.warn
      console.warn = (...a) => seen.push(a.join(' '))
      let r
      try { r = await renderOne(name) } finally { console.warn = real }
      expect(seen.filter((x) => x.includes('[Mesa]'))).toEqual([])
      expect(r.html).toContain('SLOTMARK')
    })
  }

  it('warns once per component, not once per render', async () => {
    resetContentWarnings()
    const seen = []
    const real = console.warn
    console.warn = (...a) => seen.push(a.join(' '))
    try {
      await renderOne('Divider')
      await renderOne('Divider')
    } finally { console.warn = real }
    expect(seen.filter((w) => w.includes('[Mesa]')).length).toBe(1)
  })
})

const sources = Object.fromEntries(
  readdirSync(COMPONENTS)
    .filter((f) => f.endsWith('.mesa'))
    .map((f) => [f.replace('.mesa', ''), readFileSync(path.join(COMPONENTS, f), 'utf8')]),
)

// ─── values a caller supplies reach the document intact ──────────────────

describe('the Outlook fallback escapes what it carries (FJS-928)', () => {
  // The VML is built as a STRING and spliced in after render, so nothing
  // downstream escapes it. The anchor beside it always escaped correctly,
  // which is what hid this: one half of one component was safe.
  const hostile = {
    href: 'https://x.test/?a="onmouseover="alert(1)',
    text: 'Pay <![endif]--><img src=x onerror=alert(1)> now',
  }
  // The props are DECLARED in the wrapper: a bare `{href}` in a template that
  // never exported it is a ReferenceError at render, not a value from `data`.
  const src = `<script>
import Button from './Button.mesa'
export let href = ''
export let text = ''
</script>
<Button href={href} text={text} />`

  const render = async () => {
    const { renderEmail } = await import('./render.js')
    return renderEmail(src, { data: hostile, cwd: COMPONENTS })
  }

  it('a text that closes the conditional comment does not become live markup', async () => {
    const { html } = await render()
    // The `img` must not exist as an element anywhere in the document.
    expect(html).not.toMatch(/<img\s/)
    expect(html).toContain('&lt;![endif]--&gt;')
  })

  it('a hostile label adds no comment markers of its own', async () => {
    // Counted against the SAME button carrying a benign label rather than
    // against a literal: the email wrapper emits an `<!--[if mso]>` block of
    // its own in <head>, so any fixed number here would be a claim about the
    // wrapper and not about the payload.
    const { renderEmail } = await import('./render.js')
    const benign = await renderEmail(src, {
      data: { href: 'https://x.test/go', text: 'View your order' },
      cwd: COMPONENTS,
    })
    const { html } = await render()
    const count = (h, re) => h.match(re)?.length ?? 0
    expect(count(html, /<!--\[if mso\]>/g)).toBe(count(benign.html, /<!--\[if mso\]>/g))
    expect(count(html, /<!\[endif\]-->/g)).toBe(count(benign.html, /<!\[endif\]-->/g))
  })

  it('a quote in href does not break out of the VML attribute', async () => {
    const { html } = await render()
    const vml = html.slice(html.indexOf('<v:roundrect'), html.indexOf('</v:roundrect>'))
    expect(vml).toContain('&quot;onmouseover=&quot;')
    expect(vml).not.toContain('onmouseover="alert')
  })

  it('an ordinary label still renders as itself', async () => {
    const { renderEmail } = await import('./render.js')
    const { html } = await renderEmail(src, {
      data: { href: 'https://x.test/go', text: 'View your order' },
      cwd: COMPONENTS,
    })
    // The negative controls above pass against a component that escaped
    // everything into nonsense, so the legitimate case is asserted beside them.
    expect(html).toContain('>View your order</center>')
    expect(html).toContain('href="https://x.test/go"')
  })
})

describe('a name that is only whitespace (FJS-929)', () => {
  const avatar = (name) =>
    renderEmail(`<script>
import Avatar from './Avatar.mesa'
export let name = ''
</script>
<Avatar name={name} />`, { name })

  it('renders the placeholder instead of throwing', async () => {
    const { html } = await avatar('   ')
    expect(html).toContain('>?</text>')
  })

  it('an empty name is the same answer', async () => {
    expect((await avatar('')).html).toContain('>?</text>')
  })

  it('a real name still gives its initial', async () => {
    expect((await avatar('  alice  ')).html).toContain('>A</text>')
  })
})

describe('an unset optional attribute is omitted, not stringified (FJS-931)', () => {
  it('Image writes no width or height when none was given', async () => {
    const { html } = await renderEmail(
      `<script>import Image from './Image.mesa'</script>\n<Image src="/a.png" alt="a" />`)
    expect(html).not.toContain('undefined')
    expect(html).toMatch(/<img[^>]*src="\/a\.png"/)
  })

  it('Image keeps a width it was given', async () => {
    const { html } = await renderEmail(
      `<script>import Image from './Image.mesa'</script>\n<Image src="/a.png" alt="a" width={600} />`)
    expect(html).toContain('width="600"')
  })

  it('Column writes no colspan when none was given', async () => {
    const { html } = await renderEmail(
      `<script>import Column from './Column.mesa'</script>\n<Column>x</Column>`)
    expect(html).not.toContain('undefined')
  })
})

describe('Section padding survives a DOM (FJS-930)', () => {
  // Asserted through a real parse rather than against the string. The stray
  // rows were IN the rendered output for the life of the package — a `<tr>`
  // with no table ancestor is discarded by the parser, not by the renderer,
  // so a substring check agrees with the broken version.
  const section = (attr) => renderEmail(
    `<script>\nimport Section from './Section.mesa'\n</script>\n` +
    `<Section ${attr}><tr><td>BODY</td></tr></Section>`)

  const parsed = (html) => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return doc
  }

  it('the spacer rows are still there after a parse', async () => {
    const { html } = await section('padding={24}')
    const doc = parsed(html)
    const rows = [...doc.querySelectorAll('tr')]
    expect(rows.length).toBe(3)                       // spacer, body, spacer
    expect(rows[0].textContent.trim()).not.toBe('BODY')
    expect(rows[1].textContent.trim()).toBe('BODY')
    expect(doc.querySelectorAll('td[style*="height:24px"]').length).toBe(2)
  })

  it('no padding means no spacer rows', async () => {
    const doc = parsed((await section('')).html)
    expect(doc.querySelectorAll('tr').length).toBe(1)
  })

  it('a section bgcolor runs through the padding', async () => {
    const { html } = await section('padding={24} bgcolor="#f9f9f9"')
    const table = parsed(html).querySelector('table[role="presentation"]')
    expect(table.getAttribute('style')).toContain('background-color:#f9f9f9')
    expect(table.querySelectorAll('tr').length).toBe(3)
  })
})

describe('the exported component map matches the directory (FJS-933)', () => {
  // Kept as a literal in index.js rather than derived, so a bundler never has
  // to see a readdirSync — but a list of the components, written by hand beside
  // the components, is the shape that let `Header` and `Link` be rendered by
  // nothing in this repo for the life of the package.
  it('names every .mesa file and nothing else', async () => {
    const { components } = await import('./index.js')
    const onDisk = readdirSync(COMPONENTS)
      .filter((f) => f.endsWith('.mesa'))
      .map((f) => f.replace('.mesa', ''))
      .sort()
    expect(Object.keys(components).sort()).toEqual(onDisk)
  })

  it('every path it exports exists', async () => {
    const { components } = await import('./index.js')
    for (const [name, p] of Object.entries(components)) {
      expect(existsSync(p), `${name} → ${p}`).toBe(true)
    }
  })
})

// ── renderStored (FJS-2685) ───────────────────────────────────────────────────
//
// The body is a stranger's: markdown an office user stored, with merge fields
// typed by them and filled from values typed by someone else again.

describe('renderStored: a body somebody stored, rendered in a channel', () => {
  const ctx = {
    contact: { name: 'Ann', evil: '<img src=x onerror=alert(1)>', link: 'javascript:alert(1)' },
    order: { url: 'https://shop.test/o?id=7&tab=pay' },
  }
  const stored = (body, subject = 'Hi {contact.name}') => ({ subject, body })
  const run = async (body, channel = 'email', extra = {}) => {
    const { renderStored } = await import('./render.js')
    return renderStored(stored(body), ctx, { channel, ...extra })
  }

  it('email: markdown in the kit element styles, inside the Email wrapper', async () => {
    const r = await run('## Hello {contact.name}\n\nYour [order]({order.url}) is *ready*.\n\n- one\n- two')
    expect(r.html).toContain('<!DOCTYPE html>')
    expect(r.html).toMatch(/<h2 style="[^"]*padding:20px 16px[^"]*">Hello Ann<\/h2>/)
    expect(r.html).toMatch(/<p style="[^"]*padding:8px 16px/)
    expect(r.html).toContain('<li style="padding:4px 0">one</li>')
    expect(r.html).toContain('href="https://shop.test/o?id=7&amp;tab=pay"')
    expect(r.subject).toBe('Hi Ann')
    expect(r.text).toContain('Hello Ann')
    expect(r.text).not.toContain('<')
  })

  it('email: no raw HTML from the body and none from a filled value', async () => {
    const r = await run('<script>alert(1)</script>\n\n{contact.evil}')
    expect(r.html).not.toContain('<script>alert')
    expect(r.html).not.toContain('<img src=x')
    expect(r.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('email: a link a value turns into javascript: is not an anchor target', async () => {
    const r = await run('[go]({contact.link})')
    expect(r.html).not.toContain('javascript:')
  })

  it('email: a quoted expression, a literal brace and an unknown name survive markdown', async () => {
    const r = await run(`{contact.name != null ? contact.name : 'there'} \\{ {nobody.here}`)
    expect(r.html).toContain('Ann { {nobody.here}')
  })

  it('sms: the text-mode fill, markdown left as typed and nothing escaped', async () => {
    const r = await run('**Hi** {contact.name} & <co>', 'sms')
    expect(r).toEqual({ subject: 'Hi Ann', text: '**Hi** Ann & <co>' })
  })

  it('page: a fragment, with a named slot for a registered live widget', async () => {
    const r = await run('# Review\n\n{slot.EstimateReview}\n\nThanks {contact.name}', 'page', { slots: ['EstimateReview'] })
    expect(r.html).toContain('<h1>Review</h1>')
    expect(r.html).toContain('<div data-slot="EstimateReview"></div>')
    expect(r.html).not.toContain('<p><div')
    expect(r.html).not.toContain('<!DOCTYPE')
    expect(r.slots).toEqual(['EstimateReview'])
  })

  it('page: a slot nobody registered stays as written', async () => {
    const r = await run('{slot.Other}', 'page', { slots: ['EstimateReview'] })
    expect(r.html).toContain('{slot.Other}')
    expect(r.slots).toEqual([])
  })

  it('refuses a channel it does not know', async () => {
    await expect(run('x', 'fax')).rejects.toThrow(/channel/)
  })
})

// ─── a row component inside a Column says so (FJS-1665) ──────────────────
//
// Every component but Email, Section, Column and Link renders a <tr>. Column renders a
// <td>, so a row handed to one is parsed out of the cell and everything after it
// runs the client's full width. The server render has already moved the rows by
// the time a string check could look, so the component says it while it still
// knows its parent. A Section or Card inside the Column opens a table again, and
// a row in THAT is fine.

describe('a row component inside a Column (FJS-1665, FJS-3452)', () => {
  const ROWS = {
    Heading: 'text="Hi"', Text: '', KeyValue: 'label="K" value="V"', Image: 'src="https://x/i.png" alt="a"',
    DataTable: 'columns={[{ key: "a", label: "A" }]} rows={[{ a: 1 }]}',
    Card: 'heading="C"', Button: 'text="Go" href="https://x"', Divider: '', Spacer: '', Stars: '', Avatar: 'name="Ada"',
    Review: 'name="Ada"', Header: '', Footer: '', TwoCol: '', Row: '', Address: '', Contact: 'name="Ada"',
  }

  const warnings = async (inner) => {
    resetSlotGuard()
    const seen = []
    const real = console.warn
    console.warn = (...a) => seen.push(a.join(' '))
    try {
      await renderEmail(
        `<script>import Section from './Section.mesa'; import Card from './Card.mesa'; import Row from './Row.mesa'; import Column from './Column.mesa'; ` +
        `import Heading from './Heading.mesa'; import Text from './Text.mesa'; import KeyValue from './KeyValue.mesa'; import Image from './Image.mesa'; import DataTable from './DataTable.mesa'; ` +
        `import Button from './Button.mesa'; import Divider from './Divider.mesa'; import Spacer from './Spacer.mesa'; import Stars from './Stars.mesa'; import Avatar from './Avatar.mesa'; ` +
        `import Review from './Review.mesa'; import Header from './Header.mesa'; import Footer from './Footer.mesa'; import TwoCol from './TwoCol.mesa'; import Address from './Address.mesa'; import Contact from './Contact.mesa'</script>` +
        inner)
    } finally { console.warn = real }
    return seen.filter((w) => w.includes('[email-kit]'))
  }

  for (const [name, props] of Object.entries(ROWS)) {
    it(`${name} in a Column names itself and where it belongs`, async () => {
      const w = await warnings(`<Section><Row><Column><${name} ${props} /></Column></Row></Section>`)
      expect(w.length).toBe(1)
      expect(w[0]).toContain(`<${name}>`)
      expect(w[0]).toContain('<Column>')
      expect(w[0]).toMatch(/<Section>|<Card>/)
    })

    it(`${name} directly in a Section says nothing`, async () => {
      expect(await warnings(`<Section><${name} ${props} /></Section>`)).toEqual([])
    })

    it(`${name} in a Section inside a Column says nothing`, async () => {
      expect(await warnings(`<Section><Row><Column><Section><${name} ${props} /></Section></Column></Row></Section>`)).toEqual([])
    })

    if (name !== 'Card') it(`${name} in a Card inside a Column says nothing`, async () => {
      const w = await warnings(`<Section><Row><Column><Section><Card heading="C"><${name} ${props} /></Card></Section></Column></Row></Section>`)
      expect(w).toEqual([])
    })
  }
})

// ─── a shipped template renders without a warning ────────────────────────────
//
// A template is what a consumer copies, so a warning it trips is copied with
// it — WelcomeEmail put its review Card inside a Column and logged on every
// render while every other test here stayed green (FJS-4492).

describe('every shipped template renders without a warning', () => {
  const templates = readdirSync(TEMPLATES).filter((f) => f.endsWith('.mesa'))

  for (const file of templates) {
    it(file, async () => {
      resetSlotGuard()
      resetContentWarnings()
      const seen = []
      const real = console.warn
      console.warn = (...a) => seen.push(a.join(' '))
      try { await renderKit(`templates/${file}`, { cwd: __dirname }) } finally { console.warn = real }
      expect(seen).toEqual([])
    })
  }
})
