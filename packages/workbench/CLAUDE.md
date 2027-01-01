# Workbench -- Project Context

An FJS app laid out like `basecamp` (`db/`, `api/`, `web/`), private
(`"private": true`, `FJS-D1788`). It owns **the developer's own machine**: the
Claude Code chats per pinned checkout, the registers read and ruled on (Atlas,
Decide), the loops as a town (Autopilot), the Claude Code tab, and the indexed
`~/.claude` history. The plan, and the first open box, is
`IDEAS/workbench-package.md`.

**It is a computer tool, not a fleet.** Its API can start a shell and spawn
`claude` on the machine it runs on, so it binds loopback (`HOST`, default
`127.0.0.1`) and signs in with one pass-phrase (`WORKBENCH_KEY`).

**Basecamp imports nothing from Workbench and Workbench imports nothing from
Basecamp.** What crosses is a signed call (`FJS-D1188`), never an import. Fli's
readers (`packages/cli/core/*`) are imported by path, as `atlas.ts` does today.

## Ports

API **5501**, web **5508** -- the global tooling block's `workbench` and
`workbenchWeb` (`packages/cli/core/ports.js`, `docs/PORTS.md`), not a project
slot. `api/index.ts` states 5501; `web/config/vite.config.js` states 5508 with
`strictPort`.

## Where things are

`docs/layout.md` is the file-by-file map. The owners:

- `db/schema.lite` -- Member, Session (Haven's door: no `@frontierjs/auth`,
  no `Workspace`, no level ladder, `FJS-D1786`), and `ClaudeTranscript`,
  `ClaudeMessage`, `ClaudeWrite`, and `Notification` (`@frontierjs/notifications`, in-app plus
  the ntfy push in `api/src/push.ts`; the topic and a reply topic are minted into `~/.config/workbench/push.json`, the reply topic being where a Post ruling button's anonymous tap lands (`domain/atlas/autopilot-post.ts`)).
- `api/src/app.ts` builds the app and claims `app.own('workbench', ...)`;
  `auth.ts` + `login.ts` are the door; `principal.ts` reads the member per call.
- `api/src/core/env.ts` is the only reader of the environment.
- `api/src/peer.ts` is this machine's Ed25519 key pair (`~/.config/workbench/peer.json`,
  shown at `GET /door/peer` and in the wings' Peer block); `api/src/domain/peer/` dials
  Basecamp's `apps.preview` as a signed peer -- the entry `BASECAMP` names in
  `basecamps.json` (default `dev`), whose `peerKeyId` is the id Basecamp's "Add a peer" form answers. `peer-call.ts` is `@frontierjs/conduit/peer`'s dialer
  with its refusals given Workbench's status.
- `web/src/lib/session.js` is who is signed in (Sierra's `account.me` is not
  mounted); `lib/nav.js` is the nav table.
- `api/src/domain/computer/` reads fli's own files on this machine through
  `@frontierjs/cli/core/home.js` (what files) and `core/services.js` (what
  accounts); `/computer/` shows them. A value never leaves the API: the page gets
  presence, mode and a masked key, and a probe (`gh auth status`) runs only on
  Check. Workbench's own folder is `workbenchDir()` in `core/env.ts`.
- `api/src/domain/servers/` lists the machines each `ProviderAccount` token opens,
  live through the Hetzner and DigitalOcean conduits, list and verify only; the
  token is `@encrypted @guarded`, read by `asSystem()` alone (`FJS-D2006`–`FJS-D2008`).

## The command line

`cli/` is `workbench` (`bun run cli`, `build:cli`): `chat people|rooms|read|search|send` and `cloud status|start|close` (the Cloud tab), hand-written routes over `POST /mcp` (`FJS-D2653`). `api/src/plugins/agents.ts` names every tool `/mcp` offers and puts its routes behind the door's Host and Origin refusals and a bearer. The key is `bun run --silent cli:key | workbench login --api-key -`: a year-long door session, which opens the whole API and not `/mcp` alone. A route whose derived twin would send unplanned (`chat post`, `chat openDirect`, `atlas startCloud`, `atlas closeCloud`) is overridden with a refusal. `cli/SKILL.md` is the agent's skill. The plan before `--yes` is the CLI's, not the API's: `atlas_startCloud` starts a paid session when called. `verify:chat` drives the chat half on the sink, `verify:atlas` the cloud half on stand-ins.

## Traps

- **`TODOS_BIN` is the Basecamp program, not the FrontierJS Basecamp (`BASECAMP`).** Clerk's action-item check and its Make a to-do run it, read-only except `todos create`; Clerk's chat runs it by the owner's Skills choice: every command goes through `domain/clerk/verdict.ts`, where an unlisted command is a change (`FJS-D2652`). Keep the read lists allow-lists, and put no program in the run's `--allowedTools`, or the host never hears of it. The CLI runs `ls`, `cat`, `echo`, `pwd` and `git status` inside the folders without asking (measured, 2.1.358). The reader is `api/src/providers/bc3/cli.ts`, the one other place that names the 37signals product (`FJS-D2264`). Chat and Basecamp text is untrusted: it reaches the model as data and the screen as plain text.
- **Clerk's chat has Write and Edit, and `domain/clerk/chat.ts` is what holds them** (`FJS-D2669`). Name neither in the run's `--allowedTools`: the prompt is where the path is checked (`writable` in `ingest.ts`) and the one proposal is taken, and a write that skipped it would land in the tree with no Save. It has no WebFetch for the same reason a link is opened by the API: a run that picks its own URL can send what it read to one.
- **A Clerk chat started by `@clerk` in Messages holds other people's posts for as long as it lasts** (`FJS-D2672`), so `chat.ts` drops every Don't ask skill to Ask me for the whole chat, follow-ups typed on `/clerk/` included. Judge it by the chat's `place`, never by the one turn's.
- **Messages' check marks by local `Post.id`, Basecamp's by time.** The mirror lands rows out of time order, so a time mark would skip a room that had not landed yet.

- **In Research a check that did not finish is never quiet.** A search is written `failed` before its run starts, a failed source keeps its `seen` and `okAt`, and every outbound URL goes through `domain/research/net.ts`: search results are strangers' links, and Clerk's `fetchPage` alone follows a redirect to this machine. The hourly job runs no `claude`; a search spends the owner's quota.
- **`asSystem()` reads `Session.tokenHash`**, as Haven's does: `@guarded` hides it from everyone else.
- **The door refuses a page before it reads the key** (`domain/local/local-page.ts`). Loopback keeps no web page out: the browser runs here too, and a page can repoint its own domain at 127.0.0.1. So login takes a Host that is loopback, an IP or `HOST`, and an Origin that is this machine, and ten tries a minute for the whole door. Every service is refused without its token, so a new route open to anyone needs the same check. `api/test/login.test.ts`.
- **A page and a service share a URL** (`/workbench/` is both). The dev proxy tells them apart by `Accept`; `web/config/api-paths.js` derives the proxied paths from `app.snapshot.md`, so regenerate it (`junction app --app api/src/app.ts`) after adding a service.
- **A preview's freeze builds on Basecamp's disk**: `freeze` sends `branch.path` and is refused unless the entry's `url` is loopback (`IDEAS/workbench-package.md` § 3.1 Q). Open, thaw and retire work over the wire.
- **`/ws` carries a member's own channel and the chat's**: `notifications:user:<memberId>` (`core/channels.ts`), where the inApp driver pushes and the bell's tether merges the frame, and where `chat typing` arrives as an event with no row behind it; and each name in `CHAT_CHANNELS`, joined by every connection and graded per frame with the `principal.ts` resolver's `profileExternalId`, as a fetch is (`FJS-4395`). `notifications` is the service's name for that reason -- the client routes a frame by the service named in its first word.

## Desktop

```
bun run build:desktop  # desktop/: web/ bundled into a Tauri shell, at
                       # desktop/shell/target/debug/workbench-desktop; needs `bun run api`
bun run verify:desktop # that shell, signed in at the door and scanning, on an OS-chosen API port
fli desktop:run        # build it, start the API if nothing answers on 5501, open the window
fli desktop:install    # add it to the app launcher; a click opens it through desktop:run
                       # (--release: the release shell, after fli desktop:run --release)
```

The tray (`desktop/shell/src/tray.rs`) shows and hides the window, opens a
screen through the `traygoto` event `routes/_module.mesa` listens for, starts
the API and turns Start at login on. Start API runs the checkout, bun and
origin `build.mjs` compiled in, so a shell from a bare `cargo build` offers none.
The label beside the tray icon is the unread count the page reports
(`components/TrayUnread.mesa` calling `tray_unread`).

The window has no system title bar: the page's topbar drags it, a double-click
maximizes, and `components/WindowControls.mesa` calls `shell/src/frame.rs`'s
commands. Closing it -- the close button, Alt+F4 -- hides it to the tray, and
the tray's Quit is the only exit, so an API the tray started lives until then.

One shell runs at a time (`tauri-plugin-single-instance`): a second launch hands
its argv to the running window and exits, and `workbench-desktop --go /capture/`
opens that screen through the tray's own `go` (`shell/src/go.rs` refuses a path
not starting with one `/`). A first launch ignores `--go`; a debug shell on
`FRONTIER_DESKTOP_URL` or `_PROBE` stays out, so a drive runs beside the owner's.
A rebuilt shell only raises the old one until the old one quits.

On Linux the pid a launcher starts is a keeper and the shell is its child
(`shell/src/keeper.rs`), so two `workbench-desktop` processes is one shell. When
the shell ends -- Quit, a signal, a crash -- the keeper gives WebKit's helper
processes two seconds to leave and kills the ones still there; one left behind
runs with no window and can hold cores for days. A SIGKILL to the keeper
itself is the one exit it does not cover.

The drive holds no port: the global block has no slot for one, so it builds the
bundle against whatever port the OS hands its scratch API. The binary it leaves
behind points there; `bun run build:desktop` puts 5501 back.

## Proving a change

`bun run typecheck`, `bun run test` (`api/test/peer-dialer.test.ts` is the signed call
against a stub door; `services.test.ts` the bell's service). For anything under `web/`, start
`bun run api` and `bun run web`, sign in, and see `/workbench/`; stop both after. The drives,
by `DRIVES.md`: `verify:desktop` (the shell, the door and the local scan) and `verify:atlas`
(`/atlas/` over the real registers, signed in at this door; holds no port), `verify:security` (`/security/` over stub
Basecamps in a scratch `HOME`; holds no port), `verify:clerk` (`/clerk/` over a seeded scratch repo; `~/vision/clerk` is fingerprinted and untouched), `verify:capture` (`/capture/` over a temp `XDG_CONFIG_HOME`; the real `~/.config/capture` is never touched) and `verify:prototypes` (`/prototypes/` over a scratch catalog; the real `CATALOG.json` is fingerprinted and untouched). The live peer call needs a running Basecamp with this key enrolled.
