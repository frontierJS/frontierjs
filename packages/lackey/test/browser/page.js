// The fixture page: the panel mounted the way `README.md` § Mount the panel
// says an app mounts it, over sierra's client. What the drive reads back is on
// `globalThis.__page`: the frames this page heard, the links `onnavigate` was
// handed, and a way to cut the socket from the page's side.

import { getClient, initJunction } from '@frontierjs/sierra/resource'
import { mount } from '@frontierjs/mesa/runtime'
import LackeyPanel from '@frontierjs/lackey/resource/LackeyPanel.mesa'
import OwnLauncher from './own-launcher.mesa'

// The stub auth's bearer, where sierra's client reads its token from.
localStorage.setItem('junction_token', 'test-token-alice')
initJunction({ url: location.origin })

const client    = getClient()
const lackey    = client.service('lackey')
const frames    = { 'text.delta': 0, 'message.added': 0 }
const navigated = []
const connects  = { reconnected: 0 }
for (const type of Object.keys(frames)) lackey.on(type, () => { frames[type]++ })
client.on('reconnected', () => { connects.reconnected++ })
// What the transcript held when each turn's end arrived, before the panel's
// re-read: the text drawn from events alone. Registered before the panel's own
// listener, so it runs first.
const finishedWith = []
lackey.on('turn.finished', (e) => { finishedWith.push({ threadId: e?.threadId, drawn: document.querySelector('.lackey-log')?.textContent ?? '' }) })

const root  = document.getElementById('app')
const label = root.appendChild(document.createComment('lackey'))
// `?launcher=0` mounts the panel with no corner button, opened by the page's own (`FJS-4765`).
const ownLauncher = new URLSearchParams(location.search).get('launcher') === '0'
mount(label, ownLauncher ? OwnLauncher : LackeyPanel, {
  root,
  props: {
    lackey,
    title:      'Scout',
    onnavigate: (href, event) => { event.preventDefault(); navigated.push(href) },
  },
})

globalThis.__page = {
  frames, navigated, connects, finishedWith,
  socketOpen: () => !!client._wsReady,
  drop:       () => client._ws?.close(),
}
