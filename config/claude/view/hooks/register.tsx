import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register, UiOpenResult } from 'claude-code'

const plan = atom({ plugin: 'view', key: 'plan' } as const, null)
const file = atom({ plugin: 'view', key: 'file' } as const, null)
// Bumped when a followed file changes; its writes redraw the panes.
const stamp = atom({ plugin: 'view', key: 'stamp' } as const, 0)

const ask = atom({ plugin: 'view', key: 'ask' } as const, null)

export const PANES = { plan: 'view-plan', file: 'view-file', ask: 'view-ask' } as const
const USAGE = 'Usage: /view [plan | "<prompt>" | off | <file>]'
// The fork has no tools: a call it tried would end as an empty reply.
const TAIL = '(Answer from the conversation so far; no tools are available.)'
// The same prompt is not asked twice while a call this young runs.
const ASK_WINDOW_MS = 120_000
// A drawing holds 100000 characters: room is left for the notes.
const MAX_CHARS = 90_000
const MAX_BYTES = 512 * 1024
export type Shown = { text: string; note?: string }

// A drawing refuses control characters but tab and newline.
export const clean = (text: string) =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff

export function fit(raw: string, size: number, max = MAX_CHARS): Shown {
  if (raw.includes('\0')) return { text: '', note: 'Binary file.' }
  const text = clean(raw)
  if (text === '') return { text, note: 'Empty file.' }
  if (text.length <= max && size <= MAX_BYTES) return { text }
  const nl = text.lastIndexOf('\n', max)
  // A cut between the halves of a surrogate pair would leave a lone one.
  const end = isHigh(text.charCodeAt(max - 1)) ? max - 1 : max
  const cut = text.slice(0, nl > 0 ? nl : end)
  const lines = cut.split('\n').length
  return { text: cut, note: `First ${lines} lines of ${Math.round(size / 1024)} KiB.` }
}

// As `@` completion, a quote, or a path dropped in with `\ ` escapes types it.
export function resolvePath(arg: string, cwd: string, home: string | undefined): string {
  const at = arg.replace(/^@/, '')
  const quoted = at.match(/^(["'])(.*)\1$/)
  const p = quoted ? (quoted[2] ?? '') : at.replace(/\\(.)/g, '$1')
  const full = home !== undefined && (p === '~' || p.startsWith('~/')) ? home + p.slice(1) : p.startsWith('/') ? p : `${cwd}/${p}`
  return normalize(full)
}

// Only `.` and repeated `/` go: the OS reads `..` after a link, and `a.ts/` is not `a.ts`.
function normalize(path: string): string {
  const out = path.split('/').filter(seg => seg !== '' && seg !== '.')
  return `/${out.join('/')}${out.length > 0 && path.endsWith('/') ? '/' : ''}`
}

const PLAN_MODE = /^plan_mode(_reentry|_exit)?$/

// The plan file the last main-loop plan-mode row names; a row a read cut fails to parse.
export function lastPlan(text: string): string | undefined {
  let path: string | undefined
  for (const line of text.split('\n')) {
    if (!line.includes('plan_mode')) continue
    try {
      const { type, attachment: a } = JSON.parse(line)
      if (type !== 'attachment' || !PLAN_MODE.test(a?.type) || a.isSubAgent === true) continue
      if (typeof a.planFilePath === 'string') path = a.planFilePath
    } catch {}
  }
  return path
}

const CHUNK = 4 * 1024 * 1024
// Each read starts this far back, so a row the last read cut still matches.
const OVERLAP = 64 * 1024

// Kept per read, so a scan that fails goes on from there.
let scanned: { path: string; offset: number; found?: string } = { path: '', offset: 0 }
let scanning: Promise<void> | undefined

// No hook hears where the plan is kept when an organization plugin runs first: the transcript says.
async function scanPlan($: Engine) {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath) return
  const s = await $.fs.stat(transcriptPath).catch(() => undefined)
  // A transcript is written from its first prompt: after `/clear` it is missing.
  if (!s && scanned.path === transcriptPath) return
  const size = s?.size ?? 0
  // A new transcript (`/clear`, `/resume`) is read whole, and its plan, or none, replaces the last.
  if (scanned.path !== transcriptPath || size < scanned.offset) scanned = { path: transcriptPath, offset: 0 }
  while (scanned.offset < size) {
    const start = Math.max(0, scanned.offset - OVERLAP)
    const length = Math.min(CHUNK, size - start)
    const found = lastPlan(await $.fs.read(transcriptPath, { offset: start, length })) ?? scanned.found
    scanned = { path: transcriptPath, offset: start + length, found }
  }
  const now = scanned.found ?? null
  if (now !== (await read($, plan))) await update($, plan, () => now)
}

// One at a time: a first scan reads the whole transcript.
function findPlan($: Engine): Promise<void> {
  scanning ??= scanPlan($).finally(() => {
    scanning = undefined
  })
  return scanning
}

// Front matter is `---` on the file's first line to the next `---` line.
export function splitFrontMatter(text: string): { fm?: string; body: string } {
  const m = text.match(/^\uFEFF?---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/)
  return m ? { fm: m[0].replace(/^\uFEFF/, '').replace(/\n$/, ''), body: text.slice(m[0].length) } : { body: text }
}

const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path)

const keyOf = (s: { kind: string; mtimeMs: number; size: number } | undefined) =>
  s ? `${s.kind}:${s.mtimeMs}:${s.size}` : ''

// Per pane: what was drawn, the file's stamp then, and the change a redraw was last asked for.
const drawn = new Map<string, { path: string; key: string; shown: Shown; told?: string }>()

async function load($: Engine, pane: string, path: string, missing: string): Promise<Shown> {
  const s = await $.fs.stat(path).catch(() => undefined)
  let key = keyOf(s)
  const hit = drawn.get(pane)
  if (hit && hit.path === path && hit.key === key) return hit.shown
  let shown: Shown
  if (!s) shown = { text: '', note: missing }
  else if (s.kind !== 'file') shown = { text: '', note: `Not a file: ${path}` }
  else {
    const raw = await $.fs.read(path, { length: MAX_BYTES }).catch(() => undefined)
    shown = raw === undefined ? { text: '', note: `Could not read ${path}` } : fit(raw, s.size)
    // A failed read keeps no real key, so it is tried again: a `chmod` moves no mtime.
    if (raw === undefined) key = 'unreadable'
  }
  drawn.set(pane, { path, key, shown })
  return shown
}

// Each ask has a number: only the latest one's result is kept.
let seq = 0
let asking: { prompt: string; seq: number; startedAt: number } | undefined
let failed: { note: string } | undefined

const hhmm = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// An error's message is not ours: clean and short.
export const blame = (err: unknown) => [...clean(err instanceof Error ? err.message : String(err))].slice(0, 200).join('')

// A kept value holds 100000 serialized characters: the prompt and the answer are cut.
const keep = (prompt: string) => [...prompt].slice(0, 1000).join('')
const ANSWER_CHARS = 80_000

// The conversation an ask belongs to: its answer is dropped in another.
const whereOf = async ($: Engine) => (await $.session.info()).transcriptPath ?? ''

const isRunning = (prompt: string, now: number) => asking?.prompt === prompt && now - asking.startedAt < ASK_WINDOW_MS

// Claimed before the call is scheduled: a call made under a command's dispatch ends with it.
function startAsk($: Engine, prompt: string, startedAt: number, where: string) {
  const mine = ++seq
  asking = { prompt, seq: mine, startedAt }
  failed = undefined
  // The window timer is first: if the second throws, the first is cancelled.
  const timer = $.clock.after(ASK_WINDOW_MS, () => {
    update($, stamp, n => n + 1).catch(() => {})
  })
  try {
    $.clock.after(0, () => {
      runAsk($, prompt, mine, where).catch(() => {})
    })
  } catch (err) {
    timer.cancel()
    asking = undefined
    throw err
  }
}

// A reply to this prompt still counts after a re-ask; one to another prompt does not.
const isWanted = (prompt: string, mine: number) => seq === mine || asking?.prompt === prompt

// Never awaited by a render: the pane draws what this leaves in state.
async function runAsk($: Engine, prompt: string, mine: number, where: string) {
  try {
    await update($, stamp, n => n + 1)
    const began = hhmm(await $.clock.now())
    // Superseded or moved to another conversation while waiting: not billed.
    if (seq !== mine || (await whereOf($)) !== where) return
    const r = await $.model.fork({ prompt: `${prompt}\n${TAIL}` })
    const at = await $.clock.now().then(hhmm, () => began)
    if (!isWanted(prompt, mine) || (await whereOf($)) !== where) return
    if (r.isAnswered) {
      const u = r.usage
      const text = clean(r.text)
      const cut = fit(text, text.length, ANSWER_CHARS)
      const note = cut.note === 'Empty file.' ? 'Empty answer.' : cut.note?.replace(/ of \d+ KiB\.$/, ' of the answer.')
      const answer = { prompt: keep(prompt), text: cut.text, ...(note && { note }), read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens, output: u.output_tokens, at }
      // A paid answer is shown even where it cannot be kept.
      await update($, ask, () => answer, { lasts: 'transcript' }).catch(() => update($, ask, () => answer))
    } else {
      const named = `"${short(prompt, 30)}"`
      const why =
        r.reason === 'nothing-to-fork' ? 'Nothing to ask yet: no finished turn to fork.'
        : `Could not ask ${named}: ${r.reason === 'api-error' ? `API error ${r.status ?? 'without a reply'}` : blame(r.reason)}`
      failed = { note: why }
    }
  } catch (err) {
    if (isWanted(prompt, mine)) failed = { note: `Could not ask "${short(prompt, 30)}": ${blame(err)}` }
  } finally {
    if (asking?.seq === mine) asking = undefined
    await update($, stamp, n => n + 1).catch(() => {})
  }
}

let following: { cancel: () => void } | undefined
// Bumped per open: a tick that began before it must not stop the follower.
let opens = 0

function startFollowing($: Engine) {
  following ??= $.clock.every(1000, () => {
    follow($).catch(() => {})
  })
}

async function follow($: Engine) {
  const seen = opens
  const open = new Set((await $.ui.panes()).map(p => p.id))
  if (!open.has(PANES.plan) && !open.has(PANES.file)) {
    if (seen !== opens) return
    following?.cancel()
    following = undefined
    return
  }
  if (open.has(PANES.plan)) await findPlan($).catch(() => {})
  const followed = [
    [PANES.plan, await read($, plan)],
    [PANES.file, await read($, file)],
  ] as const
  let isChanged = false
  for (const [pane, path] of followed) {
    const hit = drawn.get(pane)
    if (!open.has(pane) || !hit) continue
    const key = path ? keyOf(await $.fs.stat(path).catch(() => undefined)) : ''
    const now = `${path}\n${key}`
    // A pane left undrawn is asked once per change.
    if ((path !== hit.path || key !== hit.key) && hit.told !== now) {
      hit.told = now
      isChanged = true
    }
  }
  if (isChanged) await update($, stamp, n => n + 1)
}

// For the person alone: no reply of `/view` reaches the model.
const reply = (text: string) => ({ text, isTextDisplayOnly: true }) as const

const said = (opened: UiOpenResult, text: string) =>
  reply(opened.isPlaced ? text : `${text} The pane waits: ${opened.reason}`)

// What a bare `/view` brings back: the panes it last closed, or the last opened.
let recent: string[] = []

async function open($: Engine, id: string, title: string) {
  startFollowing($)
  recent = [...recent.filter(r => r !== id), id]
  const opened = await $.ui.open({ id, title })
  // A tick that listed panes before this landed must not stop the follower.
  opens++
  startFollowing($)
  return opened
}

function openPlan($: Engine) {
  findPlan($).catch(() => {})
  return open($, PANES.plan, 'Plan')
}

const short = (text: string, max: number) => {
  const chars = [...clean(text).replace(/\s+/g, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

const openAsk = ($: Engine, prompt: string) => open($, PANES.ask, short(prompt, 30) || 'Ask')

const openFile = ($: Engine, path: string) => open($, PANES.file, path.slice(path.lastIndexOf('/') + 1))

async function hide($: Engine, ids: string[]) {
  await Promise.all(ids.map(id => $.ui.close({ id })))
  if (ids.length > 0) recent = ids
  return reply('View closed.')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'view',
      description: "Toggle the session's plan or a file in a pane that follows its edits, or answer a quoted prompt from the session in one",
      argumentHint: '[plan | "<prompt>" | off | <file>]',
      immediate: true,
    })
    if ((await $.ui.panes().catch(() => [])).length > 0) startFollowing($)
    return next(e)
  })

  on('command.run', { command: 'view' }, async ($, e) => {
    const arg = e.args.trim()
    const held = (await $.ui.panes()).filter(p => Object.values<string>(PANES).includes(p.id))
    const isShown = (id: string) => held.some(p => p.id === id && p.isShown)
    if (arg === 'off' || (!arg && held.length > 0)) return hide($, held.map(p => p.id))
    // A restored answer reopens its pane beside the plan, with no call.
    const ids = recent.length > 0 ? recent : !arg && (await read($, ask)) ? [PANES.plan, PANES.ask] : []
    if (!arg && ids.length > 0) {
      const path = await read($, file)
      const waits: string[] = []
      for (const id of ids) {
        const opened =
          id === PANES.plan ? await openPlan($)
          : id === PANES.ask ? await openAsk($, asking?.prompt ?? (await read($, ask))?.prompt ?? '')
          : path ? await openFile($, path)
          : undefined
        if (opened && !opened.isPlaced) waits.push(opened.reason)
      }
      const why = [...new Set(waits)].join('; ')
      return reply(why ? `View reopened. Waiting: ${why}` : 'View reopened.')
    }
    if (!arg || arg === 'plan') {
      if (isShown(PANES.plan)) return hide($, [PANES.plan])
      return said(await openPlan($), 'Viewing the plan.')
    }
    const [cwd, home] = await Promise.all([$.session.cwd(), $.env.get('HOME')])
    // A quote marks a prompt, not a path.
    if (/^["']/.test(arg)) {
      const prompt = arg.match(/^(["'])([\s\S]*)\1$/)?.[2]?.trim()
      if (!prompt) return reply(USAGE)
      // A quoted path is a path, not a prompt: so is a word that looks like one.
      const named = await $.fs.stat(resolvePath(arg, cwd, home)).catch(() => undefined)
      const isPathy = named !== undefined || (!/\s/.test(prompt) && (prompt.includes('/') || /\.\w{1,6}$/.test(prompt)))
      if (!isPathy) {
        const now = await $.clock.now()
        if (isRunning(prompt, now)) return said(await openAsk($, prompt), 'Still asking.')
        const isAgain = (await read($, ask))?.prompt === keep(prompt)
        const opened = await openAsk($, prompt)
        // No call where nothing draws it.
        if (!opened.isPlaced && opened.reason.startsWith('no-surface')) return said(opened, 'Not asked.')
        if (isRunning(prompt, now)) return said(opened, 'Still asking.')
        startAsk($, prompt, now, await whereOf($))
        return said(opened, isAgain ? 'Asking again.' : 'Asking.')
      }
    }
    const path = resolvePath(arg, cwd, home)
    const s = await $.fs.stat(path, { resolve: true }).catch(() => undefined)
    // A pane's title and drawing refuse control characters.
    if (s?.kind !== 'file' || /[\x00-\x1f\x7f-\x9f]/.test(path)) return reply(`Not a file: ${clean(arg)}`)
    if (isShown(PANES.file)) {
      const viewing = await read($, file)
      const real = viewing ? (await $.fs.stat(viewing, { resolve: true }).catch(() => undefined))?.realPath : undefined
      if (real !== undefined && real === s.realPath) return hide($, [PANES.file])
    }
    await update($, file, () => path)
    return said(await openFile($, path), `Viewing ${arg}.`)
  })

  on('ui.render', { component: 'Pane', requestId: PANES.plan }, async ($, e) => {
    const { Box, Text, Markdown } = $.ui.resolve(e)
    try {
      await read($, stamp)
      const path = await read($, plan)
      if (!path) return <Text dimColor>No plan in this session yet.</Text>
      const shown = await load($, PANES.plan, path, 'No plan written yet.')
      return (
        <Box flexDirection="column">
          {shown.text !== '' && <Markdown text={shown.text} />}
          {shown.note && <Text dimColor>{shown.note}</Text>}
        </Box>
      )
    } catch {
      return <Text dimColor>Could not draw the plan.</Text>
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANES.ask }, async ($, e) => {
    const { Box, Text, Markdown } = $.ui.resolve(e)
    try {
      await read($, stamp)
      const a = await read($, ask)
      const now = await $.clock.now()
      const isTyped = asking !== undefined && short(asking.prompt, 60) === asking.prompt && !asking.prompt.includes('"')
      const note = asking
        ? now - asking.startedAt < ASK_WINDOW_MS ? 'Asking…'
          : isTyped ? `No answer yet: /view "${asking.prompt}" asks again.` : 'No answer yet: run the same /view again to re-ask.'
        : failed?.note
      if (!a && !note) return <Text dimColor>{USAGE}</Text>
      const k = (n: number) => `${(n / 1000).toFixed(1)}k`
      return (
        <Box flexDirection="column">
          {(asking ?? a) && <Text dimColor>{`"${short((asking?.prompt ?? a?.prompt) ?? '', 500)}"`}</Text>}
          {a && a.text !== '' && <Markdown text={a.text} />}
          {a?.note && <Text dimColor>{a.note}</Text>}
          {a && <Text dimColor>{`${k(a.read)} cached · ${k(a.write)} written · ${a.input} in · ${a.output} out · ${a.at}`}</Text>}
          {note && <Text dimColor>{note}</Text>}
        </Box>
      )
    } catch {
      return <Text dimColor>Could not draw the answer.</Text>
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANES.file }, async ($, e) => {
    const { Box, Text, Code, Markdown } = $.ui.resolve(e)
    try {
      await read($, stamp)
      const path = await read($, file)
      if (!path) return <Text dimColor>{USAGE}</Text>
      const shown = await load($, PANES.file, path, `No file at ${path}`)
      const md = isMarkdown(path) && shown.text !== '' ? splitFrontMatter(shown.text) : undefined
      return (
        <Box flexDirection="column">
          <Text dimColor wrap="truncate-start">{path}</Text>
          {md && md.fm !== undefined && <Code source={md.fm} language="yaml" />}
          {md && md.body.trim() !== '' && <Markdown text={md.body} />}
          {!md && shown.text !== '' && <Code source={shown.text} path={path} startLine={1} />}
          {shown.note && <Text dimColor>{shown.note}</Text>}
        </Box>
      )
    } catch {
      return <Text dimColor>Could not draw the file.</Text>
    }
  })
}
