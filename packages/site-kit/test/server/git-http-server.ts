// test/server/git-http-server.ts — a real authenticated git host on 127.0.0.1.
//
// A Bun server fronting `git http-backend` (the CGI git ships): the smart-http
// protocol Bitbucket, GitLab and Gitea speak, with HTTP Basic auth. Any other
// login is answered 401. Push is enabled. Bare repositories live under `root`,
// so `<origin>/acme/site.git` is `<root>/acme/site.git`.

import { spawn } from 'node:child_process'

export interface GitServer {
  /** `http://127.0.0.1:<port>` */
  origin: string
  port: number
  /** Every request, in order, and whether it carried the right login. */
  requests: { method: string; path: string; authorized: boolean }[]
  stop(): void
}

export function startGitServer(opts: { root: string; user: string; token: string }): GitServer {
  const requests: GitServer['requests'] = []
  const want = `Basic ${Buffer.from(`${opts.user}:${opts.token}`).toString('base64')}`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const authorized = req.headers.get('authorization') === want
      requests.push({ method: req.method, path: url.pathname, authorized })
      if (!authorized) return new Response('login required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="git"' } })
      const body = Buffer.from(await req.arrayBuffer())
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        GIT_PROJECT_ROOT: opts.root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        REQUEST_METHOD: req.method,
        QUERY_STRING: url.search.replace(/^\?/, ''),
        CONTENT_TYPE: req.headers.get('content-type') ?? '',
        CONTENT_LENGTH: String(body.length),
        REMOTE_USER: opts.user,
        REMOTE_ADDR: '127.0.0.1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.receivepack',
        GIT_CONFIG_VALUE_0: 'true',
      }
      const encoding = req.headers.get('content-encoding')
      if (encoding) env.HTTP_CONTENT_ENCODING = encoding
      const child = spawn('git', ['http-backend'], { env })
      const out: Buffer[] = []
      child.stdout.on('data', (c: Buffer) => out.push(c))
      child.stdin.end(body)
      await new Promise<void>((resolve) => child.on('close', () => resolve()))
      // The CGI answer: headers, a blank line, the body.
      const all = Buffer.concat(out)
      const split = all.indexOf('\r\n\r\n')
      const head = all.subarray(0, split < 0 ? all.length : split).toString('utf8').split(/\r?\n/)
      const headers = new Headers()
      let status = 200
      for (const line of head) {
        const at = line.indexOf(':')
        if (at < 0) continue
        const name = line.slice(0, at).trim()
        const value = line.slice(at + 1).trim()
        if (name.toLowerCase() === 'status') status = parseInt(value, 10) || 200
        else headers.append(name, value)
      }
      return new Response(split < 0 ? null : all.subarray(split + 4), { status, headers })
    },
  })
  return {
    origin: `http://127.0.0.1:${server.port}`,
    port: server.port as number,
    requests,
    stop: () => server.stop(true),
  }
}
