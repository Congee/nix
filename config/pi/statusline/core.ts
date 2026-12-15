// The pi statusline's pure parts, ported from config/claude/statusline.

export type Color = 'cyan' | 'yellow' | 'gray' | 'red' | 'green' | 'white'
export type Seg = { text: string; color?: Color }
export type Row = Seg[]

export type View = {
  home: string
  cwd: string
  git: string
  model: string
  thinking?: string
  balance?: string
  // The latest prompt's share read from cache, 0 to 1.
  cacheRate?: number
  // Null right after a compaction, until the next response.
  context?: { tokens: number | null; window: number }
  statuses: Seg[]
}

// nf-oct-cache, nf-fa-database
export const CONTEXT_ICON = '\u{f49b}'
export const CACHE_ICON = '\u{f1c0}'

const THINKING: Record<string, string> = {
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'xHigh',
  max: 'Max',
}

export const thinkingLabel = (level: string | undefined): string | undefined =>
  !level || level === 'off' ? undefined : (THINKING[level] ?? level)

export const fmt = (n: number): string =>
  n < 1000
    ? String(n)
    : n < 100_000
      ? `${Math.round(n / 100) / 10}k`
      : n < 999_500
        ? `${Math.round(n / 1000)}k`
        : `${Math.round(n / 100_000) / 10}M`

export function shortPath(cwd: string, home: string): string {
  const p = home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd
  const parts = p.split('/')
  if (parts.filter(Boolean).length <= 3) return p
  return `${p.startsWith('~') ? '~' : ''}/${parts[1]}/.../${parts[parts.length - 1]}`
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

type Compaction = {
  enabled?: boolean
  reserveTokens?: number
  modelOverrides?: Record<string, { reserveTokens?: number } | undefined>
}

// Where pi compacts: the window less the reserve, resolved as pi does.
export function threshold(compaction: unknown, modelKey: string, window: number): number {
  const c = (compaction ?? {}) as Compaction
  if (c.enabled === false) return window
  const at = window - (c.modelOverrides?.[modelKey]?.reserveTokens ?? c.reserveTokens ?? 16_384)
  return at > 0 ? at : window
}

export function cacheRate(u: { input: number; cacheRead: number; cacheWrite: number }): number | undefined {
  const prompt = u.input + u.cacheRead + u.cacheWrite
  return prompt > 0 ? u.cacheRead / prompt : undefined
}

const SYMBOL: Record<string, string> = { USD: '$', CNY: '¥' }

// pi-usage's DeepSeek balance, `deepseek CNY 110.00 · USD 20.00`, as what is left; other text as is.
export function credits(status: string): string {
  if (!status.startsWith('deepseek ')) return status
  const amounts = status.slice('deepseek '.length).split(' · ').map(a => /^(USD|CNY) (-?\d+(?:\.\d+)?)$/.exec(a))
  if (!amounts.every(a => a)) return status
  return `${amounts.map(a => `${SYMBOL[a![1]!]}${a![2]}`).join(' · ')} left`
}

// Other extensions' statuses, by key: auto mode without its counters, rc in green.
export function status(key: string, text: string): Seg {
  if (key === 'pi-automode') {
    const plain = text.replace(/\x1b\[[0-9;]*m/g, '')
    if (plain.startsWith('AM ●')) return { text: 'auto mode' }
    if (plain.startsWith('AM ○')) return { text: 'auto mode off', color: 'gray' }
  }
  if (key === 'rc') return { text, color: 'green' }
  return { text }
}

export function layout(v: View): Row[] {
  const line1: Row = [{ text: shortPath(v.cwd, v.home), color: 'cyan' }]
  if (v.git) line1.push({ text: v.git, color: 'yellow' })

  const items: Row[] = []
  if (v.model) items.push([{ text: v.thinking ? `${v.model} · ${v.thinking}` : v.model, color: 'gray' }])
  // Where Claude's line has the plan limits: pi-usage's balance or quota.
  if (v.balance) items.push([{ text: credits(v.balance) }])

  // DeepSeek states no cache lifetime to count down, so the hit rate stands in.
  if (v.cacheRate !== undefined) {
    // Rounded down: 100% only when nothing missed. The epsilon keeps 0.29 * 100 = 28.999… at 29.
    const p = Math.floor(v.cacheRate * 100 + 1e-9)
    items.push([{ text: `${CACHE_ICON} ${p}%`, color: p >= 90 ? 'green' : p >= 50 ? 'yellow' : 'red' }])
  }

  if (v.context) {
    const { tokens, window } = v.context
    // Of the compaction threshold, not the model's window.
    const p = tokens === null ? 0 : (tokens / window) * 100
    items.push([
      { text: `${CONTEXT_ICON} ${tokens === null ? '?' : fmt(tokens)}`, color: p >= 80 ? 'red' : p >= 50 ? 'yellow' : 'gray' },
      { text: '/', color: 'white' },
      { text: fmt(window), color: 'gray' },
    ])
  }

  const rows = [line1]
  const line2 = items.flatMap((it, i) => (i ? [{ text: ' ' }, ...it] : it))
  if (line2.length) rows.push(line2)
  // Replacing pi's footer hides other extensions' statuses unless drawn here.
  if (v.statuses.length) rows.push(v.statuses.flatMap((s, i) => (i ? [{ text: ' ' }, s] : [s])))
  return rows
}

const SGR: Record<Color, number> = { gray: 90, red: 31, green: 32, yellow: 33, cyan: 36, white: 37 }

export const paint = (row: Row): string =>
  row.map(s => (s.color ? `\x1b[${SGR[s.color]}m${s.text}\x1b[39m` : s.text)).join('')
