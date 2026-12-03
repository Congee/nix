import type { CommandRunInput, On } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

import { PANES, clean, fit, lastPlan, resolvePath, splitFrontMatter } from '../hooks/register'

test('only tab and newline of the control characters pass', () => {
  expect(clean('a\tb\r\nc\x1b[31md\x07\x9b')).toBe('a\tb\nc[31md')
})

test('a file is cut at a line to fit one drawing', () => {
  expect(fit('a\nb', 3)).toEqual({ text: 'a\nb' })
  expect(fit('', 0)).toEqual({ text: '', note: 'Empty file.' })
  expect(fit('a\0b', 3)).toEqual({ text: '', note: 'Binary file.' })
  const line = `${'x'.repeat(99)}\n`
  const big = fit(line.repeat(1000), 100_000)
  expect(big.text).toBe(line.repeat(900).slice(0, -1))
  expect(big.note).toBe('First 900 lines of 98 KiB.')
  // A newline just past the cut still ends a line.
  const edge = `a\n${'b'.repeat(89_998)}\n${'c'.repeat(100)}`
  expect(fit(edge, edge.length)).toEqual({ text: edge.slice(0, 90_000), note: 'First 2 lines of 88 KiB.' })
  // An emoji across the cut goes whole, not in half.
  const pair = `${'a'.repeat(89_999)}\u{1F600}${'b'.repeat(10)}`
  expect(fit(pair, pair.length).text).toBe('a'.repeat(89_999))
  // A read stops at 512 KiB: the rest of the file is counted, not drawn.
  expect(fit('a\nb', 600 * 1024).note).toBe('First 1 lines of 600 KiB.')
})

test('front matter is the block opened on the first line', () => {
  expect(splitFrontMatter('---\na: 1\n---\n# H\n')).toEqual({ fm: '---\na: 1\n---', body: '# H\n' })
  expect(splitFrontMatter('---\n---')).toEqual({ fm: '---\n---', body: '' })
  expect(splitFrontMatter('\n---\na: 1\n---\n')).toEqual({ body: '\n---\na: 1\n---\n' })
  expect(splitFrontMatter('---\na: 1\n')).toEqual({ body: '---\na: 1\n' })
  expect(splitFrontMatter('----\na\n---\n').fm).toBeUndefined()
  expect(splitFrontMatter('---  \na: 1\n---\n# H')).toEqual({ fm: '---  \na: 1\n---', body: '# H' })
  expect(splitFrontMatter('\uFEFF---\na: 1\n---\n# H')).toEqual({ fm: '---\na: 1\n---', body: '# H' })
})

test('a path is read as typed', () => {
  expect(resolvePath('~/a.md', '/w', '/h')).toBe('/h/a.md')
  expect(resolvePath('"b c.ts"', '/w/', '/h')).toBe('/w/b c.ts')
  expect(resolvePath('/etc/hosts', '/w', '/h')).toBe('/etc/hosts')
  expect(resolvePath('~/a.md', '/w', undefined)).toBe('/w/~/a.md')
  expect(resolvePath('@src/a.ts', '/w', '/h')).toBe('/w/src/a.ts')
  expect(resolvePath('@"b c.ts"', '/w', '/h')).toBe('/w/b c.ts')
  expect(resolvePath('/x/My\\ File.md', '/w', '/h')).toBe('/x/My File.md')
  expect(resolvePath('./a.ts', '/w', '/h')).toBe('/w/a.ts')
  // `..` is the OS's to read, after a link; a trailing `/` stays.
  expect(resolvePath('src/../a.ts', '/w/', '/h')).toBe('/w/src/../a.ts')
  expect(resolvePath('/x//y/./z/', '/w', '/h')).toBe('/x/y/z/')
  expect(resolvePath('~/../a', '/w', '/h/me')).toBe('/h/me/../a')
  expect(resolvePath('a.ts/', '/w', '/h')).toBe('/w/a.ts/')
  expect(resolvePath('.', '/w', '/h')).toBe('/w')
})

// A transcript row as the engine writes it.
const row = (path: string, type = 'plan_mode', isSubAgent = false) =>
  `${JSON.stringify({
    type: 'attachment',
    attachment: { type, reminderType: 'full', isSubAgent, planFilePath: path, planExists: false },
  })}\n`

test('the plan is the last main-loop plan-mode row of the transcript', () => {
  expect(lastPlan('')).toBeUndefined()
  expect(lastPlan(row('/p/a.md') + row('/p/b.md', 'plan_mode_exit'))).toBe('/p/b.md')
  expect(lastPlan(row('/p/a.md') + row('/p/sub.md', 'plan_mode', true))).toBe('/p/a.md')
  // A row quoted in a tool's output is escaped inside it.
  const quoted = `${JSON.stringify({ type: 'user', content: row('/p/other.md') })}\n`
  expect(lastPlan(row('/p/a.md') + quoted)).toBe('/p/a.md')
  const nested = JSON.stringify({ attachment: { isSubAgent: false, x: {}, type: 'plan_mode', planFilePath: '/p/{c}.md' }, type: 'attachment' })
  expect(lastPlan(row('/p/a.md') + nested)).toBe('/p/{c}.md')
})

function world(on: On) {
  const files: Record<string, { text: string; mtimeMs: number }> = {}
  const open = new Set<string>()
  const w = { files, open, transcript: '/t.jsonl', reason: undefined as string | undefined, stamps: 0,
    fail: undefined as ((path: string, offset: number) => boolean) | undefined, reads: [] as string[], panes: 0,
    hold: undefined as Promise<void> | undefined, holdOpen: undefined as Promise<void> | undefined,
    links: {} as Record<string, string> }
  on('state.set', (_, e, next) => {
    if (e.key === 'stamp') w.stamps++
    return next(e)
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.info', () => ({ value: { transcriptPath: w.transcript } }))
  on('env.get', () => ({ value: '/h' }))
  on('command.register', () => ({ value: { command: 'view' } }))
  on('ui.open', async (_, e) => {
    await w.holdOpen
    open.add(e.id)
    return { value: w.reason ? { isPlaced: false, reason: w.reason } : { isPlaced: true } }
  })
  on('ui.close', (_, e) => (open.delete(e.id), { value: undefined }))
  on('ui.panes', async () => {
    w.panes++
    const value = [...open].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true }))
    // One call waits, answering what was open when it began.
    const hold = w.hold
    w.hold = undefined
    await hold
    return { value }
  })
  on('fs.stat', (_, e) => {
    const real = w.links[e.path] ?? e.path
    const f = files[real]
    if (!f) throw new Error('ENOENT')
    return { value: { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false, ...(e.resolve ? { realPath: real } : {}) } }
  })
  on('fs.read', (_, e) => {
    const f = files[e.path]
    if (!f) throw new Error('ENOENT')
    const offset = e.offset ?? 0
    w.reads.push(`${e.path}@${offset}`)
    if (w.fail?.(e.path, offset)) throw new Error('EIO')
    return { value: f.text.slice(offset, offset + (e.length ?? f.text.length)) }
  })
  return w
}

const view = ($: Engine, args: string) =>
  $.command.run({ command: 'view', args } as unknown as CommandRunInput)

const mountPane = ($: Engine, requestId: string) =>
  $.ui.mount({
    plugin: 'view',
    component: 'Pane',
    requestId,
    surface: 'terminal',
    props: {
      title: requestId,
      isFocused: false,
      bodyColumns: 80,
      placement: 'inline',
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  })

const START = { cwd: '/w', surface: 'terminal', isInteractive: true } as const

test('/view opens a file and follows its edits', async ($, on) => {
  const w = world(on)
  const { files, open } = w
  files['/w/a.ts'] = { text: 'const a = 1\r\n', mtimeMs: 1 }
  const clock = mock.clock(on, { now: 0 })
  // The first pane starts the follower, whatever the session draws on.
  await $.session.start({ ...START, isInteractive: false })

  expect((await view($, 'a.ts')).text).toBe('Viewing a.ts.')
  expect(open.has(PANES.file)).toBe(true)
  const ui = await mountPane($, PANES.file)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('/w/a.ts')
  const code = await ui.find({ type: 'Code' })
  expect(code?.props).toMatchObject({ source: 'const a = 1\n', path: '/w/a.ts', startLine: 1 })

  files['/w/a.ts'] = { text: 'const a = 2\n', mtimeMs: 2 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Code' }))?.props.source).toBe('const a = 2\n')

  // A failed read is tried again, though the file's stamp holds.
  w.fail = path => path === '/w/a.ts'
  files['/w/a.ts'] = { text: 'const a = 3\n', mtimeMs: 3 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Text', text: /^Could not/ }))?.text).toBe('Could not read /w/a.ts')
  // A file that goes after a failed read is missing, not unreadable.
  delete files['/w/a.ts']
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Text', text: /^No file/ }))?.text).toBe('No file at /w/a.ts')
  files['/w/a.ts'] = { text: 'const a = 3\n', mtimeMs: 3 }
  w.fail = undefined
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Code' }))?.props.source).toBe('const a = 3\n')

  delete files['/w/a.ts']
  await clock.advance(1000)
  await clock.settle()
  expect(await ui.find({ type: 'Code' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^No file/ }))?.text).toBe('No file at /w/a.ts')
  await ui.unmount()

  // An open pane left undrawn is asked once per change.
  const before = w.stamps
  files['/w/a.ts'] = { text: 'const a = 4\n', mtimeMs: 4 }
  for (let i = 0; i < 5; i++) {
    await clock.advance(1000)
    await clock.settle()
  }
  expect(w.stamps).toBe(before + 1)

  // With its panes closed the follower stops.
  open.clear()
  await clock.advance(1000)
  await clock.settle()
  const asked = w.panes
  await clock.advance(5000)
  await clock.settle()
  expect(w.panes).toBe(asked)
})

test('a Markdown file is drawn rendered, any other as code', async ($, on) => {
  const { files } = world(on)
  files['/w/A.MD'] = { text: '# Title\n', mtimeMs: 1 }
  files['/w/b.markdown'] = { text: '- item\n', mtimeMs: 1 }
  files['/w/c.mdx'] = { text: '# Not\n', mtimeMs: 1 }
  const draw = async (name: string) => {
    await view($, name)
    const ui = await mountPane($, PANES.file)
    const out = { md: (await ui.find({ type: 'Markdown' }))?.props.text, code: await ui.find({ type: 'Code' }) }
    await ui.unmount()
    return out
  }
  expect(await draw('A.MD')).toEqual({ md: '# Title\n', code: undefined })
  await view($, 'off')
  expect(await draw('b.markdown')).toEqual({ md: '- item\n', code: undefined })
  await view($, 'off')
  const c = await draw('c.mdx')
  expect(c.md).toBeUndefined()
  expect(c.code?.props.source).toBe('# Not\n')
})

test('a followed file is drawn again after a stale tick found no pane', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'const a = 1\n', mtimeMs: 1 }
  const clock = mock.clock(on, { now: 0 })
  await $.session.start({ ...START, isInteractive: false })
  await view($, 'a.ts')
  await view($, 'off')
  let release!: () => void
  w.hold = new Promise<void>(r => (release = r))
  await clock.advance(1000)
  await view($, 'a.ts')
  const ui = await mountPane($, PANES.file)
  release()
  await clock.settle()
  w.files['/w/a.ts'] = { text: 'const a = 2\n', mtimeMs: 2 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Code' }))?.props.source).toBe('const a = 2\n')
  await ui.unmount()
})

test('a followed file is drawn again after a tick that ran before the open landed', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'const a = 1\n', mtimeMs: 1 }
  const clock = mock.clock(on, { now: 0 })
  await $.session.start({ ...START, isInteractive: false })
  await view($, 'a.ts')
  await view($, 'off')
  let release!: () => void
  w.holdOpen = new Promise<void>(r => (release = r))
  const opening = view($, 'a.ts')
  await clock.advance(1000)
  await clock.settle()
  w.holdOpen = undefined
  release()
  await opening
  const ui = await mountPane($, PANES.file)
  w.files['/w/a.ts'] = { text: 'const a = 2\n', mtimeMs: 2 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Code' }))?.props.source).toBe('const a = 2\n')
  await ui.unmount()
})

test('/view toggles a file typed another way', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'x\n', mtimeMs: 1 }
  w.links['/w/x/../a.ts'] = '/w/a.ts'
  await view($, 'a.ts')
  expect((await view($, './a.ts')).text).toBe('View closed.')
  await view($, 'a.ts')
  expect((await view($, 'x/../a.ts')).text).toBe('View closed.')
  // The pane keeps the path as typed.
  await view($, 'x/../a.ts')
  const ui = await mountPane($, PANES.file)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('/w/x/../a.ts')
  await ui.unmount()
})

test('/view reopened tells why each pane waits', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'x\n', mtimeMs: 1 }
  await view($, 'plan')
  await view($, 'a.ts')
  await view($, 'off')
  w.reason = 'no room'
  expect((await view($, '')).text).toBe('View reopened. Waiting: no room')
  await view($, 'off')
  w.reason = undefined
  expect((await view($, '')).text).toBe('View reopened.')
})

test('front matter is drawn as YAML above the rendered rest', async ($, on) => {
  const { files } = world(on)
  files['/w/n.md'] = { text: '---\nname: x\n---\n# Body\n', mtimeMs: 1 }
  files['/w/r.md'] = { text: '\n---\nname: x\n---\n# Body\n', mtimeMs: 1 }
  await view($, 'n.md')
  let ui = await mountPane($, PANES.file)
  expect((await ui.find({ type: 'Code' }))?.props).toMatchObject({ source: '---\nname: x\n---', language: 'yaml' })
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# Body\n')
  await ui.unmount()
  await view($, 'off')
  await view($, 'r.md')
  ui = await mountPane($, PANES.file)
  expect(await ui.find({ type: 'Code' })).toBeUndefined()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('\n---\nname: x\n---\n# Body\n')
  await ui.unmount()
})

test('/view answers what it cannot open', async ($, on) => {
  const w = world(on)
  w.files['/w/a\x1bb.ts'] = { text: 'a', mtimeMs: 1 }
  await $.session.start(START)
  expect(await view($, 'gone.md')).toEqual({ text: 'Not a file: gone.md', isTextDisplayOnly: true })
  expect((await view($, 'a\x1bb.ts')).text).toBe('Not a file: ab.ts')
  expect(w.open.size).toBe(0)
  w.reason = 'no-surface'
  expect((await view($, 'plan')).text).toBe('Viewing the plan. The pane waits: no-surface')
})

test('the plan pane follows the plan file the transcript names', async ($, on) => {
  const w = world(on)
  const { files } = w
  files['/t.jsonl'] = { text: '{"type":"user"}\n', mtimeMs: 1 }
  const clock = mock.clock(on, { now: 0 })
  await $.session.start(START)
  await view($, 'plan')
  await clock.settle()
  const ui = await mountPane($, PANES.plan)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No plan in this session yet.')

  files['/t.jsonl'].text += row('/p/one.md')
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No plan written yet.')

  files['/p/one.md'] = { text: '# One\n', mtimeMs: 1 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# One\n')

  files['/p/one.md'] = { text: '# One, edited\n', mtimeMs: 2 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# One, edited\n')

  // `/clear` names a transcript written from its first prompt.
  w.transcript = '/t2.jsonl'
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No plan in this session yet.')

  files['/t2.jsonl'] = { text: row('/p/two.md'), mtimeMs: 1 }
  files['/p/two.md'] = { text: '# Two\n', mtimeMs: 1 }
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# Two\n')
  await ui.unmount()
})

test('a plan row cut between two reads is still found', async ($, on) => {
  const { files } = world(on)
  // The first 4 MiB read ends inside the row's attachment.
  files['/t.jsonl'] = { text: `${'x'.repeat(4 * 1024 * 1024 - 31)}\n${row('/p/cut.md')}`, mtimeMs: 1 }
  files['/p/cut.md'] = { text: '# Cut\n', mtimeMs: 1 }
  const clock = mock.clock(on, { now: 0 })
  await $.session.start(START)
  await view($, 'plan')
  await clock.settle()
  const ui = await mountPane($, PANES.plan)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# Cut\n')
  await ui.unmount()
})

test('a scan that fails is read again', async ($, on) => {
  const w = world(on)
  // The row is in the first read; the second fails once, and the retry starts there.
  w.files['/t.jsonl'] = { text: `${row('/p/a.md')}${'x'.repeat(5 * 1024 * 1024)}\n`, mtimeMs: 1 }
  w.files['/p/a.md'] = { text: '# A\n', mtimeMs: 1 }
  let failures = 1
  w.fail = (path, offset) => path === '/t.jsonl' && offset > 0 && failures-- > 0
  const clock = mock.clock(on, { now: 0 })
  await $.session.start(START)
  await view($, 'plan')
  await clock.settle()
  const ui = await mountPane($, PANES.plan)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No plan in this session yet.')
  await clock.advance(1000)
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('# A\n')
  expect(w.reads.filter(r => r === '/t.jsonl@0')).toHaveLength(1)
  await ui.unmount()
})

test('/view off closes both panes', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'a', mtimeMs: 1 }
  await $.session.start(START)
  await view($, 'plan')
  await view($, 'a.ts')
  expect(w.open.size).toBe(2)
  expect(await view($, 'off')).toEqual({ text: 'View closed.', isTextDisplayOnly: true })
  expect(w.open.size).toBe(0)
})

test('/view toggles', async ($, on) => {
  const w = world(on)
  w.files['/w/a.ts'] = { text: 'a', mtimeMs: 1 }
  await $.session.start(START)
  // Bare, at first: the plan.
  expect((await view($, '')).text).toBe('Viewing the plan.')
  expect([...w.open]).toEqual([PANES.plan])
  expect((await view($, 'plan')).text).toBe('View closed.')
  expect(w.open.size).toBe(0)

  await view($, 'a.ts')
  await view($, 'plan')
  expect((await view($, '')).text).toBe('View closed.')
  expect(w.open.size).toBe(0)
  expect((await view($, '')).text).toBe('View reopened.')
  expect([...w.open].sort()).toEqual([PANES.file, PANES.plan])

  expect((await view($, 'a.ts')).text).toBe('View closed.')
  expect([...w.open]).toEqual([PANES.plan])
  expect((await view($, '')).text).toBe('View closed.')
  expect((await view($, '')).text).toBe('View reopened.')
  expect([...w.open]).toEqual([PANES.plan])
})
