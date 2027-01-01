import { describe, expect, test } from 'bun:test'
import { roomSend, verdict, words, type Mode } from '../src/domain/clerk/verdict.ts'

const ALL = (mode: Mode) => ({ basecamp: mode, tpm: mode, bcamp: mode, workbench: mode })
const on = (command: string, modes: Record<string, Mode> = ALL('ask')) =>
  verdict(command, { modes, basecamp: 'basecamp', folders: ['/repo', '/code'] }).do

describe('words', () => {
  test('quotes keep their text', () => {
    expect(words(`tpm todos note 1 --body 'a; $(b)\nc' "d \\"e\\""`)).toEqual(['tpm', 'todos', 'note', '1', '--body', 'a; $(b)\nc', 'd "e"'])
  })
  for (const c of ['a; b', 'a && b', 'a | b', 'a > x', 'a < x', 'a $(b)', 'a `b`', 'a $HOME', 'a "$HOME"', 'a "`b`"', 'a\nb', 'a "x\ny"', 'a *', 'a ?', 'a [x]', 'a {1,2}', 'a ~/x', 'a --f=~', "a 'x", 'a "x', 'a \\; b', 'a # c', '(a)', '', '   '])
    test(`not simple: ${JSON.stringify(c)}`, () => expect(words(c)).toBeNull())
})

describe('a send into the room the chat came from', () => {
  const place = { channelExternalId: 'c1', rootExternalId: 'p1', label: '# general' }
  test('is named on the card, with its thread', () => {
    expect(roomSend('workbench chat send c1 --message "hi" --yes', place)).toEqual({ to: '# general', message: 'hi' })
    expect(roomSend('workbench chat send c1 --thread p1 --message "hi" --yes', place)).toEqual({ to: '# general, in this thread', message: 'hi' })
  })
  for (const c of ['workbench chat send c2 --message a --yes', 'workbench chat send c1 --thread p2 --message a --yes', 'workbench chat send c1 --id c2 --message a --yes',
    'workbench chat send c1 --thread p1 --thread p2 --message a --yes', 'workbench chat send c1 --message a --message b --yes', 'workbench chat send c1 --message --thread p1 --yes'])
    test(`${c} is not`, () => expect(roomSend(c, place)).toBeNull())
})

describe('reads run under ask', () => {
  for (const c of [
    'basecamp show https://3.basecamp.com/1/buckets/2/todos/3 --json', 'basecamp todos list --in 5 --json', 'basecamp search "a b" --limit 3',
    'basecamp docs uploads list', 'basecamp me', 'basecamp events 123', 'basecamp todos create --help',
    'tpm projects list', 'tpm articles show x --heading "A b"', 'tpm clients find --json', 'tpm todos note --help', 'tpm profiles',
    'bcamp apps logs web --tail 50', 'bcamp apps deploy web', 'bcamp variables set web --key K --value V', 'bcamp fleet health --all-profiles',
    'workbench chat read general', 'workbench chat send ana --message "hi"',
    'git status', 'git log --oneline -5', 'git diff HEAD~1 -- wiki/a.md', 'rg -n "a|b" wiki', 'rg --files /code', "rg -g '*.md' x", 'ls -la /code',
    'lscpu', 'lsblk -o NAME,SIZE,TYPE', 'free -h', 'df -h', 'hostnamectl', 'uname -a', 'date +%F',
  ]) test(c, () => expect(on(c)).toBe('run'))
})

describe('everything else asks', () => {
  for (const c of [
    'hostnamectl set-hostname x', 'date -s 2020-01-01', 'date 01010000', 'lspci -A x', 'df > x',
    'basecamp todos create "x" --in 1', 'basecamp todos complete 1', 'basecamp api get /x', 'basecamp files download 1', 'basecamp show 1 --download-attachments',
    'basecamp todos list --out x', 'basecamp todos list --cache-dir /tmp', 'basecamp auth token', 'basecamp events ticket', 'basecamp --json todos list',
    'basecamp chat post -- --help', 'basecamp todos create --content --help',
    'tpm todos done 1', 'tpm projects remove 1', 'tpm projects advance x', 'tpm apiKeys find', 'tpm x find --where @/etc/passwd', 'tpm x find --where=@k',
    'bcamp apps deploy web --yes', 'bcamp apps deploy web --ye', 'bcamp apps deploy web -y', 'bcamp apps rollback web --yes=true', 'bcamp variables set web --yes true',
    'bcamp variables reveal web', 'bcamp variables exportSecrets web', 'bcamp hub find', 'bcamp apiKeys find',
    'workbench chat send ana --message "hi" --yes',
    'tpm projects list; tpm projects remove 1', 'tpm projects list $(tpm projects remove 1)', 'tpm projects list > x', 'basecamp show x && basecamp todos complete 1',
    '/usr/bin/tpm projects list', 'env tpm projects list', 'A=1 tpm projects list', "sh -c 'tpm projects remove 1'", 'echo 1 | xargs tpm todos done',
    'tpm\u00a0projects list', 'tpm projects\u2003list', 'tpm projects list\n tpm projects remove 1',
    'rg --pre=sh x', 'rg --pre sh x', "rg --pre-glob '*' x", 'rg --hostname-bin=x y', 'rg -z x', 'rg -L x', 'rg -nL x', 'rg -f /etc/passwd', 'rg x /etc', 'rg -e x /etc', 'rg x ../other', 'ls /etc', 'ls ..',
    'git log --output=x', 'git diff --outp=x', 'git diff --ext-diff', 'git show --textconv', 'git -c core.pager=sh log', 'git -C /x status', 'git diff --no-index /etc/passwd x', 'git push', 'cat /etc/passwd', 'curl x',
  ]) test(JSON.stringify(c), () => expect(on(c)).toBe('ask'))
})

describe('modes', () => {
  test('read refuses a change, simple or not', () => {
    for (const c of ['tpm projects remove 1', 'tpm projects list; tpm projects remove 1', 'tpm projects list > x', 'env tpm todos done 1'])
      expect(on(c, ALL('read'))).toBe('refuse')
    expect(on('tpm projects list', ALL('read'))).toBe('run')
    expect(on('tpm projects list > x', { tpm: 'read', basecamp: 'ask' })).toBe('refuse')
  })
  test('a compound command naming any read or off program is refused, naming it', () => {
    const at = { modes: { tpm: 'read', basecamp: 'ask' } as Record<string, Mode>, basecamp: 'basecamp', folders: ['/repo'] }
    expect(verdict('basecamp me && tpm todos done 1', at)).toMatchObject({ do: 'refuse', skill: 'tpm' })
    expect(verdict('basecamp me && workbench chat rooms', at)).toMatchObject({ do: 'refuse', skill: 'workbench' })
    expect(verdict('basecamp me | head', at)).toMatchObject({ do: 'ask', skill: 'basecamp' })
  })
  test('a jq that can read the environment is not a read', () => {
    for (const c of ["basecamp me --jq 'env|length'", 'basecamp me --jq=$ENV', "basecamp me --jq '.a' --jq '$ENV.X'", 'basecamp me --jq=\'import "x" as y; .\'', "basecamp me --jq 'INCLUDE'"])
      expect(on(c)).toBe('ask')
    expect(on("basecamp me --jq '.data.name'")).toBe('run')
  })
  test('a flag that would sign in elsewhere or read a file is not a read', () => {
    for (const c of ['tpm use find', 'tpm login get --url http://x', 'bcamp logout find', 'bcamp apps find --where @/etc/passwd', 'bcamp apps find --data=@k', 'workbench rooms find --query @f', '--url x tpm projects list', 'tpm --url x projects list'])
      expect(on(c)).toBe('ask')
    expect(on('workbench chat read @ana')).toBe('run')
    expect(on('workbench chat send @ana --message "@bo look"')).toBe('run')
  })
  test('a send is laid out only in its one plain spelling', () => {
    const sent = (tail: string) => (verdict(`workbench chat send ${tail}`, { modes: ALL('ask'), basecamp: 'basecamp', folders: ['/repo'] }) as { send?: unknown }).send
    expect(sent('@ana --yes --message=hi')).toEqual({ to: '@ana', message: 'hi' })
    for (const tail of ['ana --message a --message b --yes', 'ana --message a --id bo --yes', '--id bo --message a --yes', 'ana --message a --thread p1 --yes', 'ana --message a --profile x --yes', `ana --message '"a"' --yes`, 'ana --message - --yes', 'ana --message a --yes false', 'ana bo --message a --yes', '--message a ana --yes'])
      expect(sent(tail)).toBeUndefined()
  })
  test('off refuses a read, and a program with no skill is off', () => {
    expect(on('tpm projects list', ALL('off'))).toBe('refuse')
    expect(on('workbench chat rooms', { tpm: 'free' })).toBe('refuse')
    expect(on('curl x', ALL('off'))).toBe('refuse')
  })
  test('free runs a simple change and still asks for a compound one', () => {
    expect(verdict('tpm todos done 1', { modes: ALL('free'), basecamp: 'basecamp', folders: ['/repo'] })).toEqual({ do: 'run', skill: 'tpm', change: true })
    expect(on('tpm todos done 1; rm x', ALL('free'))).toBe('ask')
  })
  test('a skill with no program makes its commands ask', () => {
    expect(on('python3 x.py', { 'daily-check': 'ask' })).toBe('ask')
  })
  test('TODOS_BIN names the Basecamp program', () => {
    const at = { modes: ALL('ask'), basecamp: '/x/bc', folders: ['/repo'] }
    expect(verdict('/x/bc me', at).do).toBe('run')
    expect(verdict('basecamp me', at).do).toBe('ask')
  })
  test('a link inside a folder that leads out is outside', () => {
    expect(verdict('ls link', { modes: ALL('ask'), basecamp: 'basecamp', folders: ['/repo'], real: p => p === '/repo/link' ? '/etc' : p }).do).toBe('ask')
  })
  test('a cloud run is read and planned freely, and started only on the owner\'s yes', () => {
    for (const c of ['workbench cloud status', 'workbench cloud start hunt --package mesa', 'workbench cloud close r1']) expect(on(c)).toBe('run')
    for (const c of ['workbench cloud start ci --yes', 'workbench cloud start ci --yes=true', 'workbench cloud close r1 --yes', 'workbench atlas startCloud --id ci']) {
      expect(on(c)).toBe('ask')
      expect(on(c, ALL('read'))).toBe('refuse')
    }
  })
  test('a chat send is laid out', () => {
    expect(verdict('workbench chat send ana --message "hi there" --yes', { modes: ALL('ask'), basecamp: 'basecamp', folders: ['/repo'] }))
      .toEqual({ do: 'ask', skill: 'workbench', send: { to: 'ana', message: 'hi there' } })
  })
})
