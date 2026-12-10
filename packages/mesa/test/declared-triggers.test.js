// The declared rule's trigger analyzer (`src/triggers.js`): each row of the
// table in `IDEAS/mesa-declared-reactivity.md` § The rule gives exactly its
// "Re-runs on" cell, and each call form the plan's step 1.1 names is a call.
import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import { triggersOf, helperReads, ruleScope, parseExpression, templateBindings } from '../src/triggers.js'

async function scopeFor(script, markup = '') {
  const source = `<script>\n${script}\n</script>\n${markup}`
  const ctx = await compile(source, { filename: 'T.mesa', warning: () => {} })
  const { vars, imports, watchPaths } = ctx.analysis
  const imported = new Set(imports.flatMap((i) => i.specifiers.map((s) => s.local.name)).filter((n) => !vars[n]))
  const watched = watchPaths.map((w) => w.path).filter((p) => imported.has(p.split('.')[0]))
  const templateNames = [...templateBindings(source)].filter((n) => !vars[n])
  return { scope: ruleScope(ctx.script.ast, vars, watched, imported, [], templateNames), ctx }
}

const sorted = (m) => [...m.keys()].sort()

async function template(script, expr, markup = '') {
  const { scope } = await scopeFor(script, markup)
  const r = triggersOf(parseExpression(expr), scope)
  return { triggers: sorted(r.triggers), r, scope }
}

/** The `$:` block's own node, from the compiler's analysis. */
async function block(script) {
  const { scope, ctx } = await scopeFor(script)
  const eff = ctx.analysis.effects[0]
  return sorted(triggersOf(eff.node, scope.inScript()).triggers)
}

describe('the rule table', () => {
  it('{label(n)} re-runs on n', async () => {
    const { triggers } = await template('let n = 0\nfunction label(p) { return p + 1 }', 'label(n)')
    expect(triggers).toEqual(['n'])
  })

  it('{label()} reading n re-runs on nothing, and the helper read is named (Q3)', async () => {
    const { triggers, scope } = await template('let n = 0\nfunction label() { return n }', 'label()')
    expect(triggers).toEqual([])
    expect([...helperReads('label', scope).keys()]).toEqual(['n'])
  })

  it('{inRange(day)}, local inRange reading _startDate, re-runs on day and names _startDate (Q4)', async () => {
    const { triggers, r, scope } = await template(
      'let days = []\nlet _startDate = null\nfunction inRange(d) { return d > _startDate }',
      'inRange(day)', '{#each days as day}{inRange(day)}{/each}')
    expect(triggers).toEqual(['day'])
    expect(r.calls.filter((c) => c.kind === 'local').map((c) => c.name)).toEqual(['inRange'])
    expect([...helperReads('inRange', scope).keys()]).toEqual(['_startDate'])
  })

  it('{items.filter(i => i.price < max)} re-runs on items and max (Q5)', async () => {
    const { triggers } = await template('let items = []\nlet max = 3', 'items.filter(i => i.price < max)')
    expect(triggers).toEqual(['items', 'max'])
  })

  it('const { name } = load(), local load reading userId, is not derived (Q6)', async () => {
    const { scope } = await scopeFor('let userId = 1\nfunction load() { return { name: userId } }\nconst { name } = load()')
    expect(scope.kinds.get('name')).toBe('const')
    expect([...helperReads('load', scope).keys()]).toEqual(['userId'])
  })

  it('$: { total += delta } re-runs on delta — a target is a write (Q7)', async () => {
    expect(await block('let total = 0\nlet delta = 1\n$: { total += delta }')).toEqual(['delta'])
  })

  it('{(page.route, isActive(href))} re-runs on page.route and href', async () => {
    const { triggers } = await template(
      "import { page } from '@frontierjs/sierra/router'\nexport let href = ''\nfunction isActive(h) { return h === '/' }",
      '(page.route, isActive(href))')
    expect(triggers).toEqual(['href', 'page.route'])
  })

  it('{money(v, prefs.currency)} re-runs on v and prefs.currency', async () => {
    const { triggers, r } = await template(
      "import { money, prefs } from 'x'\nexport let v = 0\n$: prefs.currency",
      'money(v, prefs.currency)')
    expect(triggers).toEqual(['prefs.currency', 'v'])
    expect(r.triggers.get('prefs.currency').via).toBe('watch')
  })

  it('{list.rows} and const rows = list.rows re-run on the getter', async () => {
    const { triggers, r, scope } = await template(
      "import { r } from 'x'\nconst list = r.tethered()\nconst rows = list.rows", 'list.rows')
    expect(triggers).toEqual(['list.rows'])
    expect(r.triggers.get('list.rows').via).toBe('handle')
    expect(scope.kinds.get('rows')).toBe('derived')
  })

  it('{here.get()} re-runs on nothing — a call; here.value is the property', async () => {
    const script = "import { presence } from 'x'\nvar here = presence()"
    expect((await template(script, 'here.get()')).triggers).toEqual([])
    expect((await template(script, 'here.value')).triggers).toEqual(['here.value'])
  })

  it('$: { other; log() } re-runs on other (Q2)', async () => {
    expect(await block('let other = 0\nlet seen = 0\nfunction log() { return seen }\n$: { other; log() }')).toEqual(['other'])
  })
})

describe('what is a call', () => {
  it('{myValue.toFixed()} tracks the receiver', async () => {
    expect((await template('let myValue = 1', 'myValue.toFixed()')).triggers).toEqual(['myValue'])
  })

  it('new X(a), a tagged template and a?.() are calls: arguments tracked, callee body not', async () => {
    const script = 'let a = 1\nlet b = 2\nfunction X(v) { this.v = b }\nfunction tag(s, v) { return b }\nfunction f(v) { return b }'
    expect((await template(script, 'new X(a)')).triggers).toEqual(['a'])
    expect((await template(script, 'tag`x${a}`')).triggers).toEqual(['a'])
    expect((await template(script, 'f?.(a)')).triggers).toEqual(['a'])
  })

  it('a function held in a reactive name is a value written in the text', async () => {
    expect((await template('export let format = (v) => v\nlet a = 1', 'format?.(a)')).triggers).toEqual(['a', 'format'])
  })

  it('{@render s(x)} is not a call: it records no helper call', async () => {
    const { scope } = await scopeFor('let x = 1')
    const r = triggersOf(parseExpression('s(x)'), scope, { renderTag: true })
    expect(sorted(r.triggers)).toEqual(['x'])
    expect(r.calls).toEqual([])
  })

  it('a function passed by name is a value with no triggers from its body', async () => {
    const { triggers } = await template(
      "import { svc } from 'x'\nlet rows = []\nfunction onServer() { return rows }", "svc.on('*', onServer)")
    expect(triggers).toEqual([])
  })

  it('an inline callback holds the only triggers — step 2.6', async () => {
    const { r } = await template('let roster = []\nfunction zone(get) { return get }', 'zone(() => ({ items: roster }))')
    expect(sorted(r.triggers)).toEqual(['roster'])
    expect(r.triggers.get('roster').inArrow).toBe(true)
  })

  it('an IIFE is the expression’s own text, not a callback', async () => {
    const { r } = await template('let n = 1', '(() => n * 2)()')
    expect(r.triggers.get('n').inArrow).toBe(false)
  })

  it('an assignment target is never a trigger: =, += and ++', async () => {
    expect(await block('let x = 0\nlet y = 1\n$: { x = y }')).toEqual(['y'])
    expect(await block('let x = 0\n$: { x++ }')).toEqual([])
  })

  it('a name an inline function declares shadows the component', async () => {
    expect((await template('let i = 0\nlet items = []', 'items.map((i) => i.id)')).triggers).toEqual(['items'])
  })
})

describe('a const over a derived const', () => {
  it('is derived in turn, through any number of consts', async () => {
    const { scope } = await scopeFor(`
      export let done = null
      const client = done?.client ?? null
      const sa = url(client)
      const label = sa + '!'
      function url(c) { return c }
    `)
    expect(scope.kindOf('client')).toBe('derived')
    expect(scope.kindOf('sa')).toBe('derived')
    expect(scope.kindOf('label')).toBe('derived')
    expect(scope.inScript().kindOf('label')).toBe('derived')
  })
})

describe('a function literal that is the whole expression (Q11, FJS-D2389)', () => {
  it('is a value: a callback prop has no triggers', async () => {
    const { triggers, r } = await template('let k = 0\nfunction remove(x) { return x }', '() => remove(k)')
    expect(triggers).toEqual([])
    expect(r.value).toBe(true)
  })

  it('const f = (p) => … is a local helper, not a derived', async () => {
    const { scope } = await scopeFor('let n = 0\nconst f = (p) => p + n')
    expect(scope.kindOf('f')).toBe('function')
  })

  it('an arrow handed to a call still counts (Q5)', async () => {
    const { triggers } = await template('let items = []\nlet max = 9', 'items.filter(i => i.price < max)')
    expect(triggers).toEqual(['items', 'max'])
  })
})

describe('a path is a trigger only through a reactive root, a watch or a handle (Q12, FJS-D2390)', () => {
  it('a path through a plain import or a plain object is not', async () => {
    const script = "import { config, orders } from './config.js'\nconst opts = { title: 'x' }\nconst lifecycle = orders.fields.status.enum"
    expect((await template(script, 'config.title')).triggers).toEqual([])
    expect((await template(script, 'opts.title')).triggers).toEqual([])
    expect((await scopeFor(script)).scope.kindOf('lifecycle')).toBe('const')
  })

  it('a Sierra import, a .mesa export, and a local holding a call are handles', async () => {
    const script = "import { router } from '@frontierjs/sierra/router'\nimport { leads } from '../resources/Lead.mesa'\nimport { presence } from '@frontierjs/sierra/presence'\nvar here = room ? presence('r') : null\nconst room = 1"
    expect((await template(script, 'router.path')).triggers).toEqual(['router.path'])
    expect((await template(script, 'leads.rows')).triggers).toEqual(['leads.rows'])
    expect((await template(script, 'here.value')).triggers).toEqual(['here.value'])
  })

  it('a const over a path through a handle is a handle in turn', async () => {
    const { scope } = await scopeFor("import { leads } from './Lead.mesa'\nconst list = leads.list\nconst cfg = { a: 1 }\nconst a = cfg.a")
    expect(scope.handles.has('list')).toBe(true)
    expect(scope.handles.has('a')).toBe(false)
  })
})

describe('a helper called later is not an unnamed read (Q10, FJS-D2388)', () => {
  const script = 'let busy = false\nlet items = []\nfunction rollback() { return busy }\nfunction inRange(i) { return busy && i }'
  const unnamed = (r, scope) => r.calls.filter((c) => c.kind === 'local').flatMap((c) => [...helperReads(c.name, scope).keys()]).filter((p) => !r.triggers.has(p))

  it('a handler or callback prop that is an arrow calls nothing now', async () => {
    const { r, scope } = await template(script, '() => rollback()')
    expect(unnamed(r, scope)).toEqual([])
  })

  it('an arrow handed to a call may run now, so its helper still counts', async () => {
    const { r, scope } = await template(script, 'items.filter(i => inRange(i))')
    expect(unnamed(r, scope)).toEqual(['busy'])
  })
})
