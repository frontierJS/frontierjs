// src/services/computer/computer.service.ts
// What fli keeps on this computer (`domain/computer/computer.ts`): its four roots and
// Workbench's own folder with sizes, and the verbs that give bytes back. No
// model: the files are the machine's, not this app's database.
//
// Gated at ADMINISTRATOR like the basecamps: a write deletes files. The client
// sends a catalog `name` or a lane number, never a path, and no file's contents
// leave here.
//
//   GET  /computer         disk        every class (config, data, cache, state, workbench) with size, reclaimable and entries; the lanes; how long the walk took
//   POST /computer         clear       { root, name } remove a cache entry fli rebuilds -> { freed }
//   POST /computer         removeLane  { lane } remove an idle, clean lane -> { freed }
//   GET  /computer         keys        every secret file with present/mode/owner/exposed, and the Frontier identity (names only) -> { keys, identity }
//   POST /computer         fixMode     { label } chmod a listed secret to 600 (a directory 700) -> { label, mode }
//   GET  /computer         globalEnv   the keys of ~/.config/fli/.env, values masked -> { path, keys }
//   POST /computer         setGlobalEnv    { key, value } set one key through core/global-env.js -> { key }
//   POST /computer         unsetGlobalEnv  { key } remove one key -> { key }
//   GET  /computer         profiles    each fli profile: key names masked, file mode, the projects naming it -> { dir, profiles }
//   GET  /computer         profileList the profile names alone, for a select -> { names }
//   POST /computer         createProfile   { name } make an empty profile -> { name }
//   POST /computer         setProfileKey   { name, key, value } set one key in a profile -> { name, key }
//   POST /computer         unsetProfileKey { name, key } remove one -> { name, key }
//   GET  /computer         commands    the user's own fli commands -> [{ name, description, alias, filePath }]
//   GET  /computer         ping        the ntfy topic Claude Code's Stop hook pings, from ~/.claude/ntfy-topic -> { path, topic, url }
//   POST /computer         setPing     { topic } write it; empty removes the file and turns the ping off -> { path, topic, url }
//   GET  /computer         phone       the ntfy topic Workbench pushes chat notices to (`push.ts`) -> { server, topic, subscribe }; never the token
//   GET  /computer         services    every account fli signs in to: how, present or not (names only), setup pointer, vendor page, and the commands that use it
//   POST /computer         probeService    { id } run that CLI service's login check -> { ok, who, ms }; shells out, and only on a press
//   GET  /computer         setup       what this computer can and cannot do, by goal: { goals: [{ id, label, why, required, state, rows }] }; each failing row's fix is a copy, a url or a go, never a verb that shells
//   GET  /computer         running     fli dev sessions with their ports and which answer, and the tree holds -> { sessions, holds }
//   GET  /computer         builds      the Rust build folders (target/ beside a Cargo.toml) under the code root, each with size, last built and the cargo pid holding it -> { root, exists, builds, bytes, walkMs }; a walk, so the page asks on a press
//   POST /computer         clearBuild  { id } remove one of those folders unless cargo or rustc is working in it -> { freed }
//   GET  /computer         docker      Docker's images by repository (count, in use, bytes only that repository holds), build cache and volumes, in `docker system df`'s figures -> { available, reason, images, cache, volumes, ms }; shells out, so the page asks on a press
//   POST /computer         clearDockerImages { repo } or { all: true } remove the images no container uses -> { freed }
//   POST /computer         clearDockerCache  remove the build cache -> { freed }
//   POST /computer         clearDockerVolumes  remove the unused volumes Docker made with no name; a named volume is never reached -> { freed }
//   GET  /computer         nodeModules  each node_modules beside a package.json under the code root, with size, last touched and a JS process holding it -> { root, exists, modules, bytes, walkMs }
//   POST /computer         clearNodeModules { id } remove one unless a node, bun or deno process works in its project -> { freed }
//   GET  /computer         scratch      Claude Code's /tmp/claude-<uid>/<project>/<session> folders, with size and the pid holding each -> { root, exists, sessions, bytes, canTell, walkMs }
//   POST /computer         clearScratch { id } remove one session folder no process holds -> { freed }
//   GET  /computer         caches       the fixed list of self-rebuilding tool caches under home (Playwright, bun, npm, ...) -> { home, caches, bytes, walkMs }
//   POST /computer         clearToolCache { id } remove one cache from that list -> { freed }
//   GET  /computer         biggest      the twenty largest entries directly in the home folder; read only, nothing removes them -> { home, top, bytes, walkMs }
//   GET  /computer         vitals      the machine itself: free disk per drive, memory and swap, load, heat, battery, uptime, a pending reboot and queued updates

import { createService, BadRequest, $ } from '@frontierjs/junction'
import { LEVELS }                       from '@frontierjs/litestone'
import { disk, clear, removeLane }      from '../../domain/computer/computer.ts'
import { keys, fixMode }                from '../../domain/computer/keys.ts'
import { globalEnv, setGlobalEnv, unsetGlobalEnv, commands, profiles, profileList, addProfile, setProfileEnv, unsetProfileEnv } from '../../domain/computer/settings.ts'
import { ping, setPing }                from '../../domain/computer/ping.ts'
import { resolvePush }                 from '../../push.ts'
import { running }                      from '../../domain/computer/running.ts'
import { servicesList, probeService }  from '../../domain/computer/services.ts'
import { setup }                      from '../../domain/computer/setup.ts'
import { vitals }                     from '../../domain/computer/vitals.ts'
import { builds, clearBuild }         from '../../domain/computer/builds.ts'
import { docker, clearDockerImages, clearDockerCache, clearDockerVolumes } from '../../domain/computer/docker.ts'
import { nodeModules, clearNodeModules } from '../../domain/computer/modules.ts'
import { scratch, clearScratch }         from '../../domain/computer/scratch.ts'
import { caches, clearCache }            from '../../domain/computer/caches.ts'
import { biggest }                       from '../../domain/computer/biggest.ts'

const READS  = ['disk', 'keys', 'globalEnv', 'profiles', 'profileList', 'commands', 'ping', 'phone', 'running', 'services', 'setup', 'vitals', 'builds', 'docker', 'nodeModules', 'scratch', 'caches', 'biggest']
// probeService shells out to a CLI, so it is a write: a keyed retry must run it again.
const WRITES = ['clear', 'removeLane', 'fixMode', 'setGlobalEnv', 'unsetGlobalEnv', 'createProfile', 'setProfileKey', 'unsetProfileKey', 'setPing', 'probeService', 'clearBuild', 'clearDockerImages', 'clearDockerCache', 'clearDockerVolumes', 'clearNodeModules', 'clearScratch', 'clearToolCache']

export default createService({
  name: 'computer',

  methods: [
    ...READS.map(method => ({ method, read: true, gate: LEVELS.ADMINISTRATOR })),
    ...WRITES.map(method => ({ method, gate: LEVELS.ADMINISTRATOR })),
  ],

  async disk() {
    return disk()
  },

  async clear() {
    const { root, name } = ($.data ?? {}) as { root?: unknown, name?: unknown }
    if (typeof root !== 'string' || typeof name !== 'string') throw new BadRequest('clear takes { root, name } as strings')
    const out = clear(root, name)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async keys() {
    return keys()
  },

  async fixMode() {
    const { label } = ($.data ?? {}) as { label?: unknown }
    if (typeof label !== 'string') throw new BadRequest('fixMode takes { label } as a string')
    const out = fixMode(label)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async globalEnv() {
    return globalEnv()
  },

  async setGlobalEnv() {
    const { key, value } = ($.data ?? {}) as { key?: unknown, value?: unknown }
    if (typeof key !== 'string' || typeof value !== 'string') throw new BadRequest('setGlobalEnv takes { key, value } as strings')
    const out = setGlobalEnv(key, value)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async unsetGlobalEnv() {
    const { key } = ($.data ?? {}) as { key?: unknown }
    if (typeof key !== 'string') throw new BadRequest('unsetGlobalEnv takes { key } as a string')
    const out = unsetGlobalEnv(key)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async profiles() {
    return profiles()
  },

  async profileList() {
    return profileList()
  },

  async createProfile() {
    const { name } = ($.data ?? {}) as { name?: unknown }
    if (typeof name !== 'string') throw new BadRequest('createProfile takes { name } as a string')
    const out = addProfile(name)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async setProfileKey() {
    const { name, key, value } = ($.data ?? {}) as { name?: unknown, key?: unknown, value?: unknown }
    if (typeof name !== 'string' || typeof key !== 'string' || typeof value !== 'string') throw new BadRequest('setProfileKey takes { name, key, value } as strings')
    const out = setProfileEnv(name, key, value)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async unsetProfileKey() {
    const { name, key } = ($.data ?? {}) as { name?: unknown, key?: unknown }
    if (typeof name !== 'string' || typeof key !== 'string') throw new BadRequest('unsetProfileKey takes { name, key } as strings')
    const out = unsetProfileEnv(name, key)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async commands() {
    return commands()
  },

  async ping() {
    return ping()
  },

  async setPing() {
    const { topic } = ($.data ?? {}) as { topic?: unknown }
    if (typeof topic !== 'string') throw new BadRequest('setPing takes { topic } as a string')
    const out = setPing(topic)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async phone() {
    const { url, topic } = resolvePush()
    return { server: url, topic, subscribe: `${url.replace(/\/+$/, '')}/${topic}` }
  },

  async running() {
    return running()
  },

  async services() {
    return servicesList()
  },

  async setup() {
    return setup()
  },

  async vitals() {
    return vitals()
  },

  async builds() {
    return builds()
  },

  async clearBuild() {
    const { id } = ($.data ?? {}) as { id?: unknown }
    if (typeof id !== 'string') throw new BadRequest('clearBuild takes { id } as a string')
    const out = clearBuild(id)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async docker() {
    return docker()
  },

  async clearDockerImages() {
    const { repo, all } = ($.data ?? {}) as { repo?: unknown, all?: unknown }
    if (all !== true && typeof repo !== 'string') throw new BadRequest('clearDockerImages takes { repo } as a string, or { all: true }')
    const out = await clearDockerImages(all === true ? null : repo as string)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async clearDockerCache() {
    const out = await clearDockerCache()
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async clearDockerVolumes() {
    const out = await clearDockerVolumes()
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async nodeModules() {
    return nodeModules()
  },

  async clearNodeModules() {
    const { id } = ($.data ?? {}) as { id?: unknown }
    if (typeof id !== 'string') throw new BadRequest('clearNodeModules takes { id } as a string')
    const out = await clearNodeModules(id)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async scratch() {
    return scratch()
  },

  async clearScratch() {
    const { id } = ($.data ?? {}) as { id?: unknown }
    if (typeof id !== 'string') throw new BadRequest('clearScratch takes { id } as a string')
    const out = await clearScratch(id)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async caches() {
    return caches()
  },

  async clearToolCache() {
    const { id } = ($.data ?? {}) as { id?: unknown }
    if (typeof id !== 'string') throw new BadRequest('clearToolCache takes { id } as a string')
    const out = await clearCache(id)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

  async biggest() {
    return biggest()
  },

  async probeService() {
    const { id } = ($.data ?? {}) as { id?: unknown }
    if (typeof id !== 'string') throw new BadRequest('probeService takes { id } as a string')
    return probeService(id)
  },

  async removeLane() {
    const { lane } = ($.data ?? {}) as { lane?: unknown }
    if (typeof lane !== 'number' || !Number.isInteger(lane)) throw new BadRequest('removeLane takes { lane } as an integer')
    const out = await removeLane(lane)
    if ('refused' in out) throw new BadRequest(out.refused)
    return out
  },

})
