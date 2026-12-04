// src/status/status.js — the status page's filter, search and folding, in the
// browser. The page is complete without it: every row is in the HTML.
//
// `?status=blocked&q=kitchen` is the view, kept in the address so a link sent
// to a client opens on the same list.

const STATUS_LABEL = Object.fromEntries([...document.querySelectorAll('.ss-chip[data-filter]')]
  .filter((c) => c.dataset.filter).map((c) => [c.dataset.filter, c.dataset.label]))

const params = new URLSearchParams(location.search)
let filter = STATUS_LABEL[params.get('status')] ? params.get('status') : ''
let allNotes = false
const search = document.querySelector('.ss-search input')
search.value = params.get('q') ?? ''

const pages = [...document.querySelectorAll('.ss-page')]
const total = pages.length

const matches = (page, words) =>
  (!filter || page.dataset.status === filter) && words.every((w) => page.dataset.words.includes(w))

function render() {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean)
  let shown = 0
  for (const page of pages) {
    const on = matches(page, words)
    page.hidden = !on
    if (on) shown++
    const notes = page.querySelector('.ss-notes')
    const button = page.querySelector('[data-notes]')
    if (notes && button) {
      // Blocked notes stay open: they are why the page is stuck.
      const open = allNotes || button.dataset.open === '1' || notes.hasAttribute('data-always')
      notes.hidden = !open
      button.setAttribute('aria-expanded', String(open))
      button.setAttribute('aria-label', open ? 'Hide notes' : 'Show notes')
    }
  }
  // A folder shows while any page in it does, and its summary counts those.
  for (const folder of document.querySelectorAll('.ss-folder')) {
    const inside = [...folder.querySelectorAll('.ss-page')].filter((p) => !p.hidden)
    folder.hidden = !inside.length
    const counts = {}
    for (const p of inside) counts[p.dataset.status] = (counts[p.dataset.status] ?? 0) + 1
    const summary = folder.querySelector(':scope > .ss-folder-head .ss-folder-summary')
    summary.replaceChildren(...Object.keys(STATUS_LABEL).filter((k) => counts[k]).map((k) => {
      const pill = document.createElement('span')
      pill.className = 'ss-pill'
      pill.dataset.status = k
      pill.innerHTML = '<i class="ss-dot"></i>'
      pill.append(`${counts[k]} ${STATUS_LABEL[k]}`)
      return pill
    }))
  }
  for (const chip of document.querySelectorAll('.ss-chip[data-filter]'))
    chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter))
  document.querySelector('[data-all-notes]').setAttribute('aria-pressed', String(allNotes))
  document.querySelector('.ss-empty').hidden = shown > 0
  const foot = document.querySelector('.ss-footnote')
  foot.hidden = !(filter || words.length)
  foot.textContent = `Showing ${shown} of ${total} pages.`

  const next = new URLSearchParams()
  if (filter) next.set('status', filter)
  if (search.value) next.set('q', search.value)
  history.replaceState(null, '', next.size ? `?${next}` : location.pathname)
}

document.addEventListener('click', (e) => {
  const chip = e.target.closest('.ss-chip[data-filter]')
  if (chip) { filter = chip.dataset.filter; return render() }
  if (e.target.closest('[data-all-notes]')) { allNotes = !allNotes; return render() }
  const notes = e.target.closest('[data-notes]')
  if (notes) { notes.dataset.open = notes.dataset.open === '1' ? '' : '1'; return render() }
  const head = e.target.closest('.ss-folder-head')
  if (head) {
    const open = head.getAttribute('aria-expanded') !== 'true'
    head.setAttribute('aria-expanded', String(open))
    head.nextElementSibling.hidden = !open
  }
})
search.addEventListener('input', render)
render()
