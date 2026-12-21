// turndown ships no types; this is the part fetch.ts calls.
declare module 'turndown' {
  export default class TurndownService {
    constructor (options?: Record<string, unknown>)
    addRule (key: string, rule: { filter: unknown, replacement: (content: string, node: any, options: any) => string }): this
    turndown (input: string | object): string
  }
}
