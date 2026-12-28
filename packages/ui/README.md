# @frontierjs/ui

Mesa components over [`@frontierjs/css`](../css), across forms,
display, layout, overlay and feedback.

```bash
bun add @frontierjs/ui @frontierjs/css @frontierjs/mesa
```

```js fragment
import '@frontierjs/css'
```

```html
<body class="theme-default">
```

```svelte
<script>
  import Button from '@frontierjs/ui/components/forms/Button.mesa'
  import Alert  from '@frontierjs/ui/components/feedback/Alert.mesa'
</script>

<Alert tone="warning" title="Heads up">Your trial ends Friday.</Alert>
<Button tone="danger" onclick={remove}>Delete</Button>
```

**`onclick`, on an element and a component alike** (VISION rule 23). A handler
reaches a component as a plain callback prop, and a component's own events are
spelled the same way, `onpaid={fn}`. A guard modifier compiles into the value
the component is handed, so `<Button onclick|preventDefault={save}>` works
through the kit's forwarding; `once`, `passive` and `capture` are refused on a
component, which has no listener of its own. `on:click` and `@click` do not
compile.

---

## The split

`@frontierjs/css` ships **zero JavaScript**. That is deliberate, and it is
exactly the line between the two packages:

| | `@frontierjs/css` | `@frontierjs/ui` |
| --- | --- | --- |
| Owns | how it looks, what the markup *is* | keyboard, focus, ARIA, state |
| Ships | plain CSS, no build step | `.mesa` components |
| Answers | "what is a Card" | "how does this Modal trap focus" |

A stylesheet cannot give you a focus-trapped dialog, a roving-tabindex
tablist, a combobox, or a toast queue. This package is that half. Every
component here draws itself with the css vocabulary and adds only behavior.

**There is no second design system here.** No color maps, no size scales, no
`tokens.css`. A component that wants to be red does not carry a red — it takes
a tone.

A `size` prop is the component's own scale. Where it only sets a font size
(Button, Badge, Pill, Kbd, Mono) it writes a `.text-*` class, so
`class="text-xs"` from the caller overrides it (`FJS-D1782`).

## Tones

Seven, from the css package, and they work on everything:

`primary` · `secondary` · `muted` · `info` · `success` · `warning` · `danger`

```svelte +mesa
<Button tone="danger">Delete</Button>
<Badge tone="success">Paid</Badge>
<Card tone="warning">Card expiring</Card>
<Alert tone="info">Scheduled maintenance Sunday.</Alert>
```

Fill and text color are both derived from the tone's luminance, verified at
zero WCAG AA failures across all 42 tone × theme combinations — so there is
never a text color to pick. The browser drive also walks every term of
`@frontierjs/toolbelt/aria` over the rendered component — the role on its
carrier, each required relationship resolving to an element, each tracked
state reported where it holds (`test/browser/specs/aria.spec.mjs`).

`utils.js` exports `tone(name)`, which answers one of the seven or `''`
(untoned). A hue (`red`) or another kit's word (`error`) is not a tone, so a
typo renders in the component's own default instead of silently wrong. The
toast and alert stores write the tone: `toasts.error()` stores `danger`, and
`said.update('danger', message)` settles a toast with it.

## Treatments

Tones and treatments are different kinds of class in the css package, and they
compose freely, so Button takes each as its own prop:

```svelte
<Button treatment="outlined" tone="danger">Delete</Button>   <!-- red outline -->
<Button treatment="ghost">Cancel</Button>
<Button treatment="link">Learn more</Button>
<Button tone="primary" loading>Saving</Button>
<Button square aria-label="Delete"><IconTrash /></Button>
```

`CopyButton` takes `treatment` too, defaulting to `ghost`.

## What's in the box

**forms** — `Form` `Button` `Field` `Fieldset` `Label` `Input` `Textarea`
`Select` `Checkbox` `Switch` `RadioGroup` `ColorInput` `NumberInput` `Slider` `Thresholds` `SignaturePad` `Combobox`
`MultiSelect` `DatePicker` `DateTimeInput` `MoneyInput` `JsonInput` `CodeInput` `FileUpload`

**display** — `Badge` `Pill` `Tag` `Dot` `Kbd` `Mono` `Divider` `Breadcrumbs`
`Pagination` `Steps` `SectionHeader` `Callout` `EmptyState` `CopyButton` `ExportButton` `Code`
`Avatar` `AvatarGroup` `AttachmentList` `FileType` `Stat` `StatCard` `Table` `Bar` `Sparkline`
`AccountStatus` `SignatureView` `Json` (read, or `editable`) `ThemeSwatch` `ThemePicker`
`LiteVideo` `ImageCompare` (give a container sized by its content a width, or it is empty until its lazy pictures load)

**layout** — `Shell` `Card` `Accordion` `AccordionItem` `Tabs` `TabList` `Tab` `TabPanel`

**overlay** — `Modal` `Drawer` `Window` `Popover` `Tooltip` `HoverCard` `DropdownMenu`
`DropdownItem` `DropdownGroup` `DropdownSeparator` `DropdownSubmenu` `CommandPalette`
`ConfirmationPopover` `ConfirmPanel` `ConfirmProvider`

**feedback** — `Alert` `AlertProvider` `Toast` `Toaster` `Progress` `Ring` `Spinner`
`Skeleton`

**stores** — `toastStore` `alertStore` `commandPaletteStore`

## A destructive action confirms itself

Mount `<ConfirmProvider />` once near the root, beside `<Toaster />` (an app
framed by `Shell` passes it `confirm` and `toasts` instead). After that
any element asks for a confirmation by writing an attribute — no wiring, no
component, and it works on an element this kit does not own:

```html
<button class="btn danger" data-confirm="Delete this order?"
        onclick={() => remove(order)}>Delete</button>

<a href="/leave/" data-confirm data-confirm-title="Leave the workspace?"
   data-confirm-label="Leave">Leave</a>
```

One listener, at the document, in capture phase — so the guarded handler does not
run while the question is open. Confirming re-fires the click, which covers a
delegated handler, a form submit and an anchor with one mechanism. Wording comes
off the element (`data-confirm-title`, `data-confirm-label`, `data-confirm-tone`);
a valueless `data-confirm` takes the provider's defaults, which is where an app
sets its own house wording once.

`ConfirmationPopover` is the same panel with a trigger of its own, for a
confirmation a component wants to own. Both render `ConfirmPanel`, so there is one
confirmation in this kit and not two (`FJS-D115`).

There is no `themeStore` here. A theme in `@frontierjs/css` is a class of
inheriting tokens, and applying it before first paint needs a script in
`<head>` that only the build can write — so the switch belongs to
`@frontierjs/sierra/theme`, and this package would only ever have been a second
answer to it.

## Forms know what they are editing

`<Form>` takes a resource and derives the rest. It owns the four things every
form needs beyond its inputs — whether it is in flight, whether anything
changed, what the server said about each field, and not submitting twice:

```svelte
<Form resource={leads} ondone={r => goto(`/leads/${r.id}`)} />
```

Nothing there states what a Lead is. `createResource('leads')` read that from
`db/schema.lite`, so the form generates its fields: `email` arrives labeled,
`required`, `type="email"`, with its `@length` as `maxlength` — and if the write
is rejected, the message lands under that control without anyone routing it
there. The form puts the rules and the error map in context; each control
resolves its own.

**A hand-written form writes the record itself.** Controls inside `<Form>` get
their label, rules and error from the schema, but the typed value reaches the
record only through the callback you hand them; an `Input` given a `name` and nothing
else shows the typing and submits what `make()` seeded:

```svelte
<script>
  let draft = leads.make()
  const write = (name, value) => { draft = { ...draft, [name]: value } }
</script>

<Form resource={leads} bind:record={draft} ondone={r => goto(`/leads/${r.id}`)}>
  <Input name="email" value={draft.email} oninput={(e) => write('email', e.target.value)} />
  <Button type="submit">Save</Button>
</Form>
```

Each control's callback is different — `oninput` hands the event, `onvalue` a
value — and `AGENTS.md` § Forms tabulates them.

**A form can save itself.** `autosave` turns on a quiet window — `true` for the
kit's own, or a number of ms — and the form writes once the typing stops:

```svelte
<Form resource={leads} record={lead} autosave bind:autosaveState={saving} />
```

It is not a submit and does not pretend to be one. It reveals nothing, so a
timer never speaks for a field the person has not visited; it fires
`onautosaved` rather than `ondone`, so a drawer that closes on `ondone` cannot
shut itself under somebody still typing; it does not retry a refusal, because
the next keystroke is the retry; and pressing the button disarms it. A CREATE is
refused by name — there is no id to patch, and a timer that makes rows makes one
per pause. `flushAutosave()` on the imperative api sends what is waiting, for
the screen that is being dismissed.

**A `DateTime` column gets `DateTimeInput`**, and it is the one control where
the value on screen is not the value on the wire. Litestone stores an instant;
`<input type="datetime-local">` has no zone at all, so the component converts
at each edge and names the zone it is showing you. Its callback is
`onvalue(iso)` rather than `oninput` — a handler reading `e.target.value` would
get the wall clock, which is the one thing that must never reach the column. A
`Date` column has no zone to lose and stays a plain `type="date"`. The zone is
the browser's own unless `timeZone="America/Chicago"` names the one the app
works in, so the box reads the same hour as the app's own labels.

```svelte
<DateTimeInput
  name="scheduledFor"
  value={record.scheduledFor}
  onvalue={(iso) => record.scheduledFor = iso}
/>
```

**A `@money` column gets `MoneyInput`**, for the same reason one unit over: the
column holds cents and the box holds dollars, converted by the currency's own
exponent — two places for USD, none for JPY, three for KWD. More decimals than
the currency has is refused rather than rounded, and `12,50` is refused rather
than read as 1250. A `@money(field: currency)` column converts by its row's
code, and changing that code keeps the amount on screen.

```svelte
<MoneyInput name="total" value={record.total} onvalue={(cents) => record.total = cents} />
```

`bind:` is not used there on purpose: a component binding takes a writable
top-level `let` in the caller, so a field of a record is written back through
the callback.

**A one-way `value` is where a control starts, not what it must show** — the
same as a native `value` (`FJS-D380`). A pick changes what is on screen whether
or not the app keeps it, so a screen whose writes can be REFUSED — a workflow
that allows some moves and not others, a server that says no — keeps a draft
and puts it back:

```svelte
<script>
  let draft = issue.stateId
  $: issue.stateId, () => { draft = issue.stateId }   // the row moved elsewhere

  async function move(to) {
    try { await issues.patch(issue.id, { stateId: to }) }
    catch { draft = issue.stateId }                    // refused: show the truth
  }
</script>

<Select name="state" {options} bind:value={draft} onchange={(e) => move(e.target.value)} />
```

With `value={issue.stateId}` instead, a refused pick stays on screen over a row
that never moved, and nothing says so. The kit does not snap back on its own:
a control that returned to its prop after every change would undo every pick a
caller only reads through the form.

**A `type="password"` field draws its own show/hide toggle.** A password box
with no way to read back what was typed is the commonest cause of a sign-in
that fails looking like a wrong credential, and the details are not obvious
enough to leave to each app: only the element's type flips, so the field is
still a password to `Field`, to `Label` and to `autocomplete`, and a mousedown
on the button refuses the default so a click mid-typing does not take the caret
with it. `reveal={false}` turns it off; nothing else has one.

```svelte
<Input name="password" label="Password" type="password"
       autocomplete="current-password" bind:value={password} />
```

**A stated prop always wins**, including a falsy one — `required={false}` beats
a schema that says required, because the resolution asks "was anything said",
not "is it truthy".

### Or write no controls at all

```svelte
<Form resource={leads} />                        <!-- every writable column, in schema order -->
<Form resource={leads} only={['name', 'email']} />
<Form resource={leads} except={['internalRef']} />
```

Each column gets the control its type implies: an enum is a select over its
members, a boolean is a checkbox, `@syntax(md)` is a textarea, any other
`@syntax` is a `CodeInput` in that language, and a foreign key is a **picker**
whose rows come from the relation — no service name written anywhere. Children win: passing any control means you are writing the form, and
`auto` turns generation back on with the generated fields first.

The field list is the last thing a form restates about a model, and a list typed
into a page drifts — a column added to `.lite` stops appearing, and nothing says
so. Which is also why a column the kit has no control for (an array) is
**warned about by name** rather than quietly skipped.

The table that decides all of this lives in `@frontierjs/sierra`
(`field-rules.js`) and is reached through the resource, so a generated form and
a hand-written one cannot disagree about what a `Float` is.

### Contributing a control

The kit ships a control per field rule — select, picker, combobox, multiselect,
checkbox, textarea, input, json, file, geo, money and datetime — so the columns it cannot place — a list of a
declared `type`, a `@scale` number, a rating, a rich editor — are controls your app owns. Two
registrations, in one place, at startup:

```js fragment
import { registerControl }     from '@frontierjs/sierra/resource'
import { registerFormControl } from '@frontierjs/ui/controls'
import Rating from './Rating.mesa'

// which columns get it — a name, a whole descriptor, or null to decline
registerControl('rating', (rule, { field }) => (field === 'rating' ? 'rating' : null))
// what that name renders as
registerFormControl('rating', Rating)
```

Two because the two halves live on opposite sides of a dependency rule: Sierra's
table has to run in plain Node — a test, a prerender and a snapshot all ask it
which control a column gets — and this kit peers only on mesa and css, so it
cannot import Sierra. A name is the only thing that crosses.

With no `props` builder your component is handed
`{ name, field, value, onvalue, options }`. Put `name` on the element that emits
input: that is what the form's dirty tracking and its blur-reveal watch.

A registered name **replaces** a built-in of the same name, so
`registerFormControl('select', MyCombobox)` swaps every generated select in the
app. The last registration is the first asked, which is why an app beats a kit
it imported. A `readOnly` column is never offered — `@system`, `@computed`,
`@generated` and `@from` are the schema saying the value is not the caller's to
write, so a control over one is a form that cannot submit.

**Standing alone, nothing changes.** Every control works outside a form exactly
as it did; an absent form resolves to `undefined` and each fallback is what the
component did before.

What `<Form>` deliberately does not do is validate. The resource does that
(coercing, blank-stripping and checking against the schema are on by default),
and this only renders what came back. Nor does it build the error map: that is
`resource.fieldErrors(err)`, one owner in sierra, because a failed write
arrives in three different shapes and two copies of that unwrapping would
drift.

Two escape hatches, both narrow. `onsubmit` replaces the request and nothing
else — the in-flight state, the error mapping and the dirty tracking still
apply. `mapErrors` replaces only the unwrapping. Neither turns the rest off.

| Bind | What it is |
| --- | --- |
| `errors` | `{ [field]: message }` — replaced, never mutated |
| `formError` | the failure no field could render |
| `submitting` `dirty` `submitted` | the state machine |
| `submit()` `reset()` `clearErrors()` | via `bind:this` |

## Pasting and dropping files

`@frontierjs/ui/paste` reads the files a paste or a drop carries (`FJS-D2364`):

```js
import { filesOf, pastedFiles, fitImage } from '@frontierjs/ui/paste'

const files = filesOf(e.dataTransfer)                 // a drop; sync
const files = await pastedFiles(e, { read })          // a paste; may throw
const blob  = await fitImage(file, { edge: 1568, maxBytes: 1_000_000 })
```

`pastedFiles` returns the files on the event; for an empty event (a screenshot in
WebKitGTK, the Tauri shell on Linux) it calls the host's `read()` or else reads
`navigator.clipboard`. It never reads the clipboard when the paste has text, and it
cancels the default only when there is no text, so text still pastes. A refused
read throws. `fitImage` scales to `edge` and encodes PNG, or JPEG on white over
`maxBytes`; the numbers are the caller's. `<Composer onfiles={(files, error) => …} />`
does the wiring for a message box, and calls `onfiles([], error)` on a refusal.

## The platform does the work

Where the browser already has the behavior, these components use it instead
of reimplementing it. That is not a style preference — each one deleted a real
bug:

| Component | Built on | What that replaced |
| --- | --- | --- |
| `Modal`, `Drawer` | `<dialog>` + `showModal()` | a hand-rolled Tab focus trap that could not make the background inert |
| `Accordion` | `<details>` / `<summary>` | a button with `aria-expanded` and a grid-rows animation |
| `Progress` | `<progress>` | a div with `role="progressbar"` and three ARIA attributes to keep in sync |
| `Bar` | `<meter>` | a `<progress>`, which a screen reader announces as a task and not as a reading |
| `Switch` | `<input type="checkbox">` | a `<button role="switch">` that no form ever submitted |
| `RadioGroup` | real radios + `:has(:checked)` | a selected-state class beside the checked state |
| `Fieldset` | `<fieldset disabled>` | `opacity` + `pointer-events: none`, which a keyboard user tabbed straight through |
| `Select` | the UA's own chevron | `appearance: none` plus a hand-drawn arrow |
| `FileUpload` | a real `<button>` dropzone | `role="button"` plus a keydown handler that also scrolled the page on Space |
| `Table` | a `<button>` in the `<th>` | `onclick` on the `<th>`, which no keyboard user could reach |
| `Tabs`, `Breadcrumbs` | `[aria-selected]`, `[aria-current]` | an `.active` class that could disagree with what was announced |

`Tooltip` moved the other way for the same reason: it is now anchored rather
than portaled, because the anchored form is what carries `aria-describedby`
and shows on focus. A portaled tooltip escapes `overflow: hidden`; it also
announces nothing. Reach for `Popover` when you genuinely need to break out of
a scroll container.

## Escape hatches

Every component takes `{class}`, and it **merges** with the component's own
classes rather than replacing them:

```svelte
<Button class="my-thing">Save</Button>
<!-- → <button class="btn primary my-thing"> -->
```

Your own stylesheet is unlayered, and unlayered CSS beats every cascade layer
in `@frontierjs/css`, so overriding needs no `!important` and no specificity
ladder.

**Every component also forwards the attributes it does not declare** — `id`,
`data-*`, `aria-*`, `title`, anything:

```svelte
<Mono id="token" data-test="api-token">fjs_8x92…</Mono>
<!-- → <code class="…" id="token" data-test="api-token"> -->
```

The caller wins: an attribute the component sets itself is replaced, not
duplicated, so `<Breadcrumbs aria-label="Sections">` overrides the default.

**Where it lands is not the same everywhere, and the difference is the point:**

| Tier | The attributes go on |
| --- | --- |
| display · layout · feedback · overlay | the outermost element — the same one `{class}` lands on |
| form controls | the **control** (`<input>`, `<select>`, `<textarea>`), not the `.field-group` wrapper |

A form control is addressed by a `<label for>` and pointed at by
`aria-describedby`, so an id or an aria attribute on the wrapper would name the
wrong element. Two departures, each stated in the file: `FileUpload` puts them
on the visible dropzone rather than the visually-hidden `<input type="file">`,
and `DatePicker` has no control of its own — its trigger is whatever you put in
the slot — so they go on the wrapper.

Where a component **declares** `id` it means something else and the attribute
never reaches the DOM as an id: `Toast` (the identity the store dismisses by),
`Tab`/`TabPanel`/`AccordionItem` (which name a pairing and render as
`id="tab-{id}"`), `Label`/`Field` (the id of the control being labeled) and
`Tooltip` (the generated tooltip id). Address those with a `data-*` attribute.
`test/attributes.mjs` holds the whole contract, exceptions included.

## Tests

```bash
bun run test     # inside this package
```

Five suites, and the split matters:

- **`test/compile-all.mjs`** — every `.mesa` compiles *and* the emitted
  JavaScript parses. Those are different claims: Mesa can report zero errors
  and still emit a module that throws on load.
- **`test/render.mjs`** — renders a component from each tier and asserts the
  css vocabulary reaches the DOM, and that no utility class has crept back in.
  This is the suite that would have caught the original problem, where most
  of the kit was styled with Tailwind/Uno classes that nothing in this
  repo generates — so every one of them rendered unstyled while compiling
  perfectly.
- **`test/attributes.mjs`** — every component forwards its caller's attributes,
  the caller's value replaces the component's own, and `id` lands wherever it
  is not a declared prop. Renders every one; the ones it cannot render are named
  with the reason rather than filtered out, so nothing goes quiet. Almost the
  whole kit dropped every undeclared attribute before it existed.
- **`test/form.mjs`** — `<Form>` and the form context. Asserts the claim that
  makes the component worth having: a control handed nothing but a `name` comes
  out labeled, constrained and carrying its server error. Covers the wiring,
  not the state machine — the machine's inputs are pinned in sierra's
  `resource-validation.test.js`, and the whole of it in `example/`'s
  `bun run verify`.
- **`test/browser/`** — the kit drive: a server that compiles each `.mesa` on
  request behind an import map, and Chrome over CDP. It needs Chrome on PATH or
  `$FRONTIER_CHROME`, and it is where everything this kit adds over
  `@frontierjs/css` is actually asserted — a focus trap, a calendar changing
  month, a dropzone taking a file, ⌘K, a toast settling in place. Input goes
  through the browser's own pipeline, because a dispatched `KeyboardEvent` is
  not trusted and moves no focus. Covering a component costs a fixture and a
  spec; the run reports which components no spec has opened.

## Toasts

```js fragment
import { toasts } from '@frontierjs/ui/stores/toastStore'

toasts.success('Saved')

const said = toasts.loading('Sending…')
try   { await send(); said.update('success', 'Sent') }
catch (e) { said.update('danger', e.message) }
```

`loading()` answers `{ id, update(type, message, duration?), dismiss() }` and
settles the same toast in place, so one notification covers a whole action. A
loading toast carries a spinner and does not dismiss itself; settling it gives
it a lifetime. Settling one the reader already dismissed answers `false` and
does not put it back.

## Status

Alpha, zero production consumers. Compiled, rendered, and **driven in a real
browser** by `test/browser/` and by `example/`'s two drives — see
`PROJECT_STATE.md` for which components each has opened.
