import type { AgentInfo, CommandRunInput, On, SessionUsage, TurnCompleteInput } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

import { CACHE_ICON, CONTEXT_ICON, bars, cacheOf, effortOf, fmt, layout, parseGit, shortPath } from '../hooks/register'

const NOW = Date.parse('2026-12-02T12:00:00Z')

const USAGE = {
  startedAt: NOW - 60_000,
  context: { tokens: 123_456, window: 1_000_000, percent: 61.7 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 72.4, resetsAt: '2026-12-02T13:05:30Z' },
    { kind: 'seven_day', percentUsed: 23, resetsAt: '2026-12-05T16:00:00Z' },
  ],
  promptCache: { isWarm: true, expiresAt: NOW + 95_000, ttl: '5m' as const },
}

test('formats tokens as the bash statusline did', () => {
  expect([999, 1234, 12_000, 99_960, 123_456, 999_499, 999_600, 1_250_000].map(fmt)).toEqual([
    '999', '1.2k', '12k', '100k', '123k', '999k', '1M', '1.3M',
  ])
})

test('shortens paths past three components', () => {
  expect(shortPath('/Users/me', '/Users/me')).toBe('~')
  expect(shortPath('/Users/me/a/b', '/Users/me')).toBe('~/a/b')
  expect(shortPath('/Users/me/a/b/c', '/Users/me')).toBe('~/a/.../c')
  expect(shortPath('/nix/store/x/y', '/Users/me')).toBe('/nix/.../y')
  expect(shortPath('/nix/store/abc', '/Users/me')).toBe('/nix/store/abc')
  expect(shortPath('/Users/meow', '/Users/me')).toBe('/Users/meow')
})

test('reads git status porcelain v2', () => {
  const clean = '# branch.oid abc1234def\n# branch.head master\n# branch.upstream origin/master\n# branch.ab +0 -0\n'
  expect(parseGit(clean)).toBe(' [master]')
  expect(parseGit(`${clean}1 .M N... 100644 100644 100644 a b f\n`)).toBe(' [master*]')
  expect(parseGit(clean.replace('+0 -0', '+3 -1'))).toBe(' [master+3-1]')
  expect(parseGit('# branch.oid abc1234def\n# branch.head (detached)\n')).toBe(' [abc1234]')
})

test('lays out both lines', () => {
  const rows = layout({
    now: NOW,
    home: '/Users/me',
    cwd: '/Users/me/.nix',
    git: ' [master*]',
    model: 'Opus 5.5',
    window: 200_000,
    usage: USAGE,
  })
  expect(rows.map(r => r.map(s => s.text).join(''))).toEqual([
    '~/.nix [master*]',
    `Opus 5.5 ▀▀▀▀▀▀▀▀ 1h05m ${CACHE_ICON} 1:35 ${CONTEXT_ICON} 123k/200k`,
  ])
  expect(rows[1]?.map(s => [s.color, s.bg])).toEqual([
    ['gray', undefined], [undefined, undefined],
    ['yellow', 'white'], ['yellow', 'gray'], ['gray', 'gray'], ['yellow', undefined], [undefined, undefined],
    ['yellow', undefined], [undefined, undefined], ['yellow', undefined], ['white', undefined], ['gray', undefined],
  ])
})

test('reads the effort from the command JSON', () => {
  expect(effortOf('{"effort":{"level":"xhigh"},"thinking":{"enabled":true}}')).toBe('xHigh')
  expect(effortOf('{"effort":{"level":"medium"}}')).toBe('Med')
  expect(effortOf('{"effort":{"level":"high"},"thinking":{"enabled":false}}')).toBeUndefined()
  expect(effortOf('{"model":{}}')).toBeUndefined()
  expect(effortOf('{"effort":{"level":"toString"}}')).toBe('toString')
  expect(effortOf('not json')).toBeUndefined()
  expect(effortOf(null)).toBeUndefined()
})

test('draws two bars in one row', () => {
  expect(bars(0.25, 0.5, 'cyan', 'white', 4)).toEqual([
    { text: '▀', color: 'cyan', bg: 'white' },
    { text: '▀', color: 'gray', bg: 'white' },
    { text: '▀▀', color: 'gray', bg: 'gray' },
  ])
})

test('any use shows one cell, none shows none', () => {
  expect(bars(0.04, 0, 'cyan', 'white', 8)).toEqual([
    { text: '▀', color: 'cyan', bg: 'gray' },
    { text: '▀▀▀▀▀▀▀', color: 'gray', bg: 'gray' },
  ])
  // Only a spent window fills the bar.
  expect(bars(0.94, 1, 'cyan', 'white', 8)).toEqual([
    { text: '▀▀▀▀▀▀▀', color: 'cyan', bg: 'white' },
    { text: '▀', color: 'gray', bg: 'white' },
  ])
})

test('a cold cache and no limits yet', () => {
  const rows = layout({
    now: NOW,
    home: '/Users/me',
    cwd: '/tmp',
    git: '',
    model: 'Opus 5.5',
    usage: {
      startedAt: NOW,
      context: { window: 1_000_000 },
      rateLimits: [],
      promptCache: { isWarm: false, expiresAt: NOW - 1, ttl: '1h' },
    },
  })
  expect(rows.map(r => r.map(s => s.text).join(''))).toEqual(['/tmp', `Opus 5.5 ${CACHE_ICON} cold`])
})

const labeled = (rawMaxTokens = 200_000) =>
  ({ ...USAGE, context: { ...USAGE.context, breakdown: { modelLabel: 'Opus 5.5', rawMaxTokens } } }) as unknown as SessionUsage

// `cwd`, the model, and a git that is a repo once `repo.dirs` is set.
function world(on: On, cwd: string) {
  const repo = { dirs: '', status: '# branch.oid abc\n# branch.head master\n', runs: 0, fails: 0, revFails: 0 }
  const mtimes: Record<string, number> = {}
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('env.get', () => ({ value: '/Users/me' }))
  on('process.run', (_, e) => {
    const isStatus = e.argv.includes('status')
    if (isStatus) repo.runs++
    if (isStatus && repo.fails-- > 0) throw new Error('timed out')
    if (!isStatus && repo.revFails-- > 0) throw new Error('timed out')
    const ok = { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    if (!repo.dirs) return { value: { ...ok, exitCode: 128, stdout: '' } }
    return { value: { ...ok, stdout: isStatus ? repo.status : `${repo.dirs}\n` } }
  })
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: 0, mtimeMs: mtimes[e.path] ?? 1, isLink: false } }))
  return { repo, mtimes }
}

const mountLine = ($: Engine, text: string | null = null) =>
  $.ui.mount({
    plugin: 'statusline',
    component: 'StatusLine',
    surface: 'terminal',
    props: { text, isManaged: false, isWorking: false, maxRows: 5, columns: 120 },
  })

const line = async (ui: Awaited<ReturnType<typeof mountLine>>, re: RegExp) => (await ui.find({ type: 'Text', text: re }))?.text

test('the status line draws on the terminal', async ($, on) => {
  world(on, '/Users/me/.nix')
  let window = 200_000
  on('session.usage', (_, e) => ({ value: e.breakdown ? labeled(window) : (USAGE as unknown as SessionUsage) }))
  on('command.run', () => ({ text: '' }))
  const clock = mock.clock(on, { now: NOW })

  await $.session.start({ cwd: '/Users/me/.nix', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await mountLine($, JSON.stringify({ effort: { level: 'high' } }))
  expect(await line(ui, /^~\/\.nix/)).toBe('~/.nix')
  expect(await line(ui, /^Opus/)).toBe(`Opus 5.5 · High ▀▀▀▀▀▀▀▀ 1h05m ${CACHE_ICON} 1:35 ${CONTEXT_ICON} 123k/200k`)
  // The command's output is replaced, not kept.
  expect(await ui.keepsBeneath()).toBe(false)

  window = 400_000
  await $.command.run({ command: 'autocompact', args: '400k' } as unknown as CommandRunInput)
  await clock.settle()
  expect(await line(ui, /^Opus/)).toMatch(/123k\/400k$/)
  await ui.unmount()
})

test('a throwing draw hides the command output', async ($, on) => {
  world(on, '/r1')
  on('session.usage', (_, e) => {
    if (!e.breakdown) throw new Error('usage')
    return { value: labeled() }
  })
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r1', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await mountLine($, '{"session_id":"x"}')
  expect(await ui.keepsBeneath()).toBe(false)
  expect(await ui.find({ type: 'Text' })).toBeFalsy()
  await ui.unmount()
})

test('a failing breakdown still draws the line, and is retried', async ($, on) => {
  world(on, '/r2')
  let fails = 1
  on('session.usage', (_, e) => {
    if (e.breakdown && fails-- > 0) throw new Error('breakdown')
    return { value: labeled() }
  })
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r2', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await mountLine($)
  expect(await line(ui, /^\/r2/)).toBe('/r2')
  expect(await line(ui, /^claude-opus-5-5 /)).toBeTruthy()
  await clock.advance(1000)
  expect(await line(ui, /^Opus 5\.5 /)).toBeTruthy()
  await ui.unmount()
})

test('a breakdown that keeps failing is retried with a backoff', async ($, on) => {
  world(on, '/r5')
  let calls = 0
  on('session.usage', (_, e) => {
    if (e.breakdown) {
      calls++
      throw new Error('breakdown')
    }
    return { value: USAGE as unknown as SessionUsage }
  })
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r5', surface: 'terminal', isInteractive: true })
  await clock.advance(40_000)
  // At start, then at 1 s, 6 s, 16 s, 36 s.
  expect(calls).toBe(5)
})

test('a slow breakdown runs one at a time and blocks nothing', async ($, on) => {
  world(on, '/r6')
  const clock = mock.clock(on, { now: NOW })
  let calls = 0
  let inFlight = 0
  let most = 0
  on('session.usage', async (_, e) => {
    if (!e.breakdown) return { value: USAGE as unknown as SessionUsage }
    calls++
    most = Math.max(most, ++inFlight)
    await clock.sleep(3500)
    inFlight--
    return { value: labeled() }
  })
  on('command.run', () => ({ text: 'done' }))
  on('turn.complete', () => ({ text: '' }))
  // None waits for the breakdown, which the clock holds.
  await $.session.start({ cwd: '/r6', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'help', args: '' } as unknown as CommandRunInput)).text).toBe('done')
  await $.turn.complete({ reason: 'end' } as unknown as TurnCompleteInput)
  await clock.advance(10_000)
  expect(most).toBe(1)
  // At start and after the command; no tick piles on.
  expect(calls).toBe(2)
})

test('git shows once a tool makes the folder a repo', async ($, on) => {
  const { repo } = world(on, '/r3')
  on('session.usage', () => ({ value: USAGE as unknown as SessionUsage }))
  on('tool.call', () => ({ result: '' }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r3', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  const ui = await mountLine($)
  expect(await line(ui, /^\/r3/)).toBe('/r3')
  repo.dirs = '/r3/.git\n/r3/.git'
  await $.tool.call({ tool: 'Bash', command: 'git init' })
  await clock.advance(1000)
  expect(await line(ui, /^\/r3/)).toBe('/r3 [master]')
  await ui.unmount()
})

test('reads leave git alone; an interrupted tool does not', async ($, on) => {
  const { repo } = world(on, '/r7')
  repo.dirs = '/r7/.git\n/r7/.git'
  on('session.usage', () => ({ value: USAGE as unknown as SessionUsage }))
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') throw new Error('interrupted')
    return { result: '' }
  })
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r7', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  const runs = repo.runs
  await $.tool.call({ tool: 'Read', file_path: '/r7/a' })
  await clock.advance(1000)
  expect(repo.runs).toBe(runs)
  await $.tool.call({ tool: 'Bash', command: 'git checkout -b x' }).catch(() => {})
  await clock.advance(1000)
  expect(repo.runs).toBe(runs + 1)
})

test('a failed git status is retried with a backoff', async ($, on) => {
  const { repo } = world(on, '/r8')
  repo.dirs = '/r8/.git\n/r8/.git'
  repo.fails = 1
  on('session.usage', () => ({ value: USAGE as unknown as SessionUsage }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r8', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  repo.status = repo.status.replace('master', 'feature')
  const ui = await mountLine($)
  await clock.advance(3000)
  expect(repo.runs).toBe(1)
  await clock.advance(3000)
  expect(await line(ui, /^\/r8/)).toBe('/r8 [feature]')
  await ui.unmount()
})

test('a failed repo lookup is retried after a delay, not taken for no repo', async ($, on) => {
  const { repo } = world(on, '/r12')
  repo.dirs = '/r12/.git\n/r12/.git'
  repo.revFails = 1
  on('session.usage', () => ({ value: USAGE as unknown as SessionUsage }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r12', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  const ui = await mountLine($)
  expect(await line(ui, /^\/r12/)).toBe('/r12')
  await clock.advance(3000)
  expect(repo.runs).toBe(0)
  await clock.advance(2000)
  expect(await line(ui, /^\/r12/)).toBe('/r12 [master]')
  await ui.unmount()
})

test('a push from outside refreshes git', async ($, on) => {
  const { repo, mtimes } = world(on, '/r4/wt')
  repo.dirs = '/r4/.git/worktrees/wt\n/r4/.git'
  repo.status += '# branch.upstream origin/master\n# branch.ab +1 -0\n'
  on('session.usage', () => ({ value: USAGE as unknown as SessionUsage }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r4/wt', surface: 'terminal', isInteractive: true })
  await clock.advance(3000)
  const runs = repo.runs
  expect(runs).toBeGreaterThan(0)
  mtimes['/r4/.git/logs/refs/remotes/origin/master'] = 2
  await clock.advance(1000)
  expect(repo.runs).toBe(runs + 1)
})

test('the last minute of the 5-hour window counts seconds', () => {
  const usage = { ...USAGE, rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: new Date(NOW + 45_000).toISOString() }] }
  const rows = layout({ now: NOW, home: '', cwd: '/', git: '', model: 'M', usage: usage as unknown as SessionUsage })
  expect(rows[1]?.map(s => s.text).join('')).toMatch(/ 45s /)
})

test('an agent\'s cache counts from its last request', () => {
  expect(cacheOf(undefined, NOW)).toEqual({ isWarm: false, ttl: '5m' })
  expect(cacheOf({ at: NOW, model: 'm' }, NOW)).toEqual({ isWarm: false, ttl: '5m' })
  expect(cacheOf({ at: NOW - 1000, model: 'm', cacheTtl: '1h' }, NOW)).toEqual({
    isWarm: true,
    expiresAt: NOW + 3_599_000,
    ttl: '1h',
  })
})

const band = (agentId?: string) => ({
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns: 100,
  scroll: { offset: 0, bodyRows: 10 },
  view: agentId === undefined ? {} : { agentId },
})

// a1 last sent at NOW for an hour; a2 sent nothing cached. `w.usage` is the main conversation's.
async function agents($: Engine, on: On) {
  world(on, '/r9')
  const w = { usage: USAGE as unknown as SessionUsage, isListFailing: false }
  const list = [
    { id: 'a1', lastRequest: { at: NOW, model: 'm', cacheTtl: '1h' } },
    { id: 'a2', lastRequest: { at: NOW, model: 'm' } },
  ] as unknown as AgentInfo[]
  on('session.usage', (_, e) => ({ value: e.breakdown ? labeled() : w.usage }))
  on('agent.list', () => {
    if (w.isListFailing) throw new Error('list')
    return { value: list }
  })
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r9', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await mountLine($)
  const above = await $.ui.mount({ plugin: 'statusline', component: 'AbovePrompt', surface: 'terminal', props: band('a1') })
  const cache = async () => (await line(ui, /^Opus/))?.match(new RegExp(`${CACHE_ICON} (\\S+)`))?.[1]
  return { w, clock, ui, above, cache }
}

test('the cache shown is the viewed agent\'s', async ($, on) => {
  const { clock, ui, above, cache } = await agents($, on)
  await clock.advance(1000)
  expect(await cache()).toBe('59:59')

  // A switch redraws at once.
  await above.redraw(band())
  expect(await cache()).toBe('1:34')
  await above.redraw(band('a2'))
  expect(await cache()).toBe('cold')
  await above.redraw(band('gone'))
  expect(await cache()).toBeUndefined()
  await above.unmount()
  await ui.unmount()
})

test('another surface\'s view leaves the terminal\'s', async ($, on) => {
  const { clock, cache } = await agents($, on)
  const desk = await $.ui.mount({ plugin: 'statusline', component: 'AbovePrompt', surface: 'desktop', props: band() })
  await clock.advance(1000)
  expect(await cache()).toBe('59:59')
  await desk.unmount()
})

test('a failed agent list still draws the line', async ($, on) => {
  const { w, clock, cache } = await agents($, on)
  w.isListFailing = true
  await clock.advance(1000)
  expect(await cache()).toBeUndefined()
})

test('no cache item for an agent where main has none', async ($, on) => {
  const { w, clock, cache } = await agents($, on)
  w.usage = { ...w.usage, promptCache: undefined }
  await clock.advance(1000)
  expect(await cache()).toBeUndefined()
})

test('a failed forced breakdown is retried', async ($, on) => {
  world(on, '/r10')
  let window = 200_000
  let fails = 0
  on('session.usage', (_, e) => {
    if (e.breakdown && fails-- > 0) throw new Error('breakdown')
    return { value: e.breakdown ? labeled(window) : (USAGE as unknown as SessionUsage) }
  })
  on('command.run', () => ({ text: '' }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r10', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await mountLine($)
  expect(await line(ui, /^Opus/)).toMatch(/123k\/200k$/)
  window = 400_000
  fails = 1
  await $.command.run({ command: 'autocompact', args: '400k' } as unknown as CommandRunInput)
  await clock.settle()
  expect(await line(ui, /^Opus/)).toMatch(/123k\/200k$/)
  await clock.advance(1000)
  expect(await line(ui, /^Opus/)).toMatch(/123k\/400k$/)
  await ui.unmount()
})

test('a breakdown that recovers retries soon again', async ($, on) => {
  world(on, '/r11')
  let calls = 0
  let fails = 2
  on('session.usage', (_, e) => {
    if (!e.breakdown) return { value: USAGE as unknown as SessionUsage }
    calls++
    if (fails-- > 0) throw new Error('breakdown')
    return { value: labeled() }
  })
  on('command.run', () => ({ text: '' }))
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/r11', surface: 'terminal', isInteractive: true })
  // Fails at start and 1 s; holds at 6 s.
  await clock.advance(7000)
  expect(calls).toBe(3)
  fails = 2
  await $.command.run({ command: 'autocompact', args: '400k' } as unknown as CommandRunInput)
  // Fails at 7 s and 8 s, as no deadline is left from before; holds at 13 s.
  await clock.advance(7000)
  expect(calls).toBe(6)
})
