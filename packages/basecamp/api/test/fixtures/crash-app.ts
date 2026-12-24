// The app verify-crash.mjs has Basecamp release: junction and notifications and
// nothing else, bundled into an image and configured only by what the release
// hands its container.
//
// It dies of an uncaught throw on SIGUSR2, sent from inside the container.
// junction handles no SIGUSR2, so its own crash handler stays installed.

import { createApp, health } from '@frontierjs/junction'
import { notifications } from '@frontierjs/notifications'

const app = createApp({ config: { name: 'crash-drive' } })
app.configure(health())
app.configure(notifications({ db: undefined }))
process.on('SIGUSR2', () => {
  setTimeout(() => { throw new Error('verify-crash: crashed on purpose') }, 0)
})
await app.start()
