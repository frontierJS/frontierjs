---
layout: Update
title: Static pages that wake up as one app — FrontierJS updates
description: A prerendered page can now keep the HTML it arrived with and come alive as a single app, so its parts share data from the first moment.
date: 2026-11-24
status: In our GitHub releases of @frontierjs/mesa and @frontierjs/sierra. Not on npm yet.
---

Until now, the live parts of a static page were islands. Each one threw away its server HTML, drew itself again and started alone. That suits one counter on a page. It breaks down when a cart button in the header and a cart list below need to agree.

Hydration fixes that. The browser keeps the page exactly as the server sent it and attaches to it.

## What you can do now

- **Share state across the page.** Two components that import the same store see the same value, starting from what the server rendered.
- **Load data once.** Data your route fetched while building travels inside the page, so the browser doesn't ask for it again.
- **Choose when each part wakes up.** `client:load`, `client:idle` and `client:visible` still work. A part keeps its server HTML until its turn comes.
- **Leave a part asleep.** `client:static` never attaches.

## Turn it on

It's one line in your Sierra config, for a site built with the `static` target:

```js
export default {
  target: 'static',
  hydratable: true,
}
```

Your components stay as they are:

```html
<CartButton client:load />
<CartList client:visible />
```

## Good to know

- It's off unless you ask for it. Islands are still the default, and still the lighter choice for a page with one or two small live parts.
- The setting covers the whole site, not one page.
- If the browser's version of a part doesn't match the server's, only the smallest block around the difference is drawn again.
- A component that can't be prepared this way fails the build instead of breaking in the browser.

The guide to [islands](/docs/sierra/build/islands/) covers when each part wakes up.
