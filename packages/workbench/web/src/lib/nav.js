// Workbench's navigation table, drawn by routes/_module.mesa.
//
// Every `show` is an affordance and not a boundary (Invariant 6): each model
// carries its own `@@gate`, so hiding a link changes what is worth clicking and
// nothing about what is reachable.

import { chat } from './chat.js'

const member = ({ user }) => !!user

/** An entry's badge: a number, 'dot' or null, read live from where its owner publishes it. */
export const badgeOf = (e) => e.badge ? e.badge() : null

// An unlabeled group is links on the bar; a labeled one is a menu there and a
// headed list in the drawer.
export const groups = [
  { label: null, show: member, entries: [
    { href: '/workbench/',          label: 'Bench',           icon: 'workbench',     sub: 'a Claude Code chat per pinned checkout' },
    { href: '/messages/',          label: 'Messages',        icon: 'workbench',     sub: 'the team\'s Mattermost: channels, direct messages and what is unread', badge: () => chat.badge },
    { href: '/terminal/',           label: 'Terminal',        icon: 'workbench',     sub: 'a shell in your home folder that outlives the tab' },
    { href: '/scratchpad/',         label: 'Scratchpad',      icon: 'workbench',     sub: 'one Markdown file of notes, saved as you type' },
    { href: '/clerk/',              label: 'Clerk',           icon: 'workbench',     sub: 'the memory repo: today\'s journal, the wiki and its sources, searched and read', exact: true },
    { href: '/clerk/recap/',        label: 'Recap',           icon: 'workbench',     sub: 'what needs you, what you are waiting on and your reminders' },
    { href: '/research/',           label: 'Research',        icon: 'workbench',     sub: 'what the recurring reports cover, where they look and what turned up' },
  ] },
  { label: 'Atlas', show: member, entries: [
    { href: '/atlas/',              label: 'Atlas',           icon: 'atlas',         sub: 'issues, open questions and rulings — and Claude to talk one through', exact: true },
    { href: '/atlas/decide/',       label: 'Decide',          icon: 'atlas',         sub: 'the open questions one card at a time — swipe to rule, Claude to explain' },
    { href: '/atlas/autopilot/',    label: 'Autopilot',       icon: 'atlas',         sub: 'the project\'s loops as a town — lanes, the Dock, the Switch, and a replay of the day' },
    { href: '/notifications/',      label: 'Notifications',   icon: 'atlas',         sub: 'what you have been told' },
    { href: '/recommended-services/', label: 'Recommended services', icon: 'atlas',         sub: 'one service per job — what we run on and recommend' },
  ] },
  { label: 'Machines', show: member, entries: [
    { href: '/basecamps/',          label: 'Basecamps',       icon: 'workbench',     sub: 'every Basecamp this computer made — whether it answers, Back up now, Restart' },
    { href: '/security/',           label: 'Security',        icon: 'workbench',     sub: 'what fails on every machine every Basecamp watches, worst first' },
    { href: '/charter/',            label: 'Charter',         icon: 'workbench',     sub: 'run Charter\'s cases on its Basecamp and watch each stage — Reinstall its box' },
    { href: '/servers/',            label: 'Servers',         icon: 'workbench',     sub: 'the machines and IPs this computer\'s accounts reach' },
    { href: '/capture/',            label: 'Capture',         icon: 'workbench',     sub: 'the screenshot tool\'s settings — folder, file name, format, delay, share server' },
    { href: '/captures/',           label: 'Captures',        icon: 'workbench',     sub: 'the screenshots, recordings and calls the tool saved — open, share, copy, delete' },
    { href: '/prototypes/',         label: 'Prototypes',      icon: 'workbench',     sub: 'every fjs-prototypes repo — grouped by owner, favorites first, each record edited in place' },
    { href: '/computer/',             label: 'Computer',         icon: 'workbench',     sub: 'fli\'s files on this machine — disk, keys, what is running' },
  ] },
]
