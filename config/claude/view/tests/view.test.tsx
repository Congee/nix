import type { CommandRunInput, On } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

import { PANES, blame, clean, fit, lastPlan, resolvePath, splitFrontMatter } from '../hooks/register'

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

const ANSWER = {
  isAnswered: true,
  text: '1. One\n2. Two',
  usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 51_200, cache_creation_input_tokens: 0 },
}

function world(on: On) {
  const files: Record<string, { text: string; mtimeMs: number }> = {}
  const open = new Set<string>()
  const w = { files, open, transcript: '/t.jsonl', reason: undefined as string | undefined, stamps: 0,
    fail: undefined as ((path: string, offset: number) => boolean) | undefined, reads: [] as string[], panes: 0,
    hold: undefined as Promise<void> | undefined, holdOpen: undefined as Promise<void> | undefined,
    links: {} as Record<string, string>, calls: [] as { prompt: string; keys: string[] }[], gates: [] as Promise<void>[], titles: [] as string[], lasts: [] as string[],
    result: (_prompt: string): unknown => ANSWER }
  on('state.set', (_, e, next) => {
    if (e.key === 'stamp') w.stamps++
    if (e.key === 'ask') w.lasts.push(String((e as { lasts?: string }).lasts))
    return next(e)
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('model.fork', async (_, e) => {
    w.calls.push({ prompt: e.prompt, keys: Object.keys(e) })
    // Each call takes the next gate, if a test set one.
    await w.gates.shift()
    return { value: w.result(e.prompt) as never }
  })
  on('session.cwd', () => ({ value: '/w' }))
  on('session.info', () => ({ value: { transcriptPath: w.transcript } }))
  on('env.get', () => ({ value: '/h' }))
  on('command.register', () => ({ value: { command: 'view' } }))
  on('ui.open', async (_, e) => {
    await w.holdOpen
    w.titles.push(e.title ?? '')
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

// A world with a clock; a test starts the session when it needs the follower.
function asked(on: On) {
  const w = world(on)
  const clock = mock.clock(on, { now: 0 })
  return { w, clock }
}
const note = (ui: Awaited<ReturnType<typeof mountPane>>, re: RegExp) => ui.find({ type: 'Text', text: re })
const gate = () => {
  let open!: () => void
  const held = new Promise<void>(r => (open = r))
  return { held, open }
}

test('a quoted argument is a prompt, an unquoted one still a path', async ($, on) => {
  const { w, clock } = asked(on)
  w.files['/w/a.ts'] = { text: 'a', mtimeMs: 1 }
  w.files['/w/two words.md'] = { text: '# T', mtimeMs: 1 }
  await $.session.start({ ...START, isInteractive: false })
  expect((await view($, '"show me updated steps"')).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls.map(c => c.prompt.split('\n')[0])).toEqual(['show me updated steps'])
  expect((await view($, "'  other  '")).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls[1]?.prompt.split('\n')[0]).toBe('other')
  expect((await view($, 'a.ts')).text).toBe('Viewing a.ts.')
  expect([...w.open].sort()).toEqual([PANES.ask, PANES.file])
  // Escaped spaces, not quotes, name a file with them.
  expect((await view($, 'two\\ words.md')).text).toBe('Viewing two\\ words.md.')
  expect(w.calls).toHaveLength(2)
})

test('empty or unbalanced quotes answer the usage', async ($, on) => {
  const { w, clock } = asked(on)
  await $.session.start({ ...START, isInteractive: false })
  const usage = 'Usage: /view [plan | "<prompt>" | off | <file>]'
  for (const a of ['""', "''", '"  "', '"abc', "'abc", '"a\'', '"']) {
    expect((await view($, a)).text).toBe(usage)
  }
  await clock.settle()
  expect(w.calls).toHaveLength(0)
  expect(w.open.size).toBe(0)
})

test('the call starts from a timer, takes no effort, and the prompt ends with a line on tools', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"what now?"')
  expect(w.calls).toHaveLength(0)
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /^Asking/))?.text).toBe('Asking…')
  await clock.settle()
  expect(w.calls).toHaveLength(1)
  expect(w.calls[0]?.keys).toEqual(['prompt'])
  expect(w.calls[0]?.prompt).toBe('what now?\n(Answer from the conversation so far; no tools are available.)')
  await ui.unmount()
})

test('the answer is drawn under its prompt, with what it cost', async ($, on) => {
  const { w, clock } = asked(on)
  w.result = () => ({ ...ANSWER, usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 51_200, cache_creation_input_tokens: 4_000 } })
  await view($, '"what now?"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('"what now?"')
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('1. One\n2. Two')
  expect((await note(ui, /cached/))?.text).toMatch(/^51\.2k cached · 4\.0k written · 12 in · 34 out · \d\d:\d\d$/)
  expect(await note(ui, /^Asking/)).toBeUndefined()
  await ui.unmount()
  // The pane is titled by the prompt, cut short.
  await view($, '"' + 'x'.repeat(50) + '"')
  expect(w.titles.at(-1)).toBe(`${'x'.repeat(29)}…`)
  expect(w.titles[0]).toBe('what now?')
})

test('the latest ask wins over an older reply that lands late', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  w.result = prompt => ({ ...ANSWER, text: prompt.startsWith('old') ? 'OLD' : 'NEW' })
  await view($, '"old"')
  await clock.settle()
  await view($, '"new"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('NEW')
  slow.open()
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('NEW')
  expect((await ui.find({ type: 'Text' }))?.text).toBe('"new"')
  await ui.unmount()
})

test('an older failure that lands late is not drawn', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  w.result = prompt => (prompt.startsWith('old') ? { isAnswered: false, reason: 'api-error', status: 500 } : ANSWER)
  await view($, '"old"')
  await clock.settle()
  await view($, '"new"')
  await clock.settle()
  slow.open()
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect(await note(ui, /^Could not/)).toBeUndefined()
  await ui.unmount()
})

test('the same prompt is not asked twice within 120 s, but is after', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  expect((await view($, '"q"')).text).toBe('Asking.')
  await clock.settle()
  expect((await view($, '"q"')).text).toBe('Still asking.')
  await clock.advance(119_000)
  expect((await view($, '"q"')).text).toBe('Still asking.')
  expect(w.calls).toHaveLength(1)
  await clock.advance(2_000)
  expect((await view($, '"q"')).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls).toHaveLength(2)
  slow.open()
  await clock.settle()
})

test('a different prompt starts at once', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"q"')
  await clock.settle()
  expect((await view($, '"r"')).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls).toHaveLength(2)
  slow.open()
  await clock.settle()
})

test('a still-running prompt asked past 120 s is asked again', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"q"')
  await clock.settle()
  await clock.advance(121_000)
  expect((await view($, '"q"')).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls).toHaveLength(2)
  slow.open()
  await clock.settle()
})

test('the same prompt with an answer is asked again, and refreshes it', async ($, on) => {
  const { w, clock } = asked(on)
  w.result = () => ({ ...ANSWER, text: 'first' })
  await view($, '"q"')
  await clock.settle()
  w.result = () => ({ ...ANSWER, text: 'second' })
  expect((await view($, '"q"')).text).toBe('Asking again.')
  await clock.settle()
  expect(w.calls).toHaveLength(2)
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('second')
  await ui.unmount()
})

test('a bare /view closes the pane and reopens it with the last answer, no call', async ($, on) => {
  const { w, clock } = asked(on)
  await $.session.start({ ...START, isInteractive: false })
  await view($, '"q"')
  await clock.settle()
  expect((await view($, '')).text).toBe('View closed.')
  expect(w.open.size).toBe(0)
  expect((await view($, '')).text).toBe('View reopened.')
  expect([...w.open]).toEqual([PANES.ask])
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('1. One\n2. Two')
  await ui.unmount()
  expect((await view($, 'off')).text).toBe('View closed.')
  expect(w.open.size).toBe(0)
  expect(w.calls).toHaveLength(1)
})

test('nothing to fork before the first request is said plainly', async ($, on) => {
  const { w, clock } = asked(on)
  w.result = () => ({ isAnswered: false, reason: 'nothing-to-fork' })
  await view($, '"q"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /^Nothing/))?.text).toBe('Nothing to ask yet: no finished turn to fork.')
  await ui.unmount()
})

test('a failure says why and keeps the previous answer drawn', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"q"')
  await clock.settle()
  w.result = () => ({ isAnswered: false, reason: 'api-error', status: 529 })
  await view($, '"q"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /^Could not/))?.text).toBe('Could not ask "q": API error 529')
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('1. One\n2. Two')
  w.result = () => ({ isAnswered: false, reason: 'empty-reply' })
  await view($, '"q"')
  await clock.settle()
  expect((await note(ui, /^Could not/))?.text).toBe('Could not ask "q": empty-reply')
  await ui.unmount()
})

test('a thrown error is drawn cleaned and cut', async ($, on) => {
  expect(blame(new Error(`${'x'.repeat(300)}\x1b[31m`))).toBe('x'.repeat(200))
  expect(blame('a\x07b')).toBe('ab')
  // A pair across the cut goes whole or not at all.
  expect(blame(`${'a'.repeat(199)}\u{1F600}b`)).toBe(`${'a'.repeat(199)}\u{1F600}`)
})

test('a quoted name of a file opens the file, not a prompt', async ($, on) => {
  const { w, clock } = asked(on)
  w.files['/w/notes/My Plan.md'] = { text: '# P', mtimeMs: 1 }
  expect((await view($, '"notes/My Plan.md"')).text).toBe('Viewing "notes/My Plan.md".')
  await clock.settle()
  expect([...w.open]).toEqual([PANES.file])
  expect(w.calls).toHaveLength(0)
})

test('a superseded ask is not sent to the model', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"a"')
  await view($, '"b"')
  await clock.settle()
  expect(w.calls.map(c => c.prompt.split('\n')[0])).toEqual(['b'])
})

test('no call is made until the pane has opened', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.holdOpen = slow.held
  const run = view($, '"q"')
  await clock.settle()
  expect(w.calls).toHaveLength(0)
  slow.open()
  await run
  await clock.settle()
  expect(w.calls).toHaveLength(1)
})

test('Asking stops showing when the window ends, with a way to ask again', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"q"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /^Asking/))?.text).toBe('Asking…')
  const before = w.stamps
  await clock.advance(121_000)
  expect(w.stamps).toBeGreaterThan(before)
  expect((await note(ui, /^No answer yet/))?.text).toBe('No answer yet: /view "q" asks again.')
  expect(await note(ui, /^Asking/)).toBeUndefined()
  await ui.unmount()
  slow.open()
  await clock.settle()
})

test('the answer is kept with its conversation', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"q"')
  await clock.settle()
  expect(w.lasts).toEqual(['transcript'])
})

test('a long prompt and an empty or cut answer are drawn safely', async ($, on) => {
  const { w, clock } = asked(on)
  w.result = () => ({ ...ANSWER, text: '' })
  await view($, `"${'p'.repeat(800)}"`)
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Text' }))?.text).toBe(`"${'p'.repeat(499)}…"`)
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  expect((await note(ui, /^Empty answer/))?.text).toBe('Empty answer.')
  await ui.unmount()
  w.result = () => ({ ...ANSWER, text: `${'x'.repeat(99)}\n`.repeat(1000) })
  await view($, '"q2"')
  await clock.settle()
  const big = await mountPane($, PANES.ask)
  expect((await note(big, /^First \d+ lines/))?.text).toBe('First 800 lines of the answer.')
  await big.unmount()
})

test('aborted, no status and a rejecting fork are each said', async ($, on) => {
  const { w, clock } = asked(on)
  const say = async (result: () => unknown) => {
    w.result = result
    await view($, '"q"')
    await clock.settle()
    const ui = await mountPane($, PANES.ask)
    const text = (await note(ui, /^Could not/))?.text
    await ui.unmount()
    return text
  }
  expect(await say(() => ({ isAnswered: false, reason: 'aborted' }))).toBe('Could not ask "q": aborted')
  expect(await say(() => ({ isAnswered: false, reason: 'api-error', status: null }))).toBe('Could not ask "q": API error without a reply')
  expect(await say(() => { throw new Error('refused') })).toMatch(/^Could not ask "q": .+/)
})

test('a quoted path is never a prompt, a quoted sentence is', async ($, on) => {
  const { w, clock } = asked(on)
  await $.session.start({ ...START, isInteractive: false })
  for (const a of ['"notes/missing.md"', '"typo.md"', "'src/a'"]) {
    expect((await view($, a)).text).toBe(`Not a file: ${a}`)
  }
  expect((await view($, '"show me updated steps/plan"')).text).toBe('Asking.')
  expect((await view($, '"hello"')).text).toBe('Asking.')
  await clock.settle()
  expect(w.calls).toHaveLength(1)
})

test('a late reply to the same prompt counts after a re-ask', async ($, on) => {
  const { w, clock } = asked(on)
  const one = gate()
  const two = gate()
  w.gates = [one.held, two.held]
  let n = 0
  w.result = () => ({ ...ANSWER, text: ++n === 1 ? 'first' : 'second' })
  await view($, '"q"')
  await clock.settle()
  await clock.advance(121_000)
  await view($, '"q"')
  await clock.settle()
  one.open()
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('first')
  two.open()
  await clock.settle()
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('second')
  await ui.unmount()
})

test('an answer in flight is dropped in another conversation', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"q"')
  await clock.settle()
  w.transcript = '/other.jsonl'
  slow.open()
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  await ui.unmount()
})

test('an ask is not billed after the conversation changed', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"q"')
  w.transcript = '/other.jsonl'
  await clock.settle()
  expect(w.calls).toHaveLength(0)
})

test('no call is made where no surface draws the pane', async ($, on) => {
  const { w, clock } = asked(on)
  w.reason = 'no-surface'
  expect((await view($, '"q"')).text).toBe('Not asked. The pane waits: no-surface')
  await clock.settle()
  expect(w.calls).toHaveLength(0)
})

test('the header names the prompt being asked', async ($, on) => {
  const { w, clock } = asked(on)
  await view($, '"x"')
  await clock.settle()
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"y"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('"y"')
  slow.open()
  await clock.settle()
  await ui.unmount()
})

test('the stale hint names a command only a short prompt can make', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held, slow.held]
  await view($, "'say \"hi\"'")
  await clock.settle()
  await clock.advance(121_000)
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /^No answer/))?.text).toBe('No answer yet: run the same /view again to re-ask.')
  await ui.unmount()
  slow.open()
  await clock.settle()
})

test('a long answer full of newlines is still shown, kept or not', async ($, on) => {
  const { w, clock } = asked(on)
  w.result = () => ({ ...ANSWER, text: 'a\n'.repeat(60_000) })
  await view($, '"q"')
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect(String((await ui.find({ type: 'Markdown' }))?.props.text).length).toBeGreaterThan(70_000)
  await ui.unmount()
})

test('the footer time is when the answer came', async ($, on) => {
  const { w, clock } = asked(on)
  const slow = gate()
  w.gates = [slow.held]
  await view($, '"q"')
  await clock.settle()
  await clock.advance(60_000)
  slow.open()
  await clock.settle()
  const ui = await mountPane($, PANES.ask)
  expect((await note(ui, /cached/))?.text).toMatch(/:01$/)
  await ui.unmount()
})

test('a restored answer reopens with a bare /view and no call', async ($, on) => {
  const { w } = asked(on)
  // What a resumed conversation hands back.
  on('state.get', { plugin: 'view', key: 'ask' }, () => ({
    value: { value: { prompt: 'old', text: 'kept', read: 0, write: 0, input: 1, output: 2, at: '09:00' }, version: 1 } as never,
  }))
  expect((await view($, '')).text).toBe('View reopened.')
  expect([...w.open]).toEqual([PANES.plan, PANES.ask])
  expect(w.calls).toHaveLength(0)
})
