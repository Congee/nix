import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register, UiOpenResult } from 'claude-code'

const plan = atom({ plugin: 'view', key: 'plan' } as const, null)
const file = atom({ plugin: 'view', key: 'file' } as const, null)
// Bumped when a followed file changes; its writes redraw the panes.
const stamp = atom({ plugin: 'view', key: 'stamp' } as const, 0)

export const PANES = { plan: 'view-plan', file: 'view-file' } as const
const USAGE = 'Usage: /view [plan | off | <file>]'

// A drawing holds 100000 characters: room is left for the notes.
const MAX_CHARS = 90_000
const MAX_BYTES = 512 * 1024

export type Shown = { text: string; note?: string }

// A drawing refuses control characters but tab and newline.
export const clean = (text: string) =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff

export function fit(raw: string, size: number): Shown {
  if (raw.includes('\0')) return { text: '', note: 'Binary file.' }
  const text = clean(raw)
  if (text === '') return { text, note: 'Empty file.' }
  if (text.length <= MAX_CHARS && size <= MAX_BYTES) return { text }
  const nl = text.lastIndexOf('\n', MAX_CHARS)
  // A cut between the halves of a surrogate pair would leave a lone one.
  const end = isHigh(text.charCodeAt(MAX_CHARS - 1)) ? MAX_CHARS - 1 : MAX_CHARS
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
  const followed = [[PANES.plan, await read($, plan)], [PANES.file, await read($, file)]] as const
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
      description: "Toggle the session's plan, or a file, in a pane that follows its edits",
      argumentHint: '[plan | off | <file>]',
      immediate: true,
    })
    if ((await $.ui.panes().catch(() => [])).length > 0) startFollowing($)
    return next(e)
  })

  on('command.run', { command: 'view' }, async ($, e) => {
    const arg = e.args.trim()
    const held = (await $.ui.panes()).filter(p => p.id === PANES.plan || p.id === PANES.file)
    const isShown = (id: string) => held.some(p => p.id === id && p.isShown)
    if (arg === 'off' || (!arg && held.length > 0)) return hide($, held.map(p => p.id))
    if (!arg && recent.length > 0) {
      const path = await read($, file)
      const waits: string[] = []
      for (const id of recent) {
        const opened = id === PANES.plan ? await openPlan($) : path ? await openFile($, path) : undefined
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
