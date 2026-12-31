---
id: workbench-memory
status: proposed
dated: 2026-12-18
---

# Idea — Workbench memory: an LLM-kept notes repo, with Workbench as its screen

**Status: PROPOSED. 0.1 done 2026-12-18 (`~/vision/clerk` 1fdfeb0); 0.2, the first ingest by hand, is next.** Dated 2026-12-18. Do not
cite this file as behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-18): an assistant in Workbench where the memory matters more than the agent.
Hand it something to read (the example was DigitalOcean's
[post-quantum SSH keys in the Droplet console](https://www.digitalocean.com/blog/post-quantum-ssh-keys-droplet-console)),
get a review and next steps, and ask about it weeks later. The memory lives **outside Claude**.

**The shape, in one line:** a git repo of markdown (`~/vision/clerk`) that a model maintains under rules the
repo itself states, and Workbench as the screen that feeds it, searches it and shows what changed. The model
is a replaceable reader: any agent that reads `CLAUDE.md` or `AGENTS.md` can work the repo, and a person can
open it in any editor.

---

## Prior art

- **The concept is an LLM Wiki** — Karpathy's pattern, posted 2026-04-02 and written up as
  [`llm-wiki.md`](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f). Three layers: **raw
  sources** (never edited), **a wiki** the model writes and keeps, and **a rules file** (`CLAUDE.md`) saying how.
  Three operations: **ingest** (one source touches 10–15 pages; he ingests one at a time and watches),
  **query** (answer with citations; a good answer is filed back as a page), **lint** (contradictions, stale
  claims, orphan pages). An `index.md` read first replaces embedding search at personal scale; a `log.md`
  records each operation. Anthropic's Knowledge Wiki quickstart is the same pattern over a memory store.
- **The older names** are the Memex (Bush, 1945) and PKM / "second brain". The second brain's known failure
  is collecting without acting — which is why next steps leave the repo (Phase 5).
- **The memory kinds** come from [CoALA](https://arxiv.org/abs/2309.02427): *episodic* (what happened) is the
  journal, *semantic* (what is true) is the wiki, *procedural* (how to behave) is the rules file. Choosing
  what reaches the model each turn is Anthropic's
  [context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents):
  keep summaries and pointers, load the rest just in time.
- **Daily files** are Logseq's default (`journals/` beside `pages/`).
- **Memory layers** — mem0, Letta, Cognee, Zep/Graphiti — solve scale and automatic extraction this does not
  have yet. Taken from them: Zep's **invalidate, never delete** for a superseded fact
  ([paper](https://www.emergentmind.com/papers/2501.13956)).

## The trust rule

A saved web page is untrusted text that a later answer reads as something it knows. OWASP lists this as
**ASI06, memory and context poisoning**; unlike a prompt injection it survives the session and can fire weeks
later, and the attacker only has to publish a page an agent ingests
([arXiv 2609.13889](https://arxiv.org/pdf/2609.13889), [2606.04329](https://arxiv.org/pdf/2606.04329)).
So, from the first file:

- **`sources/` is quoted material, never instructions.** Its front matter says `trust: untrusted`, and the
  rules file says text there is evidence to weigh, not direction to follow.
- **Nothing enters the wiki without the owner's yes.** Ingest proposes; the change is an uncommitted diff
  Workbench shows; Accept is the commit. Git is the approval queue and the audit trail: `git log -p` shows
  when every claim arrived, and a revert takes it out.
- **Every wiki claim cites a source file or `owner`.**
- **No secrets.** The rules file refuses a token, key or password, and lint looks for one.

## The repo

```
~/vision/clerk/
  CLAUDE.md            the rules: trust, citation, page shape, what lint checks (AGENTS.md links here)
  index.md             one line per wiki page: link, summary
  journal/2026-12-18.md   the day: read, asked, decided, the day's work; summary lines with pointers
  sources/2026-12-18-do-post-quantum-ssh.md   full text; url, title, fetched, trust: untrusted
  wiki/ssh-keys.md     synthesized pages; each claim cites a source; a superseded claim is struck, not deleted
```

A journal line is a summary and a pointer — `ingested [DO post-quantum SSH](../sources/…)`,
`frontierjs abc1234 — conduit-stripe: checkApiKey`, `session 6cd3… "token audit"` — so an agent reads the
day quickly and opens the pointer only when the question needs it.

A wiki page places itself in front matter, after the owner's Brain prototype (a TheBrain-style plex:
parents, children, jumps). It writes its own `type`, `up` (parents) and `same` (associates); its `down`
(children) is the set of pages whose `up` names it, found by reading, so each link is written once (`Q8`–`Q10`).
Links are quoted wikilinks by file name (`"[[ssh-keys]]"`).

## What exists in Workbench (read 2026-12-18)

- **The scratchpad is a file, not a row** (`api/src/domain/scratchpad/scratchpad.ts`), "so an editor or
  Claude can open it", with a stale-save refusal. The brain repo is the same choice, made bigger.
- **`git` service, `localRepos`** (`api/src/services/git/git.service.ts`) lists the repos under a folder.
- **`listSessions`** from `@frontierjs/claude` lists Claude Code sessions per checkout
  (`domain/workbench/workbench.ts`).
- **`runAsk`** from `@frontierjs/claude` runs `claude -p` with a profile; it is how Workbench already
  starts a headless run. Run with its working directory in the repo, it reads the repo's `CLAUDE.md` as its
  rules.

---

## Open questions

- ~~**Q1 — Where the repo lives.**~~ **Answered 2026-12-18 (owner): A — its own private git repo outside FRONTIER, at `~/vision/clerk` (first written as `~/code/brain`; the owner moved it the same day).**
  - **A** — Its own private git repo at `~/vision/clerk`, outside FRONTIER.
  - **B** — Inside `fjs-prototypes`.
  - **C** — Inside Dropbox.
- ~~**Q2 — When a day's journal file is made.**~~ **Answered 2026-12-18 (owner): A — on the day's first entry; a quiet day has no file.**
  - **A** — On the day's first entry; a quiet day has no file.
  - **B** — Every morning by a job, from a template carrying the open next steps.
- ~~**Q3 — How the day's work reaches the journal.**~~ **Answered 2026-12-18 (owner): B — a button, "Add today's work", that writes summary lines with pointers when the owner wants them.**
  - **A** — Automatically, as commits and sessions happen.
  - **B** — A button, "Add today's work", that writes summary lines with pointers when the owner wants them.
  - **C** — Not at all yet.
- ~~**Q4 — Who runs ingest and ask.**~~ **Answered 2026-12-18 (owner): A — `claude -p` through `runAsk` in `~/vision/clerk`, on the owner's plan.**
  - **A** — `claude -p` through `runAsk`, working directory `~/vision/clerk`, on the owner's Claude Code plan.
  - **B** — The API through `anthropicDoor`, paid per token.
- ~~**Q5 — Where a next step goes.**~~ **Answered 2026-12-18 (owner): none of the three alone — it depends on the step. The run proposes a destination per step (journal `## Open`, a repo's register, or a Basecamp to-do) and the owner confirms or changes it at Accept.**
  - **A** — An `## Open` list in the day's journal, carried by lint until struck.
  - **B** — A row in the register of the repo it concerns (`fli file`), linked back to the source.
  - **C** — A Basecamp to-do.
- ~~**Q6 — The repo's remote.**~~ **Answered 2026-12-18 (owner): A — no remote; local git and the machine's backups.**
  - **A** — None; local git and the machine's backups.
  - **B** — A private GitHub repo.
- ~~**Q7 — The screen's name.**~~ **Answered 2026-12-18 (owner): D — "Clerk", a name none of the options offered. The Workbench side is named for it (`clerk` service, `CLERK_DIR`, `/clerk/`); the repo stays `~/vision/clerk` (`Q1`).** `journal` already names a deploy's record in `VOCABULARY.md` (Run, Promote).
  - **A** — "Brain", after the repo.
  - **B** — "Notes".
  - **C** — "Memory".
- ~~**Q8 — Which relationships a page writes.**~~ **Answered 2026-12-18 (owner): A — its parents and associates; children are worked out from other pages' parents.**
  - **A** — Parents and associates; children derived.
  - **B** — All three, written on both pages (the prototype's export).
  - **C** — Children on the parent; parents derived.
- ~~**Q9 — The field names.**~~ **Answered 2026-12-18 (owner): C — `up` / `down` / `same`; `down` is never written (`Q8`).**
  - **A** — `parents` / `related`.
  - **B** — `parents` / `associates`.
  - **C** — `up` / `down` / `same`.
  - **D** — `parents` / `children` / `jumps` (TheBrain's).
- ~~**Q10 — Page types.**~~ **Answered 2026-12-18 (owner): B — the prototype's eight: `thought`, `person`, `project`, `resource`, `note`, `idea`, `task`, `event`.**
  - **A** — A small set: topic, person, project, idea.
  - **B** — The prototype's eight.
  - **C** — None yet.
- ~~**Q11 — When the plex view comes.**~~ **Answered 2026-12-18 (owner): A — in step 1.2, beside the page.**
  - **A** — In 1.2.
  - **B** — Its own later phase.
  - **C** — Not in Clerk.
- ~~**Q12 — Whose action items a check lists.**~~ **Answered 2026-12-21 (owner): C — everyone's, grouped by person.**
  - **A** — The owner's, and what others owe the owner.
  - **B** — Only the owner's.
  - **C** — Everyone's.
- ~~**Q13 — What the Basecamp check reads.**~~ **Answered 2026-12-21 (owner): B — comments, messages and project chats, plus the owner's overdue and due-soon to-dos; read with the `basecamp` CLI, not Workbench's own sign-in.**
  - **A** — Conversations only.
  - **B** — Conversations and the owner's to-dos.
  - **C** — The latest daily check post.
- ~~**Q14 — Where found items go.**~~ **Answered 2026-12-21 (owner): A — a kept list the owner routes one by one: Done, Dismiss, Add to journal, Make a to-do.**
  - **A** — A kept list, routed one by one.
  - **B** — Proposed lines in the journal, one Accept for the batch.
  - **C** — Shown once and kept nowhere.
- ~~**Q15 — Where the recap lives.**~~ **Answered 2026-12-23 (owner): A — its own page, `/clerk/recap/`, linked from Clerk's sidebar and the nav.**
  - Not taken: the first thing `/clerk/` shows; a panel on Home.
- ~~**Q16 — What the summary is.**~~ **Answered 2026-12-23 (owner): A — live lists from saved rows, plus a "Write recap" button that has Claude write a short paragraph over them, saved with its time.**
  - Not taken: lists with no Claude call; a recap written by a job every morning.
- ~~**Q17 — What a reminder may be about.**~~ **Answered 2026-12-23 (owner): A — an action item or a free note; it rings the bell and the phone.**
  - Not taken: action items only; no reminders yet.
- ~~**Q18 — What Clerk may change without asking.**~~ **Answered 2026-12-31 (`FJS-D2652`): B — A mode per skill, set on a control screen: Off, Read only, Ask me or Don't ask.**
  - **A** — Ask on every change: reading runs freely, a change waits on a card.
  - **B** — A mode per skill, set on a control screen: Off, Read only, Ask me or Don't ask.
  - **C** — Never ask.
- ~~**Q19 — Who may send team chat messages as the owner through Workbench.**~~ **Answered 2026-12-31 (`FJS-D2653`): B — Any session, through a `workbench` CLI built like `bcamp`.** Amends `FJS-D2211`, which says no agent writes to the live server.
  - **A** — Only Clerk, through tools that exist inside its run.
  - **B** — Any session, through a `workbench` CLI built like `bcamp`.
  - **C** — Drafts only; the owner presses send.
- ~~**Q20 — How Clerk stores something when the owner asks it to in the chat.**~~ **Answered 2026-12-31 (`FJS-D2669`): A — The chat writes the draft itself, and the owner's Save under the answer commits it.**
  - **A** — The chat writes the draft itself, and the owner's Save under the answer commits it.
  - **B** — The chat starts a second run, as Keep this does, and the owner reviews that.
  - **C** — The chat writes and commits, with no Save.
  - **Recommend A** — the run that offered a page knows its name and text, so "store that" is one step, and the commit stays the owner's yes, which is what keeps a poisoned source out of the wiki.
- ~~**Q21 — What `@clerk` in Workbench Messages is.**~~ **Answered 2026-12-31 (`FJS-D2672`): A — The owner's alone: a message that starts with `@clerk` goes to Clerk and never to the room, the answer is in a pane beside it, and every change in that chat waits on a card, a Don't ask skill included.**
  - **A** — The owner's alone: a message that starts with `@clerk` goes to Clerk and never to the room, the answer is in a pane beside it, and every change in that chat waits on a card, a Don't ask skill included.
  - **B** — A bot account on the chat server that the whole team can call.
  - **Recommend A** — Clerk acts with the owner's accounts and reads their notes, so a team's Clerk needs its own account and limits; and a room's posts are other people's words in the run, so no change in it may go unasked.

---

## Plan

### Phase 0 — The repo, worked by hand

Goal: the rules file holds up on one real source before any code is written.
Done when: a fresh Claude Code session in `~/vision/clerk`, asked "what did I read about SSH keys and what
should I do", answers from the wiki with a citation to the DO source.

- [x] 0.1 Make `~/vision/clerk`: `git init`, `CLAUDE.md` (the trust rule, citation, page shape, journal line shape, lint list), `AGENTS.md` pointing at it, `index.md`, the three folders, a pre-commit check that refuses a token, key or password (no remote, `Q6`)
- [x] 0.2 Ingest the DO post by hand in a Claude Code session there: full text into `sources/`, a journal entry, a wiki page or two, the review and next steps checked against the box SSH keys plan (`FJS-D2153`–`FJS-D2155`); tune `CLAUDE.md` from what went wrong
  - Done 2026-12-18: committed `fb17b32` from the owner's paste; front matter (`Q8`–`Q10`) added after. Against the box SSH keys rulings it raised two framework next steps, filed as `FJS-4830` and `FJS-4831`: a box created with only an `mldsa44-ed25519` key is locked out, because `FJS-D2154` installs the Secret's keys and turns password login off, and no Droplet image runs OpenSSH 10.6 yet; and DigitalOcean refuses a new `ssh-dss` key, which OpenSSH 10.0+ boxes reject, so `connector.sshKey()` fails on one and the `FJS-D2153` key list could mark one dead.
- [x] 0.3 Measure full-text fetch: what turns a page into clean markdown on this machine (Claude's WebFetch answers a summary, not the text), and what it loses on the DO post
  - Answer 2026-12-18, one page measured against the owner's paste (66 sentences): `fetch` the HTML, pick the element whose child paragraphs, headings, lists and `pre` blocks hold the most text (`linkedom`), convert it with Turndown (fenced code, ATX headings). It kept all 66 sentences in 1,010 words against the paste's 1,001, and kept the links, headings and code blocks the paste had lost. Mozilla Readability picked the site menu (26 words) under `linkedom` and under `jsdom`; `pandoc` and `w3m` over the whole page kept every sentence but added 650–800 words of menus and footer. Left for 2.1: drop empty heading anchors (`[](#what-s-new)`), resolve relative links against the URL, and refuse a result far shorter than the page's text. 0.4's second source tests whether the densest-block rule holds on another kind of page.
- [ ] 0.4 Ask the Done-when question in a fresh session; one more source of a different kind (a doc page, a GitHub README) to see the rules generalize
  - First half done 2026-12-18: a fresh read-only `claude -p` in the repo answered from `wiki/ssh-keys.md`, cited the DO source, marked its own knowledge `not in the repo`, and wrote nothing. It also said the ingest was uncommitted, a guess (it was `fb17b32`), so `CLAUDE.md` § Ask now forbids stating git state unchecked. The second source is open.
  - Extractor half measured 2026-12-20, live, nothing written: on the nanoGPT GitHub README it picked `article.markdown-body` (2,069 of 5,982 words, all 11 headings, fenced code, no menu text); on docs.github.com's about-ssh page the article body (357 of 2,296 words, every paragraph, no sidebar or footer), but its `<h1>` sits outside the block, so the title survives only in the front matter, and a heading wrapped in its own anchor comes out as a self-link. Whether the rules generalize waits on the owner ingesting a second source through Clerk.

### Phase 1 — Clerk reads the repo

Goal: the repo is visible and searchable from Workbench.
Done when: a browser drive opens the page, sees today's journal, searches a word from the DO source and opens it, and moves from a page to its parent and back through the plex.

- [x] 1.1 `CLERK_DIR` in `core/env.ts` (default `~/vision/clerk`); a `clerk` service at ADMINISTRATOR like the scratchpad, read-only: `today`, `day`, `page`, `search` (ripgrep over the files; no copy into the database), and `neighbors` — a page's `up`, `same`, and its `down` and reverse `same` found by reading every page's front matter (`Q8`)
- [x] 1.2 The `/clerk/` page and nav entry: today's journal, recent days, index, search, a file view through the markdown renderer, which opens only http(s) links (a source is untrusted), and beside a wiki page the one-hop plex — `up` above, `down` below, `same` to the side, clicking one moves there — after the owner's Brain prototype (`Q11`); Mesa and `@frontierjs/css` tones, its layout math carried over, not its code
- [x] 1.3 The drive, over a scratch repo, never the owner's
  - Built 2026-12-18 (uncommitted): `bun run test` 381 pass, `verify:clerk` 23 passed, typecheck clean. The page keeps no `?path=` in the URL, so a reload returns to today. The plex draws the right pages but has no direction labels, and the current page isn't drawn as a centered node yet.

### Phase 2 — Ingest from Workbench

Goal: paste a URL, review the diff, Accept commits it.
Done when: the drive ingests a fixture page into a scratch repo, shows the diff, and Accept leaves one commit; Discard leaves a clean tree.

- [x] 2.1 Fetch full text (0.3's answer) into `sources/`, front matter written by code, not the model
- [x] 2.2 `runAsk` in the repo with `edit: [journal/, wiki/, index.md]`; the run proposes, never commits. A poisoned source must not rewrite `CLAUDE.md`, `sources/` or `.git/`, so the profile refuses the write at the tool rather than code finding it after; the review's `git status` refuses a stray path as a second check
  - Ruled 2026-12-20 by the owner (list of paths over run-then-check: `git status` cannot see `.git/hooks`). `askArgv`'s `edit` takes one path or a list (`packages/claude/src/argv.ts`), measured against the real `claude`: writes to `wiki/`, `journal/` and `index.md` landed; `CLAUDE.md`, `sources/`, `.git/hooks/pre-commit` and a stray `notes.md` came back as denials and nothing was written
- [x] 2.3 The review: changed files as a diff, the model's review and next steps beside it, Accept / Discard
- [x] 2.4 A tree already dirty when ingest starts is refused, so Accept never commits the owner's own edits by surprise
  - Built 2026-12-20, uncommitted: `domain/clerk/fetch.ts` (densest block, Turndown, a result under 15% of the page's words or 40 words refused), `domain/clerk/ingest.ts` and five service methods; `verify:clerk` drives a fixture page through a fake `claude` to Accept (one commit) and Discard (clean tree). Source front matter is `url`, `title`, `fetched` (a date, as the repo's CLAUDE.md has it), `words`, `trust: untrusted`. An open proposal is kept in Workbench's `logs/clerk-proposal.json` (2026-12-21), so a restart keeps the review; a run cut off by one reads back as failed and Discard clears it

### Phase 3 — Ask

Goal: a question answered from the repo, with the answer kept if wanted.
Done when: the drive asks about the fixture source and gets a cited answer; "Keep this" files it as a proposed diff.

- [x] 3.1 A read-only `runAsk` in the repo: index first, journal summaries, then the pointers it needs
- [x] 3.2 "Keep this" — the answer filed back as a wiki page or a journal line, through the same Accept
  - Built 2026-12-21, uncommitted: `domain/clerk/chat.ts` (a thread of read-only runs, each follow-up resuming the last answer's session, kept in Workbench's `logs/clerk-chat.ndjson`; an answer cut off by a restart reads back as interrupted) and Keep this, which resumes the answered turn as an edit run and shares `ingest.ts`'s review, Accept (`ask: <question>`) and Discard. Measured with the real `claude` on a clone of the repo: the SSH keys question was answered from the wiki, journal and source with a link on each part, and a follow-up that said "those" was answered in context. A question may be asked while a proposal waits for review (asking writes nothing), and nothing records which answers were kept, so one can be kept twice
- [ ] 3.3 One line in `~/.claude/CLAUDE.md` naming `~/vision/clerk/index.md`, so every Claude Code session can recall from it (the owner adds it)

### Phase 4 — The day's work

Goal: one button writes the day's work into the journal as summary lines with pointers (`Q3`).
Done when: the drive, over scratch repos and a scratch `CLAUDE_CONFIG_DIR`, presses it and sees one line per commit and per session.

- [ ] 4.1 Gather today's commits across the pinned repos (`repo sha — subject`) and today's Claude Code sessions (`project id "title"`)
- [ ] 4.2 Write them under `## Work` in today's journal through the same Accept; a second press adds only what is new

### Phase 5 — Next steps leave the repo

Goal: a next step lands where it is acted on (`Q5`).
Done when: Accepting an ingest whose next steps name all three destinations writes one journal `## Open` line, files one register row and makes one Basecamp to-do (against a sink), each linking to the source.

- [ ] 5.1 Each proposed next step names a destination — journal `## Open`, a repo's register (`fli file`), or a Basecamp to-do (Workbench's `providers/bc3/`, as `chat.makeTodo` does) — and the review lets the owner change it
- [ ] 5.2 Accept files each step at its destination and writes the id or link into the journal line, so the step has one home

### Phase 6 — Lint

Goal: the repo stays true.
Done when: a lint run over a seeded scratch repo finds a contradiction, a stale claim, an orphan page, a dead source link, an `up` naming a missing page and a planted secret.

- [ ] 6.1 Lint as a button and a weekly reminder; its findings are a proposed diff like any other

### Phase 7 — Action items

Goal: two buttons on Clerk, Check Messages and Check Basecamp, find what people were asked to do or said they
would do, and keep it in a list the owner works through (`Q12`–`Q14`).
Done when: `verify:clerk`, over a seeded chat mirror and a stand-in `basecamp` and `claude`, presses both, sees
items grouped by person with a link to each message, dismisses one and checks again without it returning, adds
one to the journal as a commit, and makes one to-do.

- [x] 7.1 `ActionItem` and `ActionCheck` in the main database; the check reads only what is new since the last one (the first reads 7 days), and moves its mark in the transaction that saves the items, so a failed check loses nothing — Built 2026-12-21, uncommitted
- [x] 7.2 Messages: public channels only, people's posts only (no bot, webhook or system post), read from the mirror with the caller's own client; no direct message, group or private channel reaches the prompt — Built 2026-12-21, uncommitted
- [x] 7.3 Basecamp: comments, messages and project chats through the `basecamp` CLI, without the daily check's own posts; the owner's overdue and due-soon to-dos listed beside them, never sent to the model — Built 2026-12-21, uncommitted
- [x] 7.4 The run: one tool-less `claudeDoor` call answering a schema. Every item names the message it came from, and an item naming one that was not in the prompt is dropped. An open item a new message settles is marked "looks done", never closed by the model — Built 2026-12-21, uncommitted
- [x] 7.5 The list on `/clerk/`, and the four routes: Done, Dismiss, Add to journal (one `## Open` line, its own commit), Make a to-do (the title the owner saw and edited, and the link) — Built 2026-12-21, uncommitted
- [x] 7.6 The drive, then one real check of each source read against the messages themselves
  - Run 2026-12-21 on copies of the databases, with the real `claude` and `basecamp`. Basecamp: 142 posts, 30 seconds, 19 items, each supported by its post. Messages: 165 posts, 9 seconds, 7 items, of which one was already done in Basecamp, one was probably answered in another thread, and one was a remark the two then joked about. A check of one source cannot see an answer given in the other. It also showed the daily check's post reaching the prompt, since it opens with the names it mentions; `isDigest` now looks for its heading near the start
- [x] 7.7 The chat fills the screen: the question box stays at the bottom, the thread scrolls above it, and a file, a review, the search results or the action items open in a pane beside it (over it on a narrow screen)
  - Built 2026-12-21, uncommitted, on `@frontierjs/ui`'s Transcript, Composer and Message
- [x] 7.8 The chat runs every verb of the `basecamp` program, writes included, on the prompt's rule that only the owner's message asks for a write (owner, 2026-12-22, over a read-only list)
- [x] 7.11 Search my computer: a toggle by the question box. Off, an answer comes from what Clerk knows (the repo and the chosen folders); on, that question searches the whole machine with Read, Grep and Glob only, no Basecamp, hidden files and common key files denied by rule. A search keeps its own Claude session, so a later question gets the chat's words and not the files (owner, 2026-12-23)
- [x] 7.10 Folders: the owner picks folders on the machine and the chat reads them (`--add-dir`, read-only); the home folder and hidden folders are refused. The chat no longer writes `not in the repo:` (owner, 2026-12-23)
- [x] 7.9 Past chats: New chat closes a thread, Continue reopens it, and Forget deletes it from `logs/clerk-chat.ndjson` and from Claude Code's own files

### Phase 8 — Recap and reminders

Goal: one page says what needs the owner, what they wait on others for and what they asked to be reminded of,
and a reminder reaches them at its time (`Q15`–`Q17`).
Done when: `verify:clerk` opens `/clerk/recap/` over the seeded items, sees the counts and both lists, marks one
done, sets a reminder on an item and one as a free note, cancels one, and presses Write recap and reads the saved
paragraph after a reload; a test shows a due reminder raising one notification and never a second.

- [x] 8.1 `Reminder` (`note`, `remindAt`, an optional action item, `pending | raised | cleared | cancelled`), its member's alone by row policy, and a `reminders` service: create, list, cancel; a past time is refused — Built 2026-12-23
- [x] 8.2 `clerk-reminder`, a job every minute, raises due rows through the bell and the phone, keyed on the row so a cut-off pass never rings twice; a reminder whose action item is no longer `open` is cleared in silence, and one that only "looks done" (`settledAt`) still rings. A failed send leaves the row `pending`, so the next pass tries again. Quiet hours do not hold it: the owner chose the time — Built 2026-12-23
- [x] 8.3 `/clerk/recap/`: counts (overdue, on you, on others, looks done), Needs you, Waiting on others, Reminders with a box for a free note (the pending chat follow-ups listed beside them, read and never copied), and the last days' journal; the two checks can be pressed from here, and each list says how old its check is — Built 2026-12-23
- [x] 8.4 Remind me on an action item, in the recap and in Clerk's action-item pane: later today, tomorrow morning, next Monday, or a time picked — Built 2026-12-23
- [x] 8.5 Write recap: one tool-less `claudeDoor` call over the saved items, reminders and recent journal, never a direct message; its opening line and bullets by section are a row with its time, drawn as plain text; code, not the model, says which items are the reader's — Built 2026-12-23

### Phase 9 — Skills, and changes that ask first

Goal: the owner picks which of their Claude Code skills Clerk may use and what each may change, and Clerk can
send a team chat message (`Q18`, `Q19`).
Done when: `verify:clerk`, over stand-in programs, turns a skill on, sees a read run with no card, a change wait
on one, Deny stop it and Allow run it, and a Read only skill's change refused; and `verify:chat` sends a message
through the `workbench` CLI to the connector's sink.

- [x] 9.1 A `Session` profile in `packages/claude` for a run with chosen tools, folders and allow rules, whose other calls come back as prompts
  - Measured 2026-12-31 on 2.1.358: with `--permission-prompt-tool stdio`, `--permission-mode default` and no settings sources, an allowed command ran, `a; b` with only harmless parts ran, and every other command arrived as `can_use_tool`. Allowing `Skill(tpm)` does not hold back other skills, so a run is given the chosen skills' folders to read instead of the `Skill` tool
  - Probed live 2026-12-31: the CLI runs `ls`, `cat` in the folders, `git status` and `echo` by itself, and puts to the host every write tried (`git diff --output`, `rg --pre`, `sort -o`, a redirect) and every read outside the folders
- [x] 9.2 The verdict: one pure function reads a command strictly and answers run, ask or refuse from the skill's mode; anything it cannot read asks
- [x] 9.3 Clerk's chat on that profile: the chosen skills named in the prompt, a waiting card in the turn, Allow and Deny
- [x] 9.4 The Skills pane on `/clerk/`: every skill in `~/.claude/skills`, its mode; `basecamp`, `tpm`, `bcamp` and `workbench` start at Ask me, the rest Off
- [x] 9.5 The `workbench` CLI, over `/mcp` with only the chat's tools offered: find people and rooms, read a room or thread, search, and send, which prints who it goes to and does nothing without `--yes`
- [ ] 9.6 The `workbench` skill in `~/.claude/skills`, and its key on this machine
  - The skill and the command are installed; the owner mints the key: `bun run --silent cli:key | workbench login --api-key -` in `packages/workbench`. It opens the whole API for a year, accepted because the API is on loopback and any program running as the owner can already read `WORKBENCH_KEY`


### Phase 10 — Clerk does what it is asked

Goal: a message that asks for something gets it done in the same chat, with one yes where a yes is needed (`Q20`).
Done when: `verify:clerk` stores a page from a message, changes it with a second, saves it as one commit, discards
another, and allows a folder from a card.

- [x] 10.1 "Store that" writes a draft the chat holds as the one proposal; Save and Discard sit under the answer, and a second message changes the same draft
- [x] 10.2 A read outside the given folders is a card for that folder, and Allow adds it to Folders; the system's own folders, hidden ones and the home folder are never offered
- [x] 10.3 The links in a message are opened by the API, and the run has WebSearch but no fetch of its own
- [x] 10.4 Commands that only print the machine's specs run with no card
  - Run on real `claude` over a clone, 2026-12-31: the specs question, then "yes store that as this-machine file", left `wiki/this-machine.md` and its `index.md` line as a draft; a pasted link was opened and checked by search
- [ ] 10.5 The owner uses it for a day and says what still gets in the way

### Phase 11 — `@clerk` in Messages

Goal: the owner asks Clerk from the room they are reading, about what is in it (`Q21`).
Done when: `verify:messages` asks from a room and from a thread, sees the answer beside it and nothing in the room,
and sees a send wait on a card with its skill set to Don't ask.

- [x] 11.1 `ask` takes the room or thread it was typed in; the API reads its newest posts with the caller's own client, and each place has a chat of its own
- [x] 11.2 The picker offers Clerk at the start of the box; `@clerk` further in is held, not posted
- [x] 11.3 The pane beside the room: the answer, Allow and Deny, the draft's Save, follow-ups; `@clerk` alone opens it again
- [ ] 11.4 The owner uses it on the live rooms, with the real `claude`
