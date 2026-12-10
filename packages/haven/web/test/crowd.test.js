// web/test/crowd.test.js — what the other figures put on a screen: who is
// drawn, the name under one within reach and the line over one that spoke,
// over a real stage and a presence roster of the shape the handle `here` reads.
import { test, expect } from 'bun:test'
import { createStage } from '../src/lib/scene/stage.js'
import { AGENT_TAG, BUBBLE, bubbles, cellOf, figures, inView, labels, NEAR, plates } from '../src/lib/scene/crowd.js'

const spawn = { x: 5, y: 5 }
const stage = createStage({ slug: 'crowd', palette: {}, spawn, manual: true })
const view = { x: 0, y: 0, w: 40, h: 12 }
const member = (userId, x, y) => ({ userId, connectionId: `c${userId}`, meta: x == null ? {} : { x, y } })
const here = (others, self = 1) => ({ self: { userId: self }, others })
const said = (id, memberId, body, extra = {}) => ({ id, memberId, body, ...extra })

test('a member with no cell stands at the spawn', () => {
  expect(cellOf(member(2), spawn)).toEqual(spawn)
  expect(cellOf(member(2, 9, 3), spawn)).toEqual({ x: 9, y: 3 })
  expect(inView({ x: 39, y: 11 }, view)).toBe(true)
  expect(inView({ x: 40, y: 11 }, view)).toBe(false)
})

test('only figures inside the view are drawn, at their cell of it', () => {
  const h = here([member(2, 10, 4), member(3, 60, 4)])
  const drawn = figures(h.others, { ...view, x: 2 }, stage, spawn)
  expect(drawn.map((f) => [f.m.userId, f.x, f.y])).toEqual([[2, 8, 4]])
})

test('a nameplate sits under a figure within reach and only with a name known', () => {
  const h = here([member(2, 8, 6), member(3, 8 + NEAR.x + 1, 5), member(4, 6, 6)])
  const out = plates(h.others, view, { 2: 'ana', 3: 'rex' }, 5, 5, stage, spawn)
  expect(out).toEqual([{ key: 'c2', text: 'ana', x: 8, y: 7 }])
})

test('a nameplate is kept inside the view', () => {
  const h = here([member(2, 39, 11)])
  const [p] = plates(h.others, view, { 2: 'anabel' }, 38, 11, stage, spawn)
  expect(p).toMatchObject({ x: 34, y: 11 })
})

test('a bubble is the newest line of each speaker, over where they stand', () => {
  const h = here([member(2, 10, 6)])
  const out = bubbles(h.self, h.others, [said(9, 2, 'hi'), said(8, 2, 'older'), said(7, 1, 'mine')], 5, 5, view, spawn)
  expect(out).toEqual([
    { key: '2:9', x: 10, y: 4, rows: ['(hi)'], ink: BUBBLE.ink, tail: { x: 10, y: 5 } },
    { key: '1:7', x: 5, y: 3, rows: ['(mine)'], ink: BUBBLE.ink, tail: { x: 5, y: 4 } },
  ])
})

test('a hushed line, and every one before it, is no bubble, and nothing older takes its place', () => {
  const h = here([{ ...member(2, 10, 6), meta: { x: 10, y: 6, hushed: 9 } }])
  const lines = [said(9, 2, 'hi'), said(8, 2, 'older'), said(7, 1, 'mine'), said(6, 1, 'first')]
  expect(bubbles(h.self, h.others, lines, 5, 5, view, spawn).map((b) => b.key)).toEqual(['1:7'])
  expect(bubbles(h.self, h.others, lines, 5, 5, view, spawn, { mine: 7 })).toEqual([])
  expect(bubbles(h.self, h.others, [said(10, 2, 'again'), ...lines], 5, 5, view, spawn, { mine: 7 }).map((b) => b.key)).toEqual(['2:10'])
})

test('a line from beyond earshot is no bubble, a shout and a whisper are', () => {
  const h = here([member(2, 39, 5)])
  const far = (extra) => bubbles(h.self, h.others, [said(1, 2, 'hello', extra)], 5, 5, view, spawn)
  expect(far()).toEqual([])
  expect(far({ body: '!hello' })).toHaveLength(1)
  expect(far({ toId: 1 })[0].rows).toEqual(['(psst: hello)'])
})

test('a speaker past the view is a marker on the edge facing them', () => {
  const h = here([member(2, 60, 5)])
  const [b] = bubbles(h.self, h.others, [said(1, 2, '!yo')], 5, 5, view, spawn)
  expect(b.rows).toEqual(['(!yo)>'])
  expect(b.x + b.rows[0].length).toBe(view.w)
})

// FJS-D1651: a room shows which member is an agent, wherever a nick is printed.
test("an agent's nick carries its tag on the plate and the bubble, and a member's does not", () => {
  const names = labels({ 2: 'ace', 3: 'sam' }, { 2: true })
  expect(names).toEqual({ 2: `ace${AGENT_TAG}`, 3: 'sam' })
  const h = here([member(2, 8, 6), member(3, 6, 6)])
  expect(plates(h.others, view, names, 5, 5, stage, spawn).map((p) => p.text).sort()).toEqual([`ace${AGENT_TAG}`, 'sam'])
  const [b] = bubbles(h.self, h.others, [said(1, 2, 'hello')], 5, 5, view, spawn, { names })
  expect(b.name.text).toBe(`ace${AGENT_TAG}:`)
})
