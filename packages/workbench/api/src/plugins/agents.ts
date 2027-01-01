// What `/mcp` answers, and to whom (`FJS-D2653`). This API can start a shell, so
// the list is what is offered, never what is withheld: a new service is out
// until it is named here.

import { Forbidden, Unauthorized, type App, type MiddlewareFn, type Plugin } from '@frontierjs/junction'

import { hostRefusal, originRefusal } from '../domain/local/local-page.ts'

/** Tool names, as `tools/list` spells them. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set([
  'profiles_find',
  'channels_find',
  'channelMembers_find',
  'posts_find',
  'chat_post',
  'chat_status',
  'chat_search',
  'chat_openDirect',
  'chat_permalink',
  // The Cloud tab. `startCloud` starts a paid session on the first call: the plan
  // before it is the command line's manners, not a refusal here.
  'atlas_cloud',
  'atlas_startCloud',
  'atlas_closeCloud',
])

export const offeredToAgents = (tool: { name: string }): boolean => AGENT_TOOLS.has(tool.name)

/**
 * `plugin` with every route it mounts behind the door's Host and Origin
 * refusals and a signed-in bearer. `mcp()` takes no middleware of its own, and
 * alone it answers a page on any origin and a stranger.
 */
export function behindTheDoor (plugin: Plugin, bound: string): Plugin {
  const guard: MiddlewareFn = async (ctx, next) => {
    const refused = hostRefusal(ctx.headers.host, bound) ?? originRefusal(ctx.headers.origin, 'call this machine')
    if (refused) throw new Forbidden(refused)
    if (!ctx.user) throw new Unauthorized('Sign in to use this App over MCP.')
    await next()
  }
  const VERBS = new Set(['get', 'post', 'delete'])
  const guarded = (app: App) => new Proxy(app, {
    get (target, key) {
      const value = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      if (!VERBS.has(key as string)) return value.bind(target)
      return (path: string, handler: unknown, opts?: object) => (value as any).call(target, path, handler, { ...opts, middleware: [guard] })
    },
  })
  return { ...plugin, register: (app: App) => plugin.register!(guarded(app)) }
}
