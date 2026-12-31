// ============================================================
// Junction Email — Bun-native SMTP client
// packages/junction/src/email/system/smtp.ts
//
// Implements ESMTP over:
//   - Plain TCP + STARTTLS upgrade  (port 587, default; refused without it)
//   - Implicit TLS                  (port 465, auto-detected)
//
// No external dependencies. Uses Bun.connect() throughout.
// AUTH PLAIN preferred; falls back to AUTH LOGIN.
// ============================================================

import { formatMailbox as writeMailbox } from '@frontierjs/toolbelt/mailbox'

// ─── Public types ────────────────────────────────────────────

export interface SmtpConfig {
  host: string
  port: number            // 25 | 465 | 587 — 465 auto-enables implicit TLS
  user: string
  pass: string
  tls?:  boolean          // explicit override; auto-true when port === 465
  /** How long to wait for the server to say anything, per read. Default 30s.
   *  There was no bound at all: a host that accepts the connection and never
   *  greets held the request — or the worker — for ever. */
  timeoutMs?: number
}

export interface SmtpMessage {
  from:     string
  to:       string | string[]
  subject:  string
  html?:    string
  text?:    string
  replyTo?: string
  /** Copied recipients. In the envelope AND in a `Cc:` header — the point of a
   *  copy is that everyone can see it. */
  cc?:      string | string[]
  /** Blind recipients. In the envelope and in NO header: writing a `Bcc:` line
   *  into the message is how a blind copy stops being blind. */
  bcc?:     string | string[]
  headers?: Record<string, string>
  attachments?: SmtpAttachment[]
}

export interface SmtpAttachment {
  filename: string
  /** Whatever `MailAttachment` accepts — the transport takes the interface's
   *  own type rather than a narrower one, which is the whole point here. */
  content:  ArrayBuffer | Uint8Array | string
  type?:    string
  /** Inline: the HTML part draws it as `<img src="cid:…">`, and it is no
   *  attachment the reader saves. See `MailAttachment.cid`. */
  cid?:     string
}

// ─── Address and header safety ───────────────────────────────
//
// **SMTP is line-oriented and every field here reaches a line.** A `to` of
// `a@b.test>\r\nRCPT TO:<victim@c.test` is not a bad address, it is a second
// command: the transaction sends what it is given, so one injected CRLF adds a
// recipient nobody asked for, and the same character in a `replyTo` adds a
// header (`Bcc:`) to a message somebody else composed. The subject survived only
// by accident — `encodeMimeHeader` base64-encodes anything non-printable, so a
// CRLF there was hidden by an encoding rule that exists for emoji.
//
// Refused at BOTH ends: `MailBuilder.build()`/`createSmtpMailer`, where a
// mistake is cheapest to attribute, and `sendMessage()`, which is the last
// thing before a socket write and is reachable directly through `sendMail`.
// One of the two alone is a validator somebody routes around.

const ADDR_MAX = 254   // RFC 5321 §4.5.3.1.3 — path length

/** RFC 5321 addr-spec, conservatively: local@domain, no framing, no controls. */
export function assertAddress(addr: unknown, field: string): string {
  if (typeof addr !== 'string' || !addr)
    throw new SmtpError(`Mail: ${field} must be a non-empty address string`)
  if (addr.length > ADDR_MAX)
    throw new SmtpError(`Mail: ${field} is longer than ${ADDR_MAX} characters`)
  // Named first, because "does not match the pattern" about a CRLF is the least
  // useful sentence at the moment somebody is looking at an injection.
  if (/[\r\n]/.test(addr))
    throw new SmtpError(`Mail: ${field} contains a line break — SMTP is line-oriented and this would inject a command`)
  if (/[\x00-\x1f\x7f]/.test(addr))
    throw new SmtpError(`Mail: ${field} contains a control character`)
  if (/[<>\s,;]/.test(addr))
    throw new SmtpError(`Mail: ${field} must be a bare address — no display name, angle brackets, whitespace or separators`)
  const at = addr.lastIndexOf('@')
  if (at <= 0 || at === addr.length - 1)
    throw new SmtpError(`Mail: ${field} is not an address (expected local@domain, got '${addr}')`)
  const domain = addr.slice(at + 1)
  if (!/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(domain)
      && !/^\[[0-9A-Fa-f:.]+\]$/.test(domain))
    throw new SmtpError(`Mail: ${field} has an invalid domain ('${domain}')`)
  return addr
}

/**
 * A mailbox: `local@domain`, `<local@domain>`, `Name <local@domain>` or
 * `"Quoted, Name" <local@domain>` — the forms the Resend adapter beside this
 * accepts. Without a name a help desk's `Support <support@acme.test>` threw at
 * send, after commit, over SMTP only. The address is graded as a bare one and
 * is all the envelope ever sees; the name is re-rendered by `formatMailbox`, so
 * nothing the caller typed reaches a header verbatim. An unquoted name holding
 * `@ , ;` is refused: that is two addresses in one string, not a name.
 */
export function assertMailbox(value: unknown, field: string): { name: string | null, address: string } {
  if (typeof value !== 'string' || !value)
    throw new SmtpError(`Mail: ${field} must be a non-empty address string`)
  if (/[\r\n]/.test(value))
    throw new SmtpError(`Mail: ${field} contains a line break — SMTP is line-oriented and this would inject a command`)
  // Trimmed first, and no two quantifiers here can take the same space: the
  // address length bound comes after this match, so a backtracking pattern
  // blocks the event loop on a run of blanks.
  const m = /^(?:"((?:[^"\\]|\\.)*)"\s*|([^<>"]*))<([^<>]*)>$/.exec(value.trim())
  if (!m) return { name: null, address: assertAddress(value, field) }
  const name = m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2].trim()
  if (/[\x00-\x1f\x7f]/.test(name))
    throw new SmtpError(`Mail: ${field} contains a control character`)
  if (m[1] === undefined && /[@,;]/.test(name))
    throw new SmtpError(`Mail: ${field} has an unquoted display name holding @ , or ; — quote the name, or send one address per entry`)
  return { name: name || null, address: assertAddress(m[3], field) }
}

/** A mailbox as a header writes it: toolbelt's rule, with encoded-words for a name that is not printable ASCII. */
function formatMailbox(value: string): string {
  const { name, address } = assertMailbox(value, 'address')
  if (name && !/^[\x20-\x7e]*$/.test(name)) return `${encodeMimeHeader(name)} <${address}>`
  return writeMailbox(address, name)
}

/** A header VALUE that cannot become a second header. */
export function assertHeaderValue(value: unknown, field: string): string {
  const v = String(value ?? '')
  if (/[\r\n]/.test(v))
    throw new SmtpError(`Mail: ${field} contains a line break — a header value cannot span lines`)
  if (/[\x00\x0b\x0c]/.test(v))
    throw new SmtpError(`Mail: ${field} contains a control character`)
  return v
}

/** Every address on a message, at whichever end is asking. */
export function assertMessageAddresses(msg: {
  from?: unknown; to?: unknown; cc?: unknown; bcc?: unknown; replyTo?: unknown; subject?: unknown
}): void {
  if (msg.from !== undefined) assertMailbox(msg.from, 'from')
  const list = (v: unknown): unknown[] => v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]
  for (const a of list(msg.to))  assertMailbox(a, 'to')
  for (const a of list(msg.cc))  assertMailbox(a, 'cc')
  for (const a of list(msg.bcc)) assertMailbox(a, 'bcc')
  if (msg.replyTo !== undefined && msg.replyTo !== null) assertMailbox(msg.replyTo, 'replyTo')
  if (msg.subject !== undefined) assertHeaderValue(msg.subject, 'subject')
}

// ─── Errors ──────────────────────────────────────────────────

export class SmtpError extends Error {
  constructor(
    message:                   string,
    public readonly code:      number | null = null,
    public readonly response:  string | null = null,
  ) {
    super(message)
    this.name = 'SmtpError'
  }

  /**
   * Is trying again a reasonable thing to do?
   *
   * DERIVED from the reply code's first digit, which is what that digit is for:
   * RFC 5321 4yz is a transient negative — a graylist, a full mailbox, a
   * server too busy — and 5yz is permanent. A hand-kept list of codes would be
   * a second statement of the same rule and would drift.
   *
   * `null` is a failure with no reply behind it — a refused connection, a
   * timeout, a socket that closed mid-session — and those are transient too:
   * nothing about the message was rejected.
   *
   * Without this a graylist 450 and a hard bounce 550 retried identically, so
   * the queue burned its whole ladder on an address that will never accept.
   */
  get retryable(): boolean {
    if (this.code === null) return true
    return this.code >= 400 && this.code < 500
  }
}

// ─── Internal ────────────────────────────────────────────────

interface SmtpResponse {
  code:  number
  lines: string[]   // text portions, one entry per response line
}

// SMTP responses are one or more lines:
//   "250-First line\r\n"   ← continuation (dash)
//   "250 Last line\r\n"    ← terminal (space)
//
// Returns null if the buffer doesn't yet contain a complete response.
// On success, also returns how many bytes were consumed so the caller
// can trim the buffer correctly (partial next-response may already be buffered).
function parseResponse(raw: string): { response: SmtpResponse; consumed: number } | null {
  const lines: string[] = []
  let   pos = 0

  while (pos < raw.length) {
    const eol = raw.indexOf('\r\n', pos)
    if (eol === -1) return null                // incomplete line — wait for more data

    const line = raw.slice(pos, eol)
    pos = eol + 2

    if (line.length < 4) return null           // malformed

    const code      = parseInt(line.slice(0, 3), 10)
    const separator = line[3]                  // '-' = more lines, ' ' = terminal
    const text      = line.slice(4)

    if (Number.isNaN(code)) return null

    lines.push(text)

    if (separator === ' ') {
      return { response: { code, lines }, consumed: pos }
    }
    // separator === '-': continue reading
  }

  return null   // no terminal line yet
}

// ─── Session ─────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

async function openSession(config: SmtpConfig): Promise<{
  /** Answers the Message-ID the message went out under. */
  sendMessage: (msg: SmtpMessage) => Promise<string>
  /** A wait ran out, so nothing more can be said on this session. */
  timedOut:    () => boolean
  quit:        () => Promise<void>
  // RSET, so a batch can reuse the session after one message fails.
  // `sendMailBatch` has always called it; the annotation had not named it, so
  // the only thing keeping the batch path working was that types are erased.
  reset:       () => Promise<void>
}> {
  const useTls = config.tls ?? (config.port === 465)

  // ── Async read state ──
  // Bun sockets are event-driven. We bridge to async/await by
  // parking a resolver here that the data handler resolves when
  // a complete SMTP response has been buffered.
  let incomingBuffer = ''
  let waitResolve: ((r: SmtpResponse) => void) | null = null

  // Set by whatever ends the session. A socket that closed while nothing was
  // waiting on it would otherwise cost the next wait its whole timeout.
  let failure: Error | null = null
  let expired = false
  let abort:   ((e: Error) => void) | null = null
  let drained: (() => void) | null = null
  let handshaken: ((ok: true) => void) | null = null
  let secured = false
  let upgraded = false

  function handleChunk(chunk: string) {
    incomingBuffer += chunk
    if (!waitResolve) return          // nobody waiting yet — keep buffering

    const parsed = parseResponse(incomingBuffer)
    if (!parsed) return               // incomplete response — keep buffering

    incomingBuffer = incomingBuffer.slice(parsed.consumed)
    const resolve  = waitResolve
    waitResolve    = null
    resolve(parsed.response)
  }

  function handleError(err: Error) {
    failure ??= err
    abort?.(failure)
  }

  function handleHandshake(ok: boolean, authorizationError: Error | null) {
    if (!ok || authorizationError) {
      const why = (authorizationError as NodeJS.ErrnoException | null)?.code ?? authorizationError?.message ?? 'refused'
      return handleError(new SmtpError(`TLS handshake with ${config.host}:${config.port} failed: ${why}`))
    }
    secured = true
    handshaken?.(true)
  }

  const timeoutMs = config.timeoutMs ?? 30_000

  /** One wait on the socket: ends when `park`'s callback is called, when the session fails, or at the timeout. */
  function bounded<T>(waitingFor: string, park: (done: (value: T) => void) => void): Promise<T> {
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer)
        abort = null
        waitResolve = null
        drained = null
        handshaken = null
      }
      const timer = setTimeout(() => {
        settle()
        const err = new SmtpError(`Timed out after ${timeoutMs}ms waiting ${waitingFor} (${config.host}:${config.port})`)
        // The reply may still arrive, and would be read as the answer to the
        // next command. The session ends here.
        failure ??= err
        expired = true
        socket.terminate()
        reject(err)
      }, timeoutMs)
      abort = (e) => { settle(); reject(e) }
      park((value) => { settle(); resolve(value) })
    })
  }

  // ── Connect ──
  // eslint-disable-next-line prefer-const
  let socket: ReturnType<typeof Bun.connect> extends Promise<infer S> ? S : never

  const connectPromise = Bun.connect({
    hostname: config.host,
    port:     config.port,
    tls:      useTls ? true : undefined,
    socket: {
      // After the upgrade these handlers still see the socket, and what they
      // are handed is ciphertext.
      data(_sock, data: Buffer) {
        if (!upgraded) handleChunk(data.toString('utf8'))
      },
      handshake(_sock, ok: boolean, err: Error | null) {
        if (!upgraded) handleHandshake(ok, err)
      },
      drain() { drained?.() },
      error(_sock, err: Error) {
        handleError(err)
      },
      close() {
        handleError(new SmtpError('Connection closed unexpectedly'))
      },
      // open() fires when the connection is established.
      // The server sends a 220 greeting immediately after — we read it via readResponse().
      open() {},
    },
  })

  // The connect gets the same deadline. `Bun.connect` to a black-holed address
  // does not reject on its own — the OS keeps retrying the SYN — so without
  // this the bound above would only start applying after a connection that may
  // never arrive.
  socket = await Promise.race([
    connectPromise,
    new Promise<never>((_, rej) => setTimeout(() => rej(new SmtpError(
      `Timed out after ${timeoutMs}ms connecting to ${config.host}:${config.port}`)), timeoutMs)),
  ]) as typeof socket

  // ── Helpers ──

  function readResponse(): Promise<SmtpResponse> {
    // Check if a full response is already in the buffer
    // (can happen when the server sends multiple responses back-to-back)
    const already = parseResponse(incomingBuffer)
    if (already) {
      incomingBuffer = incomingBuffer.slice(already.consumed)
      return Promise.resolve(already.response)
    }

    // Bounded: a host that accepts the connection and then says nothing would
    // park this for the life of the process.
    return bounded('for the server to respond', (done) => { waitResolve = done })
  }

  /**
   * The only way onto the socket. `write` takes as much as the kernel has room
   * for and answers how much that was; the rest is the caller's to send, so a
   * large attachment ignored here never reaches its terminating dot.
   */
  async function write(data: string): Promise<void> {
    const bytes = Buffer.from(data)
    let sent = 0
    try {
      while (sent < bytes.length) {
        if (failure) throw failure
        const n = socket.write(bytes.subarray(sent))
        if (n < 0) throw new SmtpError('Connection closed unexpectedly')
        sent += n
        if (sent < bytes.length) await bounded<void>('for the server to take the data', (done) => { drained = done })
      }
    } catch (err) {
      // Half a command is on the wire, so nothing more can be said on it.
      failure ??= err as Error
      socket.terminate()
      throw err
    }
  }

  async function command(cmd: string): Promise<SmtpResponse> {
    await write(cmd + '\r\n')
    return readResponse()
  }

  function assertCode(res: SmtpResponse, expected: number, context: string): void {
    if (res.code !== expected) {
      throw new SmtpError(
        `${context}: expected ${expected}, got ${res.code} — ${res.lines[0] ?? '(no message)'}`,
        res.code,
        res.lines.join('\n'),
      )
    }
  }

  // ── Greeting ──

  const greeting = await readResponse()
  assertCode(greeting, 220, 'SMTP greeting')

  // ── EHLO ──

  let ehlo = await command(`EHLO ${config.host}`)

  if (ehlo.code !== 250) {
    // Old server — fall back to HELO (no extensions, no STARTTLS)
    const helo = await command(`HELO ${config.host}`)
    assertCode(helo, 250, 'HELO')
    // No capabilities to parse — proceed directly to AUTH
  }

  // Capabilities are the text portions of the EHLO 250 response lines, uppercased.
  // e.g. "SIZE 35882577", "AUTH PLAIN LOGIN", "STARTTLS"
  let capabilities = ehlo.lines.map(l => l.toUpperCase())

  // ── STARTTLS ──
  // Only attempt if we're not already on TLS and server advertises it

  const offersStartTls = capabilities.some(c => c === 'STARTTLS' || c.startsWith('STARTTLS '))

  // Credentials never cross a plaintext connection. A server that offers no
  // STARTTLS -- or one whose STARTTLS line an attacker on the path stripped from
  // the EHLO reply -- was sent AUTH in the clear, and base64 is not encryption.
  // A loopback host is exempt, by the list Go's net/smtp PlainAuth uses: those
  // bytes never reach a network.
  if (!useTls && !offersStartTls && !LOOPBACK_HOSTS.has(config.host)) {
    try { await command('QUIT') } catch { /* refusing regardless */ }
    socket.end()
    throw new SmtpError(
      `${config.host}:${config.port} did not offer STARTTLS, so the credentials ` +
      'would have been sent unencrypted. Use implicit TLS (port 465 or tls: true) ' +
      'or a server that offers STARTTLS.'
    )
  }

  if (!useTls && offersStartTls) {
    const starttls = await command('STARTTLS')
    assertCode(starttls, 220, 'STARTTLS')

    // Upgrade the existing TCP socket to TLS in place.
    //
    // `socket.startTls()` does not exist and never did on any Bun this repo has
    // run — probed on 1.3.11, the property is `undefined` — so this threw
    // `socket.startTls is not a function` against every server that advertises
    // STARTTLS, which is every mainstream submission host on port 587. It went
    // unseen because the only mail server the drives talk to is the dev sink,
    // and a sink advertises no capabilities.
    //
    // The real API takes the handlers again (they are not carried over) and
    // returns a PAIR: `raw` is the original socket, `tls` is the encrypted one,
    // and everything after this must write to the second.
    const [, tlsSocket] = socket.upgradeTLS({
      tls: { serverName: config.host },
      socket: {
        data(_sock, data: Buffer) { handleChunk(data.toString('utf8')) },
        handshake(_sock, ok: boolean, err: Error | null) { handleHandshake(ok, err) },
        drain()                   { drained?.() },
        error(_sock, err: Error)  { handleError(err) },
        close()                   { handleError(new SmtpError('Connection closed unexpectedly')) },
        open()                    {},
      },
    })
    socket = tlsSocket
    upgraded = true

    // A write before the handshake is done is dropped, not queued.
    try {
      if (!secured) await bounded<true>('for the TLS handshake', (done) => { handshaken = done })
    } catch (err) {
      socket.terminate()
      throw err
    }

    // Re-EHLO over TLS — required by RFC 3207
    ehlo         = await command(`EHLO ${config.host}`)
    assertCode(ehlo, 250, 'EHLO after STARTTLS')
    capabilities = ehlo.lines.map(l => l.toUpperCase())
  }

  // ── AUTH ──

  const authLine = capabilities.find(c => c.startsWith('AUTH ') || c.startsWith('AUTH='))

  if (!authLine) {
    throw new SmtpError(
      'Server did not advertise AUTH capability. ' +
      'Ensure STARTTLS / TLS is configured correctly — servers typically ' +
      'only advertise AUTH after the connection is encrypted.'
    )
  }

  const mechanisms = authLine.replace(/^AUTH[= ]/, '').split(' ')

  if (mechanisms.includes('PLAIN')) {
    await authPlain(config.user, config.pass)
  } else if (mechanisms.includes('LOGIN')) {
    await authLogin(config.user, config.pass)
  } else {
    throw new SmtpError(
      `Server requires unsupported AUTH mechanism(s): ${mechanisms.join(', ')}. ` +
      'Junction supports PLAIN and LOGIN.'
    )
  }

  async function authPlain(user: string, pass: string): Promise<void> {
    // AUTH PLAIN credential format: "\0username\0password" base64-encoded
    const credentials = Buffer.from(`\0${user}\0${pass}`).toString('base64')
    const res = await command(`AUTH PLAIN ${credentials}`)
    assertCode(res, 235, 'AUTH PLAIN')
  }

  async function authLogin(user: string, pass: string): Promise<void> {
    // AUTH LOGIN: server challenges for username then password separately
    const challenge1 = await command('AUTH LOGIN')
    assertCode(challenge1, 334, 'AUTH LOGIN init')

    const challenge2 = await command(Buffer.from(user).toString('base64'))
    assertCode(challenge2, 334, 'AUTH LOGIN username')

    const authenticated = await command(Buffer.from(pass).toString('base64'))
    assertCode(authenticated, 235, 'AUTH LOGIN password')
  }

  // ── Public session methods ────────────────────────────────

  async function sendMessage(msg: SmtpMessage): Promise<string> {
    // Before ANY socket write. The last gate before the wire, and the only one
    // `sendMail` alone reaches.
    assertMessageAddresses(msg)
    // Every address that must RECEIVE this, which is not the same set as the
    // addresses that appear in the headers: a bcc is here and nowhere else.
    const recipients = envelopeRecipients(msg)
    const { header: idHeader, id } = messageIdFor(msg)
    // Built before MAIL FROM, so a refusal while writing it leaves no
    // transaction open behind it.
    const raw = buildMimeMessage(idHeader ? { ...msg, headers: { ...msg.headers, [idHeader]: id } } : msg)

    // A refusal mid-transaction abandons a half-open one — the session is
    // reusable and the next message would otherwise inherit this one's envelope
    // (RFC 5321 §4.1.1.5). Every 4xx and 5xx below is fatal for this message.
    const fatal = async (err: unknown): Promise<never> => {
      try { await reset() } catch { /* the session is going away regardless */ }
      throw err
    }

    // MAIL FROM
    const mailFrom = await command(`MAIL FROM:<${assertMailbox(msg.from, 'from').address}>`)
    try { assertCode(mailFrom, 250, 'MAIL FROM') } catch (e) { return fatal(e) }

    // RCPT TO — one command per recipient
    for (const addr of recipients) {
      const rcpt = await command(`RCPT TO:<${addr}>`)
      try { assertCode(rcpt, 250, `RCPT TO <${addr}>`) } catch (e) { return fatal(e) }
    }

    // DATA
    const dataReady = await command('DATA')
    try { assertCode(dataReady, 354, 'DATA') } catch (e) { return fatal(e) }

    // Construct and send the message body.
    // Dot-stuffing (RFC 5321 §4.5.2): any line beginning with "." must
    // have an extra "." prepended. The terminating sequence is "\r\n.\r\n".
    const stuffed = raw.replace(/^\.(.*)$/gm, '..$1')
    try {
      await write(stuffed + '\r\n.\r\n')
    } catch (err) {
      // A server refusing the size answers and hangs up mid-body; its reply
      // says more than the broken write does.
      const early = parseResponse(incomingBuffer)
      if (!early) throw err
      assertCode(early.response, 250, 'DATA end')
    }

    const dataEnd = await readResponse()
    assertCode(dataEnd, 250, 'DATA end')
    return id
  }

  async function quit(): Promise<void> {
    try {
      await command('QUIT')
    } catch {
      // Best-effort — server may close before we read the 221
    } finally {
      socket.end()
    }
  }

  // RSET — abort any half-finished mail transaction so the session can be
  // reused for the next message after a failure (RFC 5321 §4.1.1.5).
  async function reset(): Promise<void> {
    const r = await command('RSET')
    assertCode(r, 250, 'RSET')
  }

  return { sendMessage, quit, reset, timedOut: () => expired }
}

// ─── MIME builder ─────────────────────────────────────────────
//
// Produces a minimal but correct MIME message.
// html + text → multipart/alternative
// html only   → text/html
// text only   → text/plain
//
// Body encoding: quoted-printable (safe for 8-bit content over SMTP).
// Subject encoding: RFC 2047 encoded-word for non-ASCII.

const asList = (v: string | string[] | undefined): string[] =>
  v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]

/**
 * Who the envelope must name.
 *
 * `to` alone until now, so a `cc` was validated on the way in and then reached
 * no RCPT TO — the copied recipient never received the mail, no header said
 * they were meant to, and `send()` answered `sent`.
 */
export function envelopeRecipients(msg: SmtpMessage): string[] {
  return [...asList(msg.to), ...asList(msg.cc), ...asList(msg.bcc)]
    .map(a => assertMailbox(a, 'recipient').address)
}

/**
 * The message's Message-ID: the one stated, or one minted on the From's
 * domain. Minted HERE because a reply's In-Reply-To must name an id the app
 * learned from `send()`; an id a relay assigns is one it never sees.
 */
export function messageIdFor(msg: Pick<SmtpMessage, 'from' | 'headers'>): { header: string | null, id: string } {
  const stated = Object.keys(msg.headers ?? {}).find(k => k.toLowerCase() === 'message-id')
  if (stated) return { header: null, id: msg.headers![stated] }
  const domain = assertMailbox(msg.from, 'from').address.split('@').pop()!
  return { header: 'Message-ID', id: `<${crypto.randomUUID()}@${domain}>` }
}

/**
 * A header NAME is as injectable as its value, and nothing checked one.
 *
 * While `headers` was dropped between the adapter and the wire this could not
 * be reached; passing it through is what makes it reachable, so the guard lands
 * in the same change. A name is a token — no colon, no space, no control
 * character — and `assertHeaderValue` already owns the value.
 */
export function assertHeaderName(name: string): string {
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name))
    throw new SmtpError(
      `Mail: "${name}" is not a header name — a name is letters, digits and ` +
      `-!#$%&'*+.^_\`|~, with no colon, space or line break`)
  return name
}

/**
 * A Content-ID, as the HTML names it after `cid:`.
 *
 * It reaches a header inside angle brackets and a URL in the HTML, so it is
 * held to the characters both read the same way: letters, digits and
 * `.-_@`. A `>` would close the id early and a space would end the URL.
 */
export function assertContentId(cid: string): string {
  if (!/^[A-Za-z0-9._@-]{1,100}$/.test(cid))
    throw new SmtpError(
      `Mail: "${cid}" is not a content id — an inline attachment's cid is ` +
      `1 to 100 letters, digits and . - _ @, as the HTML writes it after cid:`)
  return cid
}

/**
 * The whole message as the text SMTP would send after DATA: its headers, its
 * Message-ID (stated, or minted on the From's domain) and its MIME body.
 *
 * For a transport that takes a finished message rather than a conversation —
 * Microsoft Graph's `sendMail` with a MIME body, SES's `SendRawEmail` — so a
 * mailer over one is graded by the same guards and writes the same parts
 * (text and HTML as alternatives, Reply-To, the caller's headers) as this
 * file's own. `bcc` is in no header, as here; such a transport takes the blind
 * recipients beside the message, never inside it.
 */
export function toMime(msg: SmtpMessage): { raw: string; messageId: string } {
  assertMessageAddresses(msg)
  const { header, id } = messageIdFor(msg)
  return { raw: buildMimeMessage(header ? { ...msg, headers: { ...msg.headers, [header]: id } } : msg), messageId: id }
}

/** Base64, in the 76-column lines a MIME body part is folded to. */
function base64Lines(content: ArrayBuffer | Uint8Array | string): string {
  const b64 = typeof content === 'string'
    ? Buffer.from(content, 'utf8').toString('base64')
    : Buffer.from(content instanceof ArrayBuffer ? new Uint8Array(content) : content).toString('base64')
  return (b64.match(/.{1,76}/g) ?? []).join('\r\n')
}

function buildMimeMessage(msg: SmtpMessage): string {
  const date     = new Date().toUTCString()
  const boundary = `----=_Part_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`

  // Every value goes through the encoder, which REFUSES a line break rather
  // than encoding it. `From`/`To`/`Reply-To` used to be interpolated raw, so a
  // CRLF in any of them wrote a header of the caller's choosing into a message
  // the app composed.
  const to = asList(msg.to).map(formatMailbox).join(', ')
  const cc = asList(msg.cc).map(formatMailbox).join(', ')

  const baseHeaders = [
    `From: ${formatMailbox(msg.from)}`,
    `To: ${to}`,
    // A copy is visible by definition. `bcc` is deliberately NOT here — it is
    // in the envelope and in no header, which is the whole of what makes it
    // blind; emitting it is how every blind recipient learns about the others.
    ...(cc ? [`Cc: ${cc}`] : []),
    `Subject: ${encodeMimeHeader(msg.subject)}`,
    `Date: ${date}`,
    `MIME-Version: 1.0`,
    ...(msg.replyTo ? [`Reply-To: ${formatMailbox(msg.replyTo)}`] : []),
    // The caller's own headers, name and value both graded. Last, so a caller
    // cannot restate `From` or `Content-Type` ahead of the message's own.
    ...Object.entries(msg.headers ?? {}).map(([k, v]) =>
      `${assertHeaderName(k)}: ${encodeMimeHeader(String(v))}`),
  ].map(foldHeader)

  // Attachments: the whole message becomes multipart/mixed, with everything
  // above as the first part. Built by wrapping rather than by a fourth branch,
  // so the alternative/html/text shapes below stay the only place body
  // structure is decided. An inline image is wrapped one level further in:
  // multipart/related around the body, so `cid:` in the HTML resolves to a
  // part beside it (`FJS-1666`). In mixed, as it used to go, it is a stray file
  // and a broken image.
  const files  = msg.attachments?.filter(a => a.cid === undefined) ?? []
  const inline = msg.attachments?.filter(a => a.cid !== undefined) ?? []
  if (inline.length && !msg.html)
    throw new SmtpError('Mail: an inline attachment (cid) needs an html body to draw it — a plain-text body has nowhere to put an image')
  if (files.length || inline.length) {
    const outer = files.length ? 'mixed' : 'related'
    const part  = `----=_${outer}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
    const inner = buildMimeMessage({ ...msg, attachments: files.length ? inline : undefined, headers: undefined })
    const blank = inner.indexOf('\r\n\r\n')
    const innerHeaders = inner.slice(0, blank).split('\r\n')
      .filter(h => /^(Content-Type|Content-Transfer-Encoding):/i.test(h))
    const innerBody = inner.slice(blank + 4)
    const parts = files.length ? files : inline

    return [
      ...baseHeaders,
      // `type` names the part the related parts belong to (RFC 2387).
      `Content-Type: multipart/${outer}; boundary="${part}"` +
        (outer === 'related' ? `; type="${msg.text ? 'multipart/alternative' : 'text/html'}"` : ''),
      '',
      `--${part}`,
      ...innerHeaders,
      '',
      innerBody,
      ...parts.flatMap(a => [
        `--${part}`,
        // The filename reaches a header, so it is graded like one.
        `Content-Type: ${assertHeaderValue(a.type ?? 'application/octet-stream', 'attachment.type')}; ` +
          mimeParam('name', a.filename),
        'Content-Transfer-Encoding: base64',
        ...(a.cid === undefined
          ? [`Content-Disposition: attachment; ${mimeParam('filename', a.filename)}`]
          : [`Content-ID: <${assertContentId(a.cid)}>`,
             `Content-Disposition: inline; ${mimeParam('filename', a.filename)}`]),
        '',
        base64Lines(a.content),
      ]),
      `--${part}--`,
    ].join('\r\n')
  }

  // Multipart/alternative (HTML + plain text)
  if (msg.html && msg.text) {
    return [
      ...baseHeaders,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      quotedPrintable(msg.text),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      quotedPrintable(msg.html),
      '',
      `--${boundary}--`,
    ].join('\r\n')
  }

  // HTML only
  if (msg.html) {
    return [
      ...baseHeaders,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      quotedPrintable(msg.html),
    ].join('\r\n')
  }

  // Plain text only (fallback)
  return [
    ...baseHeaders,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(msg.text ?? ''),
  ].join('\r\n')
}

// ─── Encoding helpers ─────────────────────────────────────────

// RFC 2047 encoded-word for non-ASCII header values (e.g. subjects with emoji).
// Passes ASCII-only values through unchanged — no unnecessary encoding.
function encodeMimeHeader(value: string): string {
  // A CRLF is REFUSED and never encoded. Base64ing it looks like it closes the
  // hole and does not: an encoded-word is decoded by the receiving agent, and
  // an encoder is the wrong owner of a rule about what may be sent at all.
  assertHeaderValue(value, 'header')
  if (/^[\x20-\x7E]*$/.test(value)) return value
  // One word per 45 bytes, cut on a code point: a word is at most 75 octets
  // (RFC 2047 § 2), and a single word holding a long subject is one unbroken
  // token that `foldHeader` has nowhere to fold.
  const words: string[] = []
  let chunk = ''
  for (const ch of value) {
    if (chunk && Buffer.byteLength(chunk + ch) > 45) { words.push(chunk); chunk = '' }
    chunk += ch
  }
  words.push(chunk)
  return words.map(w => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ')
}

/**
 * A header parameter holding a caller's text. The quoted form escapes `"` and
 * `\` -- left raw, a `"` ends the value early and the rest reads as further
 * parameters. A name that is not printable ASCII adds the RFC 2231 `name*=`
 * form beside an ASCII fallback, since a raw 8-bit byte in a header has no
 * defined charset.
 */
function mimeParam(name: string, value: string): string {
  assertHeaderValue(value, `attachment.${name}`)
  const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`
  if (/^[\x20-\x7e]*$/.test(value)) return `${name}=${quote(value)}`
  const fallback = Array.from(value, ch => /^[\x20-\x7e]$/.test(ch) ? ch : '_').join('')
  const pct = encodeURIComponent(value.toWellFormed()).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${name}=${quote(fallback)}; ${name}*=UTF-8''${pct}`
}

const HEADER_LINE_SOFT = 78    // RFC 5322 § 2.1.1 SHOULD
const HEADER_LINE_MAX  = 998    // RFC 5322 § 2.1.1 MUST

/**
 * A header line folded at its whitespace (RFC 5322 § 2.2.3). A caller cannot
 * fold a value itself — `assertHeaderValue` refuses every CRLF — so the writer
 * is the one place a 30-id References gets under 998 octets. A line with no
 * whitespace to fold at is refused rather than sent malformed.
 */
function foldHeader(line: string): string {
  if (line.length <= HEADER_LINE_SOFT) return line
  const lines: string[] = []
  let cur = ''
  for (const piece of line.match(/[ \t]*[^ \t]+|[ \t]+$/g) ?? [line]) {
    if (cur && cur.length + piece.length > HEADER_LINE_SOFT && /^[ \t]+[^ \t]/.test(piece)) {
      lines.push(cur)
      cur = piece
    } else cur += piece
  }
  lines.push(cur)
  for (const l of lines) if (Buffer.byteLength(l) > HEADER_LINE_MAX)
    throw new SmtpError(`Mail: header ${line.slice(0, line.indexOf(':'))} has a run longer than ${HEADER_LINE_MAX} octets with no whitespace to fold at`)
  return lines.join('\r\n')
}

// Quoted-printable encoding per RFC 2045.
// Encodes non-ASCII bytes, trailing whitespace, and lone dots.
// Lines are wrapped at 76 characters as required by the spec.
function quotedPrintable(input: string): string {
  const encoder = new TextEncoder()

  // Encode character-by-character:
  //   - \t and printable ASCII (0x20–0x7E) except '=' → literal
  //   - everything else → =XX hex escape
  const encodedLines = input
    .split('\n')
    .map(line => {
      // Normalize \r\n to \n first (we'll re-add \r\n at the join step)
      const stripped = line.replace(/\r$/, '')
      let result = ''

      for (const char of stripped) {
        const cp = char.codePointAt(0)!
        if (char === '\t' || (cp >= 0x20 && cp <= 0x7E && char !== '=')) {
          result += char
        } else {
          result += encoder
            .encode(char)
            .reduce((acc, byte) => acc + `=${byte.toString(16).toUpperCase().padStart(2, '0')}`, '')
        }
      }

      // Encode trailing whitespace — required by RFC 2045
      result = result.replace(/[ \t]+$/, m =>
        [...m].map(c => `=${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`).join('')
      )

      return wrapQpLine(result)
    })

  return encodedLines.join('\r\n')
}

// Wrap a QP-encoded line at 76 characters.
// Insertions must not split a =XX sequence.
function wrapQpLine(line: string): string {
  if (line.length <= 76) return line

  const chunks: string[] = []
  let   remaining = line

  while (remaining.length > 76) {
    // Find the last safe split point at or before column 75 (1 char for soft line break '=')
    let split = 75

    // Don't split in the middle of a =XX escape
    while (split > 0) {
      // A split is unsafe if it would put '=' or '=X' at the end of the chunk
      const tail = remaining.slice(split - 1, split + 1)
      if (tail.includes('=') && remaining[split - 1] === '=') {
        split--
        continue
      }
      if (remaining[split - 2] === '=') {
        split -= 2
        continue
      }
      break
    }

    chunks.push(remaining.slice(0, split) + '=')  // soft line break
    remaining = remaining.slice(split)
  }

  chunks.push(remaining)
  return chunks.join('\r\n')
}

// ─── Public API ───────────────────────────────────────────────

/**
 * Send a single email via SMTP.
 * Opens a connection, authenticates, sends, and quits.
 *
 * For high-volume use, connection pooling should be layered on top —
 * this function is intentionally stateless and connection-per-send.
 *
 * @returns the Message-ID the message went out under
 * @throws SmtpError on connection failure, auth failure, or rejected message
 */
export async function sendMail(config: SmtpConfig, message: SmtpMessage): Promise<string> {
  const session = await openSession(config)
  try {
    return await session.sendMessage(message)
  } finally {
    await session.quit()
  }
}

/**
 * Send many messages over ONE SMTP session.
 *
 * Connection-per-send costs a full TCP + TLS + EHLO + AUTH handshake per
 * message; a batch of N previously opened N parallel sessions (which some
 * providers rate-limit as abuse). This opens one session, pipelines the
 * messages sequentially (MAIL FROM → RCPT → DATA per message, RSET after a
 * failure so the next message starts clean), and QUITs once.
 *
 * Per-message failures don't abort the batch — each result carries ok/error.
 */
export async function sendMailBatch(
  config:   SmtpConfig,
  messages: SmtpMessage[]
): Promise<Array<{ ok: boolean; id?: string; error?: string }>> {
  if (!messages.length) return []

  let session = await openSession(config)
  const results: Array<{ ok: boolean; id?: string; error?: string }> = []
  const failRest = (why: string, err: unknown): void => {
    const reason = `${why}: ${err instanceof Error ? err.message : err}`
    while (results.length < messages.length) results.push({ ok: false, error: reason })
  }
  try {
    for (const msg of messages) {
      try {
        results.push({ ok: true, id: await session.sendMessage(msg) })
      } catch (err) {
        results.push({ ok: false, error: err instanceof Error ? err.message : String(err) })
        // A timed-out session cannot be reset. The message that timed out stays
        // failed and is not resent: the server may have taken it.
        if (session.timedOut()) {
          if (results.length === messages.length) break
          try {
            session = await openSession(config)
          } catch (openErr) {
            // Any failure to reconnect is the answer for every message left.
            failRest('session lost after a timeout', openErr)
            break
          }
          continue
        }
        // Clear any half-finished transaction; if RSET itself fails the
        // session is unusable — fail the remaining messages and stop.
        try {
          await session.reset()
        } catch (resetErr) {
          failRest('session lost after failure', resetErr)
          break
        }
      }
    }
  } finally {
    await session.quit()
  }
  return results
}
