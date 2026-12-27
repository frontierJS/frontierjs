---
layout: Update
title: An assistant inside your app — FrontierJS updates
description: Lackey adds a chat panel that can look things up and do work in your app, as the person who is signed in. It asks before it changes anything.
date: 2026-12-23
status: In our GitHub releases as @frontierjs/lackey. Not on npm yet.
---

Most chat boxes bolted onto an app can only talk. Lackey uses your app's own services, so a person can ask "which invoices are late?" and get an answer from their own data.

## What you can do now

- **Ask about your data.** The assistant can read what the signed-in person can read, and nothing more. The rules in your schema decide, not a prompt.
- **Let it draft the work.** When it wants to create or change a record, it stops and shows a card with every value it would write. Nothing runs until the person presses Approve.
- **Offer more than one bot.** Give a bot its own name, job and access. It can only do what both the bot and the person asking are allowed to do.
- **See what it did and what it cost.** Every call is in your app's audit trail, and each answer stores its cost.

Deleting a record is never offered to it. Neither is a method you wrote yourself, unless you say so.

## Turn it on

Add the package, then run the installer. It adds five models to your schema:

```sh
fli lackey:install
```

Set it up in your API:

```ts
import { conduit } from '@frontierjs/conduit'
import { mcp }     from '@frontierjs/mcp'
import { lackey }  from '@frontierjs/lackey'

app.configure(mcp({ name: 'shop' }))
app.configure(conduit())
app.configure(lackey({
  db,
  name:  'Scout',
  about: 'the billing app of a small print shop',
}))
```

Then put the panel on your pages:

```html
<script>
  import { getClient } from '@frontierjs/sierra/resource'
  import LackeyPanel from '@frontierjs/lackey/resource/LackeyPanel.mesa'

  const lackey = getClient().service('lackey')
</script>

<LackeyPanel {lackey} title="Scout" />
```

To let it use one of your own methods, say how far it may go. `draft` runs without asking, and `approve` waits for the person:

```ts
methods: [{ method: 'compose', gate: 4, ai: 'draft' }]
```

## Good to know

- It runs on Claude. A live app needs an Anthropic API key. While you develop, it can use your own Claude Code login instead.
- What a person types is sent to Anthropic as typed. A `mask` option hides parts of your data, such as card numbers, before the model reads them.
- It doesn't work in the background yet. It only acts while someone is asking.

The full setup is in the [Lackey README](https://github.com/frontierjs/frontierjs/tree/main/packages/lackey#readme).
