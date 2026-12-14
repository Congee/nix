import { atom, read, update } from 'claude-code'
import type {
  AgentRequest,
  EngineInterface as Engine,
  Register,
  SessionPromptCache,
  SessionRateLimit,
  SessionUsage,
} from 'claude-code'

import type { Facts } from '../types'

// Its writes redraw the line; the value is unused.
const now = atom({ plugin: 'statusline', key: 'now' } as const, 0)
const git = atom({ plugin: 'statusline', key: 'git' } as const, null)
const facts = atom({ plugin: 'statusline', key: 'facts' } as const, null)

type Seg = { text: string; color?: string; bg?: string }
type Row = Seg[]

export type View = {
  now: number
  home: string
  cwd: string
  git: string
  model: string
  effort?: string
  window?: number
  usage: SessionUsage
}

const pad = (n: number) => String(n).padStart(2, '0')

// nf-oct-cache, nf-fa-database
export const CONTEXT_ICON = '\u{f49b}'
export const CACHE_ICON = '\u{f1c0}'

const level = (used: number, base: string) => (used >= 90 ? 'red' : used >= 70 ? 'yellow' : base)

const EFFORT: Record<string, string> = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'xHigh', max: 'Max' }

// The `cat` statusLine command hands over the engine's JSON.
export function effortOf(text: string | null): string | undefined {
  try {
    const j = JSON.parse(text ?? '')
    const level = j?.effort?.level
    if (j?.thinking?.enabled === false || typeof level !== 'string') return undefined
    return Object.hasOwn(EFFORT, level) ? EFFORT[level] : level
  } catch {
    return undefined
  }
}

// Past its reset a window is empty again.
const usedOf = (r: SessionRateLimit | undefined, now: number) =>
  !r || (r.resetsAt && Date.parse(r.resetsAt) <= now) ? 0 : r.percentUsed

// Two bars in one row: a ▀'s color is its top half, its background the bottom.
export function bars(top: number, bottom: number, topColor: string, bottomColor: string, cells = 8): Row {
  // Any use fills a cell, and only a spent window fills them all.
  const n = (r: number) => {
    const c = Math.min(Math.max(r, 0), 1) * cells
    return c >= cells ? cells : c > 0 ? Math.min(cells - 1, Math.max(1, Math.round(c))) : 0
  }
  const [t, b] = [n(top), n(bottom)]
  const row: Row = []
  for (let i = 0; i < cells; i++) {
    const fg = i < t ? topColor : 'gray'
    const bg = i < b ? bottomColor : 'gray'
    const last = row[row.length - 1]
    if (last?.color === fg && last.bg === bg) last.text += '▀'
    else row.push({ text: '▀', color: fg, bg })
  }
  return row
}

export const fmt = (n: number): string =>
  n < 1000
    ? String(n)
    : n < 100_000
      ? `${Math.round(n / 100) / 10}k`
      : n < 999_500
        ? `${Math.round(n / 1000)}k`
        : `${Math.round(n / 100_000) / 10}M`

export function shortPath(cwd: string, home: string): string {
  const p =
    home && (cwd === home || cwd.startsWith(`${home}/`))
      ? `~${cwd.slice(home.length)}`
      : cwd
  const parts = p.split('/')
  if (parts.filter(Boolean).length <= 3) return p
  return `${p.startsWith('~') ? '~' : ''}/${parts[1]}/.../${parts[parts.length - 1]}`
}

export function layout(v: View): Row[] {
  const line1: Row = [{ text: shortPath(v.cwd, v.home), color: 'cyan' }]
  if (v.git) line1.push({ text: v.git, color: 'yellow' })

  const items: Row[] = []
  if (v.model) items.push([{ text: v.effort ? `${v.model} · ${v.effort}` : v.model, color: 'gray' }])
  const { context, rateLimits, promptCache } = v.usage

  // Top: the 5-hour limit. Bottom: the weekly one.
  const five = rateLimits.find(r => r.kind === 'five_hour')
  const week = rateLimits.find(r => r.kind === 'seven_day')
  if (five || week) {
    const [f, w] = [usedOf(five, v.now), usedOf(week, v.now)]
    const item = bars(f / 100, w / 100, level(f, 'cyan'), level(w, 'white'))
    const reset = five?.resetsAt ? Date.parse(five.resetsAt) : NaN
    if (reset > v.now) {
      const left = Math.floor((reset - v.now) / 1000)
      const t =
        left >= 3600
          ? `${Math.floor(left / 3600)}h${pad(Math.floor((left % 3600) / 60))}m`
          : left >= 60
            ? `${Math.floor(left / 60)}m`
            : `${left}s`
      item.push({ text: ` ${t}`, color: level(f, 'gray') })
    }
    items.push(item)
  }

  if (promptCache) {
    const ttl = promptCache.ttl === '1h' ? 3600 : 300
    const at = promptCache.expiresAt
    const left = at === undefined ? 0 : Math.floor((at - v.now) / 1000)
    items.push([
      left <= 0
        ? { text: `${CACHE_ICON} cold`, color: 'gray' }
        : {
            text: `${CACHE_ICON} ${Math.floor(left / 60)}:${pad(left % 60)}`,
            color: left <= 60 ? 'red' : left <= Math.max(ttl / 5, 120) ? 'yellow' : 'green',
          },
    ])
  }

  if (context.tokens !== undefined) {
    const window = v.window ?? context.window
    // Of the compaction window; context.percent is of the model's.
    const p = (context.tokens / window) * 100
    items.push([
      { text: `${CONTEXT_ICON} ${fmt(context.tokens)}`, color: p >= 80 ? 'red' : p >= 50 ? 'yellow' : 'gray' },
      { text: '/', color: 'white' },
      { text: fmt(window), color: 'gray' },
    ])
  }

  const line2 = items.flatMap((it, i) => (i ? [{ text: ' ' }, ...it] : it))
  return line2.length ? [line1, line2] : [line1]
}

export function parseGit(out: string): string {
  let head = ''
  let oid = ''
  let ab = ''
  let isDirty = false
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) head = line.slice(14)
    else if (line.startsWith('# branch.oid ')) oid = line.slice(13)
    else if (line.startsWith('# branch.ab ')) {
      const [a = '', b = ''] = line.slice(12).split(' ')
      if (a !== '+0') ab += a
      if (b !== '-0') ab += b
    } else if (line && !line.startsWith('#')) isDirty = true
  }
  if (head === '(detached)') head = oid.slice(0, 7)
  return ` [${head}${isDirty ? '*' : ''}${ab}]`
}

// Every tool but a read may change the repo.
const MAY_WRITE = /^(?!(?:Read|Grep|Glob|WebFetch|WebSearch)$)/

// Module state: a reload starts it over, which only costs one git run.
let isDirty = true
let isRunning = false
let gitCwd = ''
let gitDir = ''
let commonDir = ''
let upstream = ''
let stamps = ''
let gitRetryAt = 0
let facting: Promise<void> | undefined
let factsRetryAt = 0
// Doubles while the breakdown fails, up to 5 minutes.
let factsDelay = 5000
// A forced breakdown failed: the window shown may be stale.
let isStale = false

// One at a time, in order: a breakdown can outlast a tick.
function refreshFacts($: Engine, isForced = false): Promise<void> {
  const run = () => loadFacts($, isForced)
  const p = (facting ?? Promise.resolve()).then(run, run)
  const clear = () => {
    if (facting === p) facting = undefined
  }
  facting = p
  p.then(clear, clear)
  return p
}

async function loadFacts($: Engine, isForced: boolean) {
  const [cwd, modelId, home, prev] = await Promise.all([
    $.session.cwd(),
    $.session.model(),
    $.env.get('HOME'),
    read($, facts),
  ])
  const isSame = prev?.modelId === modelId
  let model = isSame && prev ? prev.model : modelId
  let window = isSame ? prev?.window : undefined
  // The breakdown is a local estimate: too costly for every turn.
  if (isForced || !isSame || window === undefined) {
    // Failing, the line still draws: the model id, and the model's window.
    const b = await $.session.usage({ breakdown: 'summary' }).then(u => u.context.breakdown, () => undefined)
    isStale = b === undefined
    if (b) {
      factsDelay = 5000
      factsRetryAt = 0
    }
    model = b?.modelLabel ?? model
    window = b?.rawMaxTokens ?? window
  }
  await update($, facts, f => {
    const next: Facts = {
      cwd,
      home: home ?? '',
      model,
      modelId,
      window,
    }
    return f && JSON.stringify(f) === JSON.stringify(next) ? f : next
  })
}

async function refreshGit($: Engine, cwd: string) {
  if (isRunning) return
  isRunning = true
  isDirty = false
  // Timed out or failed to start: retried, though not every tick.
  const retry = async () => {
    isDirty = true
    gitRetryAt = (await $.clock.now()) + 5000
  }
  try {
    // Retried while not a repo: a tool may run `git init`.
    if (cwd !== gitCwd || !gitDir) {
      const argv = ['git', 'rev-parse', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir']
      const r = await $.process.run(argv, { cwd, timeoutMs: 10_000 }).catch(() => undefined)
      const dirs = r?.exitCode === 0 ? r.stdout.trim().split('\n') : []
      gitCwd = cwd
      gitDir = dirs[0] ?? ''
      commonDir = dirs[1] ?? gitDir
      upstream = ''
      stamps = ''
      // Not known to be no repo: the branch shown stays.
      if (!r) return await retry()
    }
    let text = ''
    if (gitDir) {
      // --no-optional-locks: no index refresh, which would retrigger this
      const r = await $.process
        .run(
          ['git', '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=no'],
          { cwd, timeoutMs: 10_000 },
        )
        .catch(() => undefined)
      if (!r) return await retry()
      if (r.exitCode === 0) {
        text = parseGit(r.stdout)
        upstream = /^# branch\.upstream (.+)$/m.exec(r.stdout)?.[1] ?? ''
      }
    }
    await update($, git, () => ({ cwd, text }))
  } finally {
    isRunning = false
  }
}

// Changes made outside Claude's tools: commits, checkouts, staging, fetches, pushes.
async function gitStamps($: Engine): Promise<string> {
  if (!gitDir) return ''
  const paths = ['index', 'HEAD', 'logs/HEAD', 'FETCH_HEAD'].map(n => `${gitDir}/${n}`)
  // A push moves only the upstream's ref, logged in the shared dir.
  if (upstream) paths.push(`${commonDir}/logs/refs/remotes/${upstream}`)
  const stats = await Promise.all(paths.map(p => $.fs.stat(p).then(s => s.mtimeMs, () => 0)))
  return stats.join(',')
}

async function tick($: Engine) {
  const t = await $.clock.now()
  await update($, now, () => t)
  const [cwd, modelId, f] = await Promise.all([$.session.cwd(), $.session.model(), read($, facts)])
  // A failed breakdown is retried, though not every tick.
  const isRetry = (f?.window === undefined || isStale) && t >= factsRetryAt
  if (!facting && (!f || f.cwd !== cwd || f.modelId !== modelId || isRetry)) {
    factsRetryAt = t + factsDelay
    if (isRetry) factsDelay = Math.min(factsDelay * 2, 300_000)
    refreshFacts($, isStale).catch(() => {})
  }
  const s = await gitStamps($)
  if (s !== stamps) {
    if (stamps) isDirty = true
    stamps = s
  }
  if ((isDirty && t >= gitRetryAt) || cwd !== gitCwd) await refreshGit($, cwd)
}

const TTL_MS = { '5m': 300_000, '1h': 3_600_000 } as const

// An agent's cache, by its last request; none named reads cold.
export function cacheOf(r: AgentRequest | undefined, now: number): SessionPromptCache {
  if (!r?.cacheTtl) return { isWarm: false, ttl: '5m' }
  const expiresAt = r.at + TTL_MS[r.cacheTtl]
  return { isWarm: expiresAt > now, expiresAt, ttl: r.cacheTtl }
}

// The agent in view: StatusLine's props do not say, AbovePrompt's do.
let viewed: string | undefined

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (e.isInteractive) {
      // A stalled tick is not stacked on.
      let isTicking = false
      $.clock.every(1000, () => {
        if (isTicking) return
        isTicking = true
        tick($)
          .catch(() => {})
          .finally(() => {
            isTicking = false
          })
      })
      // Not awaited: the first prompt would wait on the breakdown.
      refreshFacts($, true).catch(() => {})
    }
    return next(e)
  })

  // Matched, not filtered: a hook that hears WebFetch or WebSearch keeps them in the foreground.
  on('tool.call', { tool: MAY_WRITE }, async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      isDirty = true
    }
  })

  on('turn.complete', async ($, e, next) => {
    isDirty = true
    refreshFacts($).catch(() => {})
    return next(e)
  })

  // `/autocompact`, `/model`, `/config` move the window; not awaited, as no command should wait.
  on('command.run', async ($, e, next) => {
    const r = await next(e)
    refreshFacts($, true).catch(() => {})
    return r
  })
  on('config.set', async ($, e, next) => {
    const r = await next(e)
    refreshFacts($, true).catch(() => {})
    return r
  })

  // Draws no row; a switch of view runs it again. A draw may not write state.
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    // The status line is the terminal's: another surface's view is not its.
    if (e.surface === 'terminal' && e.props.view.agentId !== viewed) {
      viewed = e.props.view.agentId
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  // Usage moved: redraw now, not at the next tick.
  on('session.measure', async ($, e, next) => {
    await update($, now, () => 0)
    return next(e)
  })

  on('ui.render', { component: 'StatusLine' }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    // Never next(e), nor a throw: either draws the command's raw JSON.
    try {
      const f = await read($, facts)
      if (!f) return <Box />
      await read($, now)
      const [t, g, usage] = await Promise.all([$.clock.now(), read($, git), $.session.usage()])
      // Viewing a subagent, its cache: the prompt's next Enter goes to it. None shown where main has none.
      const isAgent = viewed !== undefined && usage.promptCache !== undefined
      const agents = isAgent ? await $.agent.list().catch(() => []) : []
      const agent = agents.find(a => a.id === viewed)
      // An agent not listed has no known cache: none is drawn, not a cold one.
      const promptCache = !isAgent ? usage.promptCache : agent && cacheOf(agent.lastRequest, t)
      const rows = layout({
        now: t,
        home: f.home,
        cwd: f.cwd,
        git: g && g.cwd === f.cwd ? g.text : '',
        model: f.model,
        effort: effortOf(e.props.text),
        window: f.window,
        usage: { ...usage, promptCache },
      }).slice(0, e.props.maxRows)
      return (
        <Box flexDirection="column">
          {rows.map((row, i) => (
            <Text key={String(i)} wrap="truncate-end">
              {row.map((s, j) =>
                s.color || s.bg ? (
                  <Text key={String(j)} color={s.color} backgroundColor={s.bg}>
                    {s.text}
                  </Text>
                ) : (
                  s.text
                ),
              )}
            </Text>
          ))}
        </Box>
      )
    } catch {
      return <Box />
    }
  })
}
