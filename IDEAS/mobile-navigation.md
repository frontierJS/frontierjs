---
id: mobile-navigation
status: proposed
dated: 2026-12-03
---

# Idea — mobile navigation: the screen stack and the gestures that drive it

**Status: PROPOSED, research only.** Dated 2026-12-03. Nothing under
`packages/` changed. This is the groundwork for step 2 of
[`FJS-D689`](../DECISIONS.md#fjs-d689)'s order: *native navigation built from
Sierra's route table*. The research is a field survey made on 2026-12-03, and
two of its claims were checked against primary sources (Tauri PR #16548 and
Ionic's `swipe-back.ts`). Everything else is cited but unconfirmed. Read
**UNCONFIRMED** literally. Q1–Q6 are open. The recommendations were run
through `decision-rules` on 2026-12-03, and Q1 and Q6 are for the owner once
0.1 has been measured. See `VERIFYING.md`.

The question: when `mobile/` wraps `web/` in a Tauri 2 shell, and later
when Mesa paints through the native host (`FJS-D690`, `FJS-D1074`), what moves
a person between screens? What is kept alive behind them, and which gestures
does a finger have? The answer has to be **host-neutral**: the same stack
and gesture rules must run in a WKWebView and on the native host.

---

## Where mobile stands (2026-12-24)

**No FJS mobile app can be built yet.** This section is the one place that
says where the whole mobile effort is; the rest of the file is one part of it,
navigation. [`FJS-D689`](../DECISIONS.md#fjs-d689) set the order in five steps:

| Step | State |
| --- | --- |
| 1 Wrap `web/` in a Tauri 2 shell | **Not started.** `mobile/` is a ruled surface (`FJS-D691`) and `fli` reserves `MOBILE_DIR`. There is no scaffold, `fli` verb, port or `example/mobile` |
| 2 Navigation from Sierra's route table | Research only: this file. Q1–Q6 open, no step ticked |
| 3 The Mesa IR | Built with the terminal backend: [`mesa-ir.md`](mesa-ir.md) |
| 4 The Lynx spike | Done, on Lynx for Web and the Android emulator: `mesa-ir.md` § 9–11 |
| 5 Does FJS own Swift and Kotlin hosts | Ruled no, Lynx stays borrowed (`FJS-D1069`). The backend is `target: 'native'` in mesa (`FJS-D1074`) |

**The native backend** (`mesa-ir.md` § 12) is done through 5.4. Text, color,
layout, `$.measure`, `$.focus`, `$.viewport` and one-finger drag were each
shown on the emulator. 347 of 712 corpus files lowered on 2026-10-16. What
holds it:

- **A native screen has no network on a device** (`FJS-4671`): mesa runs only
  on Lynx's main thread, which has no `fetch`, `WebSocket` or
  `XMLHttpRequest`. Lynx for Web has all three, so mesa's native drive cannot
  see it. Found 2026-11-27 by the etsy prototype's seller screen
  (`fjs-prototypes/etsy`, `mobile/Sales.mesa` and `measure/phone.mjs`).
- 5.5, what `onkeydown` means on a phone, waits on `mesa-ir.md`'s open
  question about whether a handler names a DOM event or a Gesture. 5.6 is
  `touch-action`. `@media` and `<canvas>` have no step.

**A store release waits for offline-first** (`FJS-D689`). Building and running
on a device does not.

**Recommended next, not ruled: step 1, on Android first.** An `example/mobile`
that wraps `example/web`, signs in and reads the API. It reuses the web app,
avoids `FJS-4671`, and needs no Mac. Then measure 0.2; 0.1 needs a Mac and an
iPhone. If native comes first instead, fix `FJS-4671` before 5.5.

**On the laptop:** `~/Android/Sdk` has the emulator, platform-tools and the
`lynx34` AVD. A Tauri Android build also needs an SDK platform, build-tools,
the NDK and Rust's Android targets, and none of those is installed.

---

## What exists

- **Sierra re-renders on back.** `packages/sierra/src/router/index.js` sets
  `history.scrollRestoration = 'manual'`, keeps the window's scroll Y per
  history index (`_scrollPositions`, capped by `SCROLL_MEMORY`) and restores
  it after a popstate. No earlier page stays mounted. An inner scroller's
  position is not kept.
- **`$.transition(fn)` is fire-and-forget.** It wraps
  `document.startViewTransition` (`packages/mesa/src/runtime.js`). Nothing
  ties a transition to a finger.
- **The native runtime makes pointer events from one finger.**
  `runtime-native.js`'s `ENGINE_EVENTS` lowers `pointerdown/move/up/cancel`
  to the host's touch events, so `packages/ui/drag.js` runs as written.
- **A bottom sheet and a drawer already ship in `@frontierjs/css`.**
  `.popover.sheet` / `.sheet-narrow` below md (`FJS-3628`'s ruling) has
  `env(safe-area-inset-bottom)` and an `80dvh` cap; `frame.css` turns the
  sidebar into a drawer below md; `.drawer-handle` sets `touch-action: none`.
  None of them has a drag-to-dismiss or detents.
- **The gesture set is open.** `FJS-D692` cuts the closed set of Gestures only
  after the terminal's table and the phone's both exist.

## Prior art read: `@geajs/mobile`

[dashersw/gea `packages/gea-mobile`](https://github.com/dashersw/gea/tree/main/packages/gea-mobile)
is about 1,700 lines. It appears to be a 2017 hybrid-app library ported to
Gea: a screen stack, a sidebar, tabs, pull-to-refresh and infinite scroll.
Four ideas are worth carrying:

1. **One owner per gesture, locked early.** One root listener decides within
   ~10px whether a touch is a scroll, a back-swipe (it started inside a 50px
   edge strip) or a sidebar drag. It then keeps that answer until the finger
   lifts. This is Invariant 11 applied to gestures.
2. **The screen follows the finger, and release is judged.** The earlier
   screen enters from -30%, the shadow lerps, the finish time scales with the
   distance left, and drags past an edge move at half speed. Its back-swipe
   judges by position only (`clientX < WIDTH/2`), so a fast short flick does
   not complete. Ionic's rule below fixes that.
3. **Earlier screens stay rendered.** Going back reveals the real DOM with
   its scroll and state intact.
4. **Push is separate from replace-root.** `pull(view, canGoBack)` separates
   opening a detail screen from switching a tab.

Not worth carrying: touch events only, UA sniffing, `*:focus { outline: 0 }`,
blanket `user-select: none`, a hardcoded 128px sidebar and `View.WIDTH`,
`setTimeout(dispose, 1000)`, and `document.querySelector('sidebar')`. Its
infinite scroll is a near-bottom trigger with no windowing.

## What the field does now (2026-12)

### Back navigation in a wrapped webview

- **iOS.** WKWebView's `allowsBackForwardNavigationGestures` is off by default,
  and Tauri 2.12.x does not expose it (wry has
  `with_back_forward_navigation_gestures`). Apps turn it on through
  `with_webview` and objc2. It walks `pushState` entries, but it animates a
  **WebKit snapshot** of the earlier entry, not the live DOM. The author's own
  transition then plays a second time on `popstate`
  ([csswg #8333](https://github.com/w3c/csswg-drafts/issues/8333), answered for
  same-document by `NavigateEvent.hasUAVisualTransition`). There can also be a
  blank flash while the remounted page loads. The fix in the wild is to skip
  your own animation on a traverse, or to own the swipe in JS with the flag
  off. The two cannot share the left edge.
- **Android.** Predictive back is opt-in via the manifest
  (`android:enableOnBackInvokedCallback`). From Android 15 its system
  animations show with no developer toggle for apps that opted in. The
  Android 16 default-on conditions are UNCONFIRMED. An always-enabled
  `OnBackPressedCallback` suppresses the back-to-home animation, so it should
  be enabled only while the app has somewhere to go back to.
  ([developer.android.com](https://developer.android.com/guide/navigation/custom-back/predictive-back-gesture))
- **Tauri 2** routes Android Back through webview history, and
  `onBackButtonPress` (`@tauri-apps/api/app`) hands every Back to JS. Its
  callback was always enabled, which killed Android 16's back-to-home.
  **[tauri#16548](https://github.com/tauri-apps/tauri/pull/16548) fixes that:
  merged 2026-11-18, milestone 2.13, not in 2.12.7** (checked 2026-12-03).
- **The OS owns the screen edges** (the iOS edge pan, and Android gesture
  navigation from both edges). A JS swipe starting under ~20px collides with it.
  Whether Tauri exposes `systemGestureExclusionRects` is UNCONFIRMED.

### View Transitions and the Navigation API

- **Same-document:** Chrome 111, Safari 18.0 (iOS too), Firefox 144
  (Oct 2025). **Cross-document:** Chrome 126 and Safari 18.2; Firefox is
  UNCONFIRMED. Chrome Android's version is UNCONFIRMED (caniuse's summary said
  158, which is implausible).
- **Nothing in the platform is finger-scrubbable.** The TPAC 2024 breakout's
  gesture timeline (`gesture(--back-timeline)`,
  [minutes](https://www.w3.org/2024/09/25-css-minutes.html)) is exploratory,
  and its design leaves the action to the UA and only the visuals to the
  author. A finger-driven back has to be our own animation.
- **The Navigation API is Baseline since Jan 2026** (Chrome 102, Firefox 147,
  Safari 26.2). `precommitHandler` is missing in Safari 26.2. Entries cannot
  be reordered, so a per-tab stack lives in app state with history as a
  mirror.
- **Reduced motion:** turn the `::view-transition-*` animations off under
  `prefers-reduced-motion: reduce`, and skip on `traverse`.

### Stacks that keep earlier screens alive

- **Ionic** keeps earlier pages mounted in `ion-router-outlet`. Each tab is
  its own outlet and stack ("these stacks should never interact"). A `root`
  navigation resets the stack and gives up swipe-back.
- **React Navigation / Expo Router** keep earlier screens mounted on `push`
  and unmount them on `replace`. Tabs are lazy, `detachInactiveScreens` and
  `freezeOnBlur` are available, and each tab has a nested stack. Pressing
  the focused tab again scrolls to the top, then pops to the root.
- **Jetpack Navigation 3** makes the back stack a list of keys the app owns.
  An entry's state is retained while it is on the stack. Per-tab stacks are
  the app's own lists (UNCONFIRMED in detail).
- **SwiftUI** uses one `NavigationStack` per tab with a value `path`, and the
  system gives the swipe-back (UNCONFIRMED; Apple's pages did not render).

### Gesture arbitration and release

- **Ionic's gesture controller** (source read) is a singleton. Each gesture
  has a priority, only the highest pending one captures, and nothing else
  starts until it releases. The scroll lock is reference-counted. Swipe-back
  values: **50px edge, 10px threshold, priority 101; complete if
  `velocity > 0.2 || delta > width / 2`; finish capped at 540ms**.
  ([swipe-back.ts](https://raw.githubusercontent.com/ionic-team/ionic-framework/main/core/src/utils/gesture/swipe-back.ts),
  [gesture-controller.ts](https://raw.githubusercontent.com/ionic-team/ionic-framework/main/core/src/utils/gesture/gesture-controller.ts))
- **@use-gesture:** `axis: 'lock'`, a 3px tap filter, 0.15 rubber-band, and
  swipe defaults of 50px, 0.5 px/ms and 250ms. A browser fires `pointercancel`
  once it starts scrolling, so `touch-action` (`pan-x`/`pan-y`/`none`) is set
  per axis.
- **Vaul** (source read): velocity 0.4, close threshold 0.25, a 100ms scroll
  lock, `cubic-bezier(0.32, 0.72, 0, 1)` over 0.5s, and no drag for 500ms
  after open. It decides drag versus scroll by walking up from the target:
  the sheet moves only if every scrollable ancestor is at `scrollTop === 0`.
- **Springs:** Apple's springs take `duration` and `bounce` (WWDC23 10158),
  and `.smooth` (no bounce) has been the default since iOS 17. A spring is
  the one curve that stays continuous when seeded with the release velocity.
  On the web, a spring compiles to CSS `linear()`.

### Sheets, pull-to-refresh, long lists

- **Sheets:** a `<dialog>` gives modality, focus trap and Esc. Detents can be
  CSS scroll-snap stops with `scrollsnapchange` for dismissal
  ([pure-web-bottom-sheet](https://github.com/viliket/pure-web-bottom-sheet)),
  but a mouse drag still needs JS. `closedby` is Chrome 134+ and Interop 2026.
- **Pull-to-refresh:** WKWebView has none of its own. Safari ignores
  `overscroll-behavior` on `body` for its own refresh
  ([WebKit 275947](https://bugs.webkit.org/show_bug.cgi?id=275947), open).
  One report says it is honored on `html` (UNCONFIRMED). On iOS `scrollTop`
  goes negative during bounce, so a strict `=== 0` check refuses the pull.
  Always give a refresh button too.
- **Long lists:** screen readers and find-in-page see only rendered rows. A
  windowed list needs `aria-setsize`/`aria-posinset` and keyboard paging.
  `content-visibility: auto` keeps the DOM whole and costs no a11y
  (secondary sources).

### Viewport and keyboard

- **The keyboard never changes `dvh`.** `interactive-widget` and the
  VirtualKeyboard API are not shipped in Safari or WKWebView. A WebKit build
  has `interactive-widget`, but Apple has not confirmed it ships (Sep 2026).
  What works: a covered height of
  `innerHeight - visualViewport.height - visualViewport.offsetTop`, measured
  on `visualViewport` resize **and** scroll and written to one
  `--keyboard-inset`. iOS 26.0 can leave `offsetTop > 0` after close
  (WebKit 297779). An input under 16px makes iOS zoom.
- **Safe areas need `viewport-fit=cover`**, or every inset is 0. The insets
  can be unset at first paint, so use `max(env(...), fallback)`.

### Platform fit

- **Top-level navigation on a phone is a tab bar** on both platforms. HIG
  uses 2–5 items and a sidebar on iPad. Material 3 Expressive **no longer
  recommends the navigation drawer** and uses a bar on phones and a rail on
  wide screens (secondary sources; the m3 pages did not render).
  `frame.css`'s sidebar-becomes-a-drawer below md is the pattern both now
  avoid for top-level destinations. See Q6.
- **Targets:** WCAG 2.5.8 sets 24px, Apple 44pt and Material 48dp. Every drag
  needs a single-tap alternative (2.5.1).
- **Haptics:** the Vibration API is absent on iOS and was removed in Firefox
  129. Use `@tauri-apps/plugin-haptics` behind a no-op web fallback.
- **Accessible ways to make a page feel native:**
  - `touch-action: manipulation` on controls (not `user-scalable=no`);
  - a transparent tap highlight paired with `:active` styles;
  - `user-select: none` on app chrome only;
  - `:hover` styles inside `@media (hover: hover)`;
  - no reliance on service workers, which WKWebView generally lacks.

---

## Open questions

- **Q1 — Who owns the iOS back swipe?** WebKit can walk Sierra's `pushState`
  entries itself, or the app can.
  - **A** — WebKit's own swipe, through a small Tauri plugin that turns on
    `allowsBackForwardNavigationGestures`. It is free and feels like the system,
    but it slides a snapshot of the earlier page, double-animates with the
    author's own transition, and gives the native host nothing to share.
  - **B** — A JS edge swipe over a kept-alive stack, with WebKit's flag off. It
    is more code, but it is one model the native host reuses, and it is what
    Ionic, React Navigation and Navigation 3 do.
  - **Recommend B** — B is the end state: the native host cannot use WebKit's
    swipe, and building A first would be a second implementation thrown away. A
    stays the reopen path if step 0.1 finds WebKit's swipe good enough, and that
    measurement of the double animation would raise this to 3. Confidence 2.
- **Q2 — Does a stacked route keep its page alive?** Sierra re-renders on back
  today.
  - **A** — Keep stacked pages mounted and frozen, with a depth cap. A page is
    frozen when its effects are suspended, which is a mesa runtime primitive.
  - **B** — Re-render the earlier page on back and restore every scroller's
    position, not just the window's.
  - **Recommend A** — A for routes pushed on a stack: a live earlier screen is
    what a finger-driven back reveals, and B shows a blank frame mid-swipe.
    Ionic keeps earlier pages mounted in its outlet, and React Navigation keeps
    them mounted on push. Freezing is a mesa ask, not a Sierra one, and mesa's
    bench gate counts live owner nodes after create/clear cycles, so it must
    learn the depth cap. Replace-root routes keep nothing. Confidence 2.
- **Q3 — Where does the stack live?** There is one stack per tab. History is
  derived from the stack one way, and a `popstate` (Android Back) arrives as an
  event that pops it. The Navigation API cannot reorder entries, so history is a
  mirror, never the owner. Whether a link stacks or replaces the root is
  declared by the route table, as `FJS-D689` step 2 already says, not by a link
  attribute.
  - **A** — In the Sierra router, which already holds the popstate listener
    (`packages/sierra/src/router/index.js:390`).
  - **B** — In `packages/ui`, beside the gesture controller, with Sierra only
    navigating. Sierra would still hold the popstate listener, so two modules
    would own one location, and `ui` cannot import Sierra (`packages/ui/nav.js`
    header).
  - **C** — In the app, as Jetpack Navigation 3 does with a list of keys the app
    owns. Every app would then restate the push-or-replace rule its route table
    already knows.
  - **Recommend A** — one owner for the location, in the module that already
    receives `popstate` and already reads the route table. Q4's outlet then
    reads the stack from Sierra instead of keeping a second copy. Confidence 2.
- **Q4 — Which package owns the gesture controller?** The controller is an
  arbiter above `drag.js`, and `runtime-native.js` runs it on the native host
  unchanged. Sierra would expose the stack and an outlet in the owning package
  would animate it, which is a new seam and needs a `bridge-index` entry.
  - **A** — `packages/ui`. It owns `drag.js` (the gesture and nothing else),
    `nav.js` (the Shell contract) and `Drawer.mesa`.
  - **B** — `packages/mesa`, beside `$.transition`. Mesa is a leaf, and holding
    gestures there would pre-empt `FJS-D692`, which cuts the gesture set only
    after the terminal's and the phone's tables both exist.
  - **C** — `packages/sierra`, beside the stack. Sierra has no `@frontierjs/ui`
    dependency, so it would reimplement `drag.js` or take on one.
  - **Recommend A** — the gesture code already lives there, and the
    dependency direction already runs the right way, since `ui` reads what
    Sierra hands it and never imports Sierra. Confidence 2.
- **Q5 — The phone's gesture table for `FJS-D692`.** Candidates read so
  far: tap, long-press (gea 800ms), swipe ×4 (gea 60px/250ms; use-gesture
  50px, 0.5 px/ms), edge-back, and drag with axis lock. The set is cut only
  once the native host's table is read.
- **Q6 — Tab bar or drawer below md for top-level navigation?** Both platforms
  now prefer a bar: HIG uses 2–5 items, and Material 3 Expressive no longer
  recommends the navigation drawer (secondary sources). Phases 0–2 do not need
  this answered.
  - **A** — Leave `frame.css`'s drawer alone and offer a tab bar as the mobile
    surface's presentation of the same `nav.js` destinations, derived from
    `groups` rather than restated. An app with more than five destinations needs
    a More tab.
  - **B** — Replace the drawer with a tab bar below md everywhere, on the web as
    well as in the wrapped app. It matches both platforms, but it moves every
    app's shell and drops the drawer's room for long lists.
  - **C** — Keep the drawer and add no tab bar. Nothing moves, but a wrapped app
    then uses the pattern both platforms are leaving.
  - **Recommend A** — A moves the fewest callers and adds no second list, since
    the bar reads the destinations `nav.js` already holds (and `show` already
    hides what a person may not see). B stays the reopen path once a phone app
    has been used with the bar. Confidence 2.

---

### Phase 0 — Probes on a device

Goal: replace the UNCONFIRMED lines above that decide Q1–Q3 with measurements.
Done when: each step below records what a real iPhone and Android phone did,
under its box.

- [ ] 0.1 Wrap `example/web` in a Tauri 2 iOS build; turn on
  `allowsBackForwardNavigationGestures` through `with_webview`; swipe back
  through Sierra routes and record the snapshot, double animation and blank
  flash
- [ ] 0.2 On Android with gesture navigation, route Back through
  `onBackButtonPress`. Record back-to-home at the root on 2.12.x, then again
  on Tauri 2.13 (#16548)
- [ ] 0.3 Measure `--keyboard-inset` from `visualViewport` under a bottom
  composer on iOS 26 and Android Chrome
- [ ] 0.4 Test `overscroll-behavior-y: none` on `html` versus `body` in
  WKWebView (bounce and native refresh)
- [ ] 0.5 Read the native host's touch events and gestures into Q5's table

### Phase 1 — The stack (after Q1–Q3)

Goal: push, back and replace-root in a wrapped `web/`, with earlier screens
alive.
Done when: a drive pushes three screens and goes back by button and by Android
Back, the earlier screen's inner scroll and form state are intact, and no back
double-animates; mesa's owner-node bench gate passes with frozen pages at the
depth cap.

- [ ] 1.1 Declare stack versus replace-root (Q3), one stack per tab
- [ ] 1.2 Keep stacked pages mounted and frozen with a depth cap (Q2)
- [ ] 1.3 Mirror the stack into history; skip author transitions on traverse

### Phase 2 — The gesture controller (after Q4 and Q5; 0.5 gates 2.1)

Goal: one owner per gesture, claim by priority, release by velocity or
position.
Done when: an edge-back, a sheet drag and an inner scroll on one screen never
fight, proved on the web drive and the native host.

- [ ] 2.1 The controller: priority claim, reference-counted scroll lock,
  10px axis lock
- [ ] 2.2 Interactive back over Phase 1's stack: Ionic's release rule, a
  velocity-seeded spring
- [ ] 2.3 Sheet detents and drag-to-dismiss on `.popover.sheet`, with Vaul's
  scroll-ownership rule and a tap-to-close alternative

---

## Sources

Primary: [tauri#16548](https://github.com/tauri-apps/tauri/pull/16548) ·
[predictive back](https://developer.android.com/guide/navigation/custom-back/predictive-back-gesture) ·
[MDN View Transitions](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API) ·
[MDN Navigation API](https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API) ·
[web.dev Jan 2026](https://web.dev/blog/web-platform-01-2026) ·
[web.dev viewport units](https://web.dev/blog/viewport-units) ·
[Navigation 3](https://developer.android.com/guide/navigation/navigation-3) ·
[WWDC23 springs](https://developer.apple.com/videos/play/wwdc2023/10158/) ·
[Tauri haptics](https://v2.tauri.app/plugin/haptics/) ·
[React Navigation tabs](https://reactnavigation.org/docs/bottom-tab-navigator/) ·
[Expo stack](https://docs.expo.dev/router/advanced/stack/) ·
[Vaul index.tsx](https://raw.githubusercontent.com/emilkowalski/vaul/main/src/index.tsx),
[constants.ts](https://raw.githubusercontent.com/emilkowalski/vaul/main/src/constants.ts) ·
[use-gesture options](https://use-gesture.netlify.app/docs/options/) ·
csswg [#8333](https://github.com/w3c/csswg-drafts/issues/8333),
[#7957](https://github.com/w3c/csswg-drafts/issues/7957),
[#9901](https://github.com/w3c/csswg-drafts/issues/9901),
[#10574](https://github.com/w3c/csswg-drafts/issues/10574).

Secondary (apps and write-ups): Tauri swipe workarounds
[journal#1184](https://github.com/2002Bishwajeet/journal/pull/1184),
[canari#1936](https://github.com/emse-students/canari/pull/1936) ·
[iOS back-swipe flicker](https://nielsreijnders.nl/blog/ios-back-swipe-image-flicker) ·
[stack-navigation-animation#45](https://github.com/VaggelisKa/stack-navigation-animation/pull/45) ·
[ionic#31708](https://github.com/ionic-team/ionic-framework/issues/31708) ·
[WKWebView gotchas](https://zudo-tauri-wisdom.takazudomodular.com/docs/mobile/wkwebview-gotchas/) ·
[VirtualKeyboard polyfill](https://github.com/cameronapak/polyfill-virtual-keyboard-api) ·
[interactive-widget in WebKit](http://news.html.to/interactive-widget-viewport-meta-in-webkit/) ·
[M3 Expressive drawer](https://github.com/ShinChven/m3-expressive/blob/main/guidelines/components/navigation-drawer.md) ·
[Chrome navigation drawer guide](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-components/navigation-drawer).
