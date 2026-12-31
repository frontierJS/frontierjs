// test/server/claude.ts — the Messages API for a test of an ask: conduit-anthropic's
// sink on a port of its own, through a real conduit, answering what a test scripts.

import { createConduit, createStaticResolver } from '@frontierjs/conduit'
import { anthropicTarget, bindStream, type Stream } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'

type Call = { name: string, input?: unknown }
/** One answer: what it says, and the tools it calls. An answer that calls none ends the run. */
export type Answer = { text?: string, toolUse?: Call[] }

/** One call of the text editor tool. */
export const edit = (command: string, input: Record<string, unknown>): Call => ({ name: 'str_replace_based_edit_tool', input: { command, ...input } })
export const replace = (path: string, old_str: string, new_str: string): Call => edit('str_replace', { path, old_str, new_str })

export async function standInClaude() {
  const sink = startAnthropicSink()
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }) })
  await conduit.register(anthropicTarget({ address: sink.url }))
  const post = (path: string, body: unknown = {}) => fetch(`${sink.url}/_sink/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return {
    stream: bindStream(conduit) as Stream,
    arm: (what: Record<string, unknown>) => post('arm', what),
    /** Script the next run, and forget the requests before it. */
    async answers(turns: Answer[]) {
      await post('reset')
      await post('arm', { turns })
    },
    /** The body of each request since the last `answers`. */
    async requests(): Promise<any[]> {
      const { requests } = await (await fetch(`${sink.url}/_sink/seen`)).json() as { requests: { body: string }[] }
      return requests.map((r) => JSON.parse(r.body))
    },
    async stop() {
      sink.stop()
      await conduit.destroy()
    },
  }
}
