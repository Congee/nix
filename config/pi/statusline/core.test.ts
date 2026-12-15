import { expect, test } from 'bun:test'

import { CACHE_ICON, CONTEXT_ICON, cacheRate, credits, fmt, layout, paint, parseGit, shortPath, status, thinkingLabel, threshold } from './core.ts'

test('formats tokens as the Claude statusline does', () => {
  expect([999, 1234, 12_000, 99_960, 123_456, 999_499, 999_600, 1_250_000].map(fmt)).toEqual([
    '999', '1.2k', '12k', '100k', '123k', '999k', '1M', '1.3M',
  ])
})

test('shortens paths past three components', () => {
  expect(shortPath('/Users/me', '/Users/me')).toBe('~')
  expect(shortPath('/Users/me/a/b/c', '/Users/me')).toBe('~/a/.../c')
  expect(shortPath('/nix/store/x/y', '/Users/me')).toBe('/nix/.../y')
  expect(shortPath('/Users/meow', '/Users/me')).toBe('/Users/meow')
})

test('reads git status porcelain v2', () => {
  const clean = '# branch.oid abc1234def\n# branch.head master\n# branch.upstream origin/master\n# branch.ab +0 -0\n'
  expect(parseGit(clean)).toBe(' [master]')
  expect(parseGit(`${clean}1 .M N... 100644 100644 100644 a b f\n`)).toBe(' [master*]')
  expect(parseGit(clean.replace('+0 -0', '+3 -1'))).toBe(' [master+3-1]')
  expect(parseGit('# branch.oid abc1234def\n# branch.head (detached)\n')).toBe(' [abc1234]')
})

test('names thinking levels, and none when off', () => {
  expect(['off', 'minimal', 'high', 'max', undefined].map(thinkingLabel)).toEqual([undefined, 'Min', 'High', 'Max', undefined])
})

test('the threshold resolves the reserve as pi does', () => {
  const key = 'deepseek/deepseek-flash'
  expect(threshold(undefined, key, 1_000_000)).toBe(1_000_000 - 16_384)
  expect(threshold({ reserveTokens: 100_000 }, key, 1_000_000)).toBe(900_000)
  expect(threshold({ reserveTokens: 100_000, modelOverrides: { [key]: { reserveTokens: 600_000 } } }, key, 1_000_000)).toBe(400_000)
  expect(threshold({ modelOverrides: { 'other/model': { reserveTokens: 600_000 } } }, key, 1_000_000)).toBe(983_616)
  // Off, or a reserve past the window: the window itself.
  expect(threshold({ enabled: false, reserveTokens: 100_000 }, key, 1_000_000)).toBe(1_000_000)
  expect(threshold({ reserveTokens: 2_000_000 }, key, 1_000_000)).toBe(1_000_000)
})

test('the hit rate is of the whole prompt, and none without one', () => {
  expect(cacheRate({ input: 100, cacheRead: 900, cacheWrite: 0 })).toBe(0.9)
  expect(cacheRate({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBeUndefined()
})

test('a DeepSeek balance reads as what is left; other text as is', () => {
  expect(credits('deepseek USD 5.47')).toBe('$5.47 left')
  expect(credits('deepseek CNY 110.00 · USD 20.00')).toBe('¥110.00 · $20.00 left')
  expect(credits('deepseek API unavailable')).toBe('deepseek API unavailable')
  expect(credits('codex 5h:80% · weekly:60%')).toBe('codex 5h:80% · weekly:60%')
})

const VIEW = {
  home: '/Users/me',
  cwd: '/Users/me/.nix',
  git: ' [master*]',
  model: 'DeepSeek V4 Flash',
  thinking: 'High',
  balance: 'deepseek USD 4.20',
  cacheRate: 0.973,
  context: { tokens: 250_000, window: 400_000 },
  statuses: [{ text: 'auto mode' }, { text: 'rc', color: 'green' }],
}

test('lays out three lines', () => {
  const rows = layout(VIEW)
  expect(rows.map(r => r.map(s => s.text).join(''))).toEqual([
    '~/.nix [master*]',
    `DeepSeek V4 Flash · High $4.20 left ${CACHE_ICON} 97% ${CONTEXT_ICON} 250k/400k`,
    'auto mode rc',
  ])
  expect(rows[1]?.map(s => s.color)).toEqual([
    'gray', undefined, undefined, undefined, 'green', undefined, 'yellow', 'white', 'gray',
  ])
})

test('auto mode drops its counters; rc is green', () => {
  expect(status('pi-automode', '\x1b[36mAM ● a:859 d:2 ca:810 cd:2\x1b[39m')).toEqual({ text: 'auto mode' })
  expect(status('pi-automode', 'AM ○ a:0 d:0')).toEqual({ text: 'auto mode off', color: 'gray' })
  expect(status('rc', 'rc')).toEqual({ text: 'rc', color: 'green' })
  expect(status('todo', '2/5')).toEqual({ text: '2/5' })
})

test('context colors by the threshold, and shows ? after a compaction', () => {
  const ctx = (tokens: number | null) => layout({ ...VIEW, context: { tokens, window: 400_000 } })[1]?.at(-3)
  expect(ctx(320_000)).toEqual({ text: `${CONTEXT_ICON} 320k`, color: 'red' })
  expect(ctx(100_000)?.color).toBe('gray')
  expect(ctx(null)).toEqual({ text: `${CONTEXT_ICON} ?`, color: 'gray' })
})

test('a fresh session draws only what it knows', () => {
  const rows = layout({ home: '/Users/me', cwd: '/tmp', git: '', model: 'm', statuses: [] })
  expect(rows.map(r => r.map(s => s.text).join(''))).toEqual(['/tmp', 'm'])
})

test('the hit rate shows 100% only when nothing missed', () => {
  const hit = (cacheRate: number) => layout({ ...VIEW, cacheRate })[1]?.find(s => s.text.startsWith(CACHE_ICON))?.text
  expect(hit(0.998)).toBe(`${CACHE_ICON} 99%`)
  expect([29 / 100, 57 / 100, 29 / 50].map(hit)).toEqual([`${CACHE_ICON} 29%`, `${CACHE_ICON} 57%`, `${CACHE_ICON} 58%`])
  expect(hit(1)).toBe(`${CACHE_ICON} 100%`)
})

test('paints with terminal colors', () => {
  expect(paint([{ text: 'a', color: 'cyan' }, { text: 'b' }])).toBe('\x1b[36ma\x1b[39mb')
})
