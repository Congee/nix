// Path, git, model, balance, cache hit rate and context against the compaction threshold.
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { truncateToWidth } from '@earendil-works/pi-tui'

import { cacheRate, layout, paint, parseGit, status, thinkingLabel, threshold } from './core.ts'

// Every tool but a read may change the repo.
const READS = new Set(['read', 'grep', 'find', 'ls'])

// Undefined when git timed out or failed to start, as opposed to exiting non-zero.
const git = (args: string[], cwd: string) =>
  new Promise<{ code: number; stdout: string } | undefined>(resolve =>
    // No output cap: past one, a repo with many changes would never show its branch.
    execFile('git', args, { cwd, timeout: 10_000, maxBuffer: Infinity }, (err, stdout) => {
      if (!err) resolve({ code: 0, stdout })
      else resolve(typeof err.code === 'number' && !err.killed ? { code: err.code, stdout } : undefined)
    }),
  )

const clean = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim()

export default function (pi: ExtensionAPI) {
  let isDirty = true
  let isRunning = false
  let gitCwd = ''
  let gitDir = ''
  let commonDir = ''
  let upstream = ''
  let stamps = ''
  let retryAt = 0
  let gitText = ''

  // True when the text shown changed.
  async function refreshGit(cwd: string): Promise<boolean> {
    if (isRunning) return false
    isRunning = true
    isDirty = false
    // Timed out or failed to start: retried, though not every tick.
    const retry = () => {
      isDirty = true
      retryAt = Date.now() + 5000
      return false
    }
    try {
      // Retried while not a repo: a tool may run `git init`.
      if (cwd !== gitCwd || !gitDir) {
        const r = await git(['rev-parse', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir'], cwd)
        const dirs = r?.code === 0 ? r.stdout.trim().split('\n') : []
        gitCwd = cwd
        gitDir = dirs[0] ?? ''
        commonDir = dirs[1] ?? gitDir
        upstream = ''
        stamps = ''
        // Not known to be no repo: the branch shown stays.
        if (!r) return retry()
      }
      let text = ''
      if (gitDir) {
        // --no-optional-locks: no index refresh, which would retrigger this
        const r = await git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=no'], cwd)
        if (!r) return retry()
        if (r.code === 0) {
          text = parseGit(r.stdout)
          upstream = /^# branch\.upstream (.+)$/m.exec(r.stdout)?.[1] ?? ''
        }
      }
      const isChanged = text !== gitText
      gitText = text
      return isChanged
    } finally {
      isRunning = false
    }
  }

  // Changes made outside pi's tools: commits, checkouts, staging, fetches, pushes.
  async function gitStamps(): Promise<string> {
    if (!gitDir) return ''
    const paths = ['index', 'HEAD', 'logs/HEAD', 'FETCH_HEAD'].map(n => `${gitDir}/${n}`)
    // A push moves only the upstream's ref, logged in the shared dir.
    if (upstream) paths.push(`${commonDir}/logs/refs/remotes/${upstream}`)
    const ms = await Promise.all(paths.map(p => stat(p).then(s => s.mtimeMs, () => 0)))
    return ms.join(',')
  }

  async function tick(cwd: string): Promise<boolean> {
    const s = await gitStamps()
    if (s !== stamps) {
      if (stamps) isDirty = true
      stamps = s
    }
    if ((isDirty && Date.now() >= retryAt) || cwd !== gitCwd) return refreshGit(cwd)
    return false
  }

  pi.on('tool_execution_end', async e => {
    if (!READS.has(e.toolName)) isDirty = true
  })
  pi.on('agent_end', async () => {
    isDirty = true
  })

  pi.on('session_start', async (_e, ctx: ExtensionContext) => {
    if (ctx.mode !== 'tui') return
    ctx.ui.setFooter((tui, _theme, footer) => {
      // A stalled tick is not stacked on.
      let isTicking = false
      const timer = setInterval(() => {
        if (isTicking) return
        isTicking = true
        tick(ctx.cwd)
          .then(isChanged => isChanged && tui.requestRender(), () => {})
          .finally(() => {
            isTicking = false
          })
      }, 1000)
      const offBranch = footer.onBranchChange(() => {
        isDirty = true
      })

      // Recomputed only when the session moves, as pi's own footer does.
      let key = ''
      let stats: { rate?: number; usage?: ReturnType<ExtensionContext['getContextUsage']> } = {}
      const statsOf = () => {
        const sm = ctx.sessionManager
        const m = ctx.model
        const k = `${sm.getLeafId()}:${sm.getEntries().length}:${m?.provider}/${m?.id}`
        if (k !== key) {
          key = k
          let rate: number | undefined
          const branch = sm.getBranch()
          for (let i = branch.length - 1; i >= 0; i--) {
            const e = branch[i]
            if (e?.type === 'message' && e.message.role === 'assistant') {
              rate = cacheRate(e.message.usage)
              break
            }
          }
          stats = { rate, usage: ctx.getContextUsage() }
        }
        return stats
      }

      return {
        dispose() {
          clearInterval(timer)
          offBranch()
        },
        invalidate() {},
        render(width: number): string[] {
          try {
            const m = ctx.model
            const { rate, usage } = statsOf()
            const statuses = new Map(footer.getExtensionStatuses())
            const balance = statuses.get('usage')
            statuses.delete('usage')
            const window = usage?.contextWindow ?? m?.contextWindow ?? 0
            const rows = layout({
              home: homedir(),
              cwd: ctx.cwd,
              git: gitCwd === ctx.cwd ? gitText : '',
              model: m ? m.name || m.id : '',
              thinking: thinkingLabel(pi.getThinkingLevel()),
              balance: balance && clean(balance),
              cacheRate: rate,
              context:
                m && window > 0
                  ? {
                      tokens: usage?.tokens ?? null,
                      window: threshold(pi.getSettings().compaction, `${m.provider}/${m.id}`, window),
                    }
                  : undefined,
              statuses: [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([k, t]) => status(k, clean(t))),
            })
            return rows.map(row => truncateToWidth(paint(row), width))
          } catch {
            // A throwing footer would take the TUI down with it.
            return []
          }
        },
      }
    })
  })
}
