// /rc: this session, live in Paseo, where the Pi (live) plugin (config/paseo/pi-live) joins it
// through a socket only this user can open. Run it again to stop.
// The socket speaks the plugin's protocol, server/protocol.ts there; change both together.
// It comes back after /reload, and Paseo rejoins by itself.
import { mkdir, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type Request =
  | { t: 'hello'; id: number; history: boolean }
  | { t: 'prompt'; id: number; content: Content[]; steer: boolean; command: boolean }
  | { t: 'abort'; id: number }
  | { t: 'model'; id: number; model: string }
  | { t: 'thinking'; id: number; level: string }
  | { t: 'rewind'; id: number; timestamp: number }

// The session /rc served when /reload ran, for the reloaded copy of this extension.
const RELOADED = Symbol.for('pi-rc.reloaded')
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
// Streamed text and tool output go out at most this often.
const THROTTLE_MS = 150

const socketDir = () => join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, 'pi-rc')
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let parts: string[] = []
  return chunk => {
    let start = 0
    for (let nl = chunk.indexOf('\n'); nl >= 0; nl = chunk.indexOf('\n', start)) {
      parts.push(chunk.slice(start, nl))
      const line = parts.join('')
      parts = []
      start = nl + 1
      if (line) onLine(line)
    }
    if (start < chunk.length) parts.push(chunk.slice(start))
  }
}

// Image data stays here: Paseo shows [image].
function lean<T>(value: T): T {
  const content = (value as { content?: unknown } | null)?.content
  if (!Array.isArray(content) || !content.some(block => block?.type === 'image')) return value
  return {
    ...value,
    content: content.map(block => (block?.type === 'image' ? { type: 'image', mimeType: block.mimeType } : block)),
  }
}

// True when another pi already serves this socket.
const isServed = (path: string) =>
  new Promise<boolean>(resolve => {
    const socket = createConnection(path)
    socket.setTimeout(500, () => socket.destroy())
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
    socket.on('close', () => resolve(false))
  })

export default function (pi: ExtensionAPI) {
  let server: Server | undefined
  let socketPath = ''
  let ctx: ExtensionCommandContext | undefined
  // A client gets events once it has the history, so none land before it.
  const clients = new Map<Socket, boolean>()
  const startWaiters = new Set<(started: boolean) => void>()
  let rewinding = false
  // Compaction rows outlive this process in Paseo, so their keys must not repeat across runs.
  const instance = Date.now().toString(36)
  let compactions = 0

  const send = (event: object) => {
    const line = `${JSON.stringify({ t: 'event', event })}\n`
    for (const [socket, ready] of clients) if (ready) socket.write(line)
  }

  // Latest partial message and tool outputs, flushed on a timer.
  let partial: { message: unknown; timer: NodeJS.Timeout } | undefined
  const partialTools = new Map<string, { event: object; timer: NodeJS.Timeout }>()

  const modelId = (model: { provider: string; id: string } | undefined) => (model ? `${model.provider}/${model.id}` : undefined)
  const config = (c: ExtensionCommandContext) => ({ model: modelId(c.model), thinking: pi.getThinkingLevel() })

  function hello(c: ExtensionCommandContext, history: boolean) {
    const sm = c.sessionManager
    const models = c.scopedModels.length ? c.scopedModels.map(s => s.model) : c.modelRegistry.getAvailable()
    if (c.model && !models.some(m => m.provider === c.model!.provider && m.id === c.model!.id)) models.unshift(c.model)
    return {
      session: sm.getSessionId(),
      cwd: sm.getCwd(),
      name: pi.getSessionName(),
      busy: !c.isIdle(),
      ...config(c),
      models: models.map(m => ({
        id: `${m.provider}/${m.id}`,
        label: m.name,
        reasoning: m.reasoning,
        thinkingLevelMap: m.thinkingLevelMap,
        contextWindow: m.contextWindow,
      })),
      commands: pi
        .getCommands()
        .filter(command => command.name !== 'rc')
        .map(command => ({ name: command.name, description: command.description ?? '' })),
      entries: history
        ? sm.getBranch().flatMap((entry): object[] => {
            if (entry.type === 'message') return entry.message.role === 'system' ? [] : [{ type: 'message', message: lean(entry.message) }]
            if (entry.type === 'compaction') return [{ type: 'compaction', id: entry.id, tokensBefore: entry.tokensBefore }]
            if (entry.type === 'custom_message' && entry.display) {
              const { customType, content, timestamp } = entry
              return [{ type: 'message', message: lean({ role: 'custom', customType, content, display: true, timestamp: Date.parse(timestamp) }) }]
            }
            return []
          })
        : undefined,
    }
  }

  // True at agent_start; false once pi stays idle, as after an extension command. pi is busy from
  // accepting a prompt for a run, through compaction and before_agent_start, to the run's end.
  const runStarts = (c: ExtensionCommandContext) =>
    new Promise<boolean>(resolve => {
      const sentAt = Date.now()
      const done = (started: boolean) => {
        clearInterval(timer)
        startWaiters.delete(done)
        resolve(started)
      }
      const timer = setInterval(() => {
        if (c.isIdle() && Date.now() - sentAt > 2000) done(false)
      }, 100)
      startWaiters.add(done)
    })

  async function run(c: ExtensionCommandContext, request: Exclude<Request, { t: 'hello' }>): Promise<unknown> {
    switch (request.t) {
      case 'prompt': {
        const text = request.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n')
        const compact = request.command && /^\/compact(?:\s+([\s\S]*))?$/.exec(text)
        if (compact) {
          c.compact({ customInstructions: compact[1]?.trim() || undefined })
          return 'none'
        }
        const options = { expandPromptTemplates: request.command }
        if (c.isIdle()) {
          const started = runStarts(c)
          pi.sendUserMessage(request.content, options)
          return (await started) ? 'turn' : 'none'
        }
        pi.sendUserMessage(request.content, { ...options, deliverAs: request.steer ? 'steer' : 'followUp' })
        return 'queued'
      }
      case 'abort':
        c.abort()
        return
      case 'model': {
        const slash = request.model.indexOf('/')
        const model = c.modelRegistry.find(request.model.slice(0, slash), request.model.slice(slash + 1))
        if (!model) throw new Error(`No model ${request.model}`)
        if (!(await pi.setModel(model))) throw new Error(`No API key for ${request.model}`)
        return config(c)
      }
      case 'thinking':
        if (!LEVELS.includes(request.level)) throw new Error(`No thinking level ${request.level}`)
        pi.setThinkingLevel(request.level as Parameters<typeof pi.setThinkingLevel>[0])
        return config(c)
      case 'rewind': {
        if (!c.isIdle()) throw new Error('Wait for pi to finish first')
        const entry = c.sessionManager
          .getBranch()
          .find(e => e.type === 'message' && e.message.role === 'user' && e.message.timestamp === request.timestamp)
        if (!entry) throw new Error("That prompt is not on pi's current branch")
        rewinding = true
        try {
          // A user message as target goes back to before it, as /tree does.
          const result = await c.navigateTree(entry.id, { summarize: false })
          if (result.cancelled) throw new Error('An extension canceled the rewind')
          // pi reopens a session at its last entry: this keeps it on the new branch, as Paseo's pi provider does.
          pi.appendEntry('rc-rewind', { timestamp: request.timestamp })
        } finally {
          rewinding = false
        }
        return
      }
    }
  }

  function onClient(socket: Socket) {
    clients.set(socket, false)
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('close', () => clients.delete(socket))
    socket.on(
      'data',
      lineReader(line => {
        let request: Request
        try {
          request = JSON.parse(line)
        } catch {
          return
        }
        const reply = (body: object) => socket.writable && socket.write(`${JSON.stringify({ t: 'reply', id: request.id, ...body })}\n`)
        const c = ctx
        if (!c) return reply({ ok: false, error: 'Remote control is off' })
        // In one go, so no event slips between the history and the first event sent.
        if (request.t === 'hello') {
          try {
            reply({ ok: true, data: hello(c, request.history) })
            clients.set(socket, true)
          } catch (error) {
            reply({ ok: false, error: errorMessage(error) })
          }
          return
        }
        run(c, request).then(
          data => reply({ ok: true, data }),
          error => reply({ ok: false, error: errorMessage(error) }),
        )
      }),
    )
  }

  async function start(c: ExtensionCommandContext) {
    const dir = socketDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, `${c.sessionManager.getSessionId()}.sock`)
    if (await isServed(path)) throw new Error('another pi already serves this session')
    // Left by a pi that did not exit cleanly.
    await rm(path, { force: true })
    const s = createServer(onClient)
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject)
      s.listen(path, () => resolve())
    })
    server = s
    socketPath = path
    ctx = c
  }

  function stop() {
    for (const socket of clients.keys()) socket.destroy()
    clients.clear()
    server?.close()
    server = undefined
    if (socketPath) void rm(socketPath, { force: true })
    socketPath = ''
    ctx?.ui.setStatus('rc', undefined)
    ctx = undefined
    clearTimeout(partial?.timer)
    partial = undefined
    for (const { timer } of partialTools.values()) clearTimeout(timer)
    partialTools.clear()
  }

  // This session's page in Paseo's web app, over the tailnet. Found by the label /rc imports it with.
  async function link(c: ExtensionCommandContext): Promise<string> {
    const json = async (args: string[]) => {
      const r = await pi.exec('paseo', [...args, '--json'], { timeout: 10_000 })
      if (r.code !== 0) throw new Error(`${r.stdout}\n${r.stderr}`.trim().split('\n').pop())
      return JSON.parse(r.stdout)
    }
    const [agents, status] = await Promise.all([
      json(['ls', '-g', '--label', `pi-session=${c.sessionManager.getSessionId()}`]),
      json(['status']),
    ])
    const agent = (agents as { id: string }[])[0]?.id
    if (!agent) throw new Error('Paseo has no agent for this session')
    const port = String(status.listen).split(':').pop()
    return `http://${status.hostname}:${port}/h/${encodeURIComponent(status.serverId)}/agent/${encodeURIComponent(agent)}`
  }

  async function showLink(c: ExtensionCommandContext, prefix: string) {
    try {
      c.ui.notify(`${prefix}: ${await link(c)}`, 'info')
    } catch (error) {
      c.ui.notify(`${prefix}, but there is no link: ${errorMessage(error)}`, 'warning')
    }
  }

  pi.registerCommand('rc', {
    description: 'Continue this session from Paseo; /rc link shows its link; run again to stop',
    handler: async (args, c) => {
      // Sent by this extension's reloaded copy, below.
      if (args.trim() === 'resume') {
        if (server) return
        try {
          await start(c)
          c.ui.setStatus('rc', 'rc')
        } catch (error) {
          c.ui.notify(`Remote control did not come back after /reload: ${errorMessage(error)}`, 'warning')
        }
        return
      }
      if (args.trim() === 'link') {
        if (server) await showLink(c, 'Remote control is on')
        else c.ui.notify('Remote control is off; /rc turns it on', 'info')
        return
      }
      if (server) {
        stop()
        c.ui.notify('Remote control is off', 'info')
        return
      }
      try {
        await start(c)
      } catch (error) {
        c.ui.notify(`Remote control did not start: ${errorMessage(error)}`, 'error')
        return
      }
      c.ui.setStatus('rc', 'rc')
      const session = c.sessionManager.getSessionId()
      // The same JSON the plugin keeps as this session's persistence.
      const handle = `plugin:${JSON.stringify({ version: 1, data: { session } })}`
      const r = await pi.exec(
        'paseo',
        ['import', handle, '--provider', 'pi-live', '--cwd', c.sessionManager.getCwd(), '--label', `pi-session=${session}`, '--json'],
        { timeout: 60_000 },
      )
      const output = `${r.stdout}\n${r.stderr}`.trim()
      // Already imported: the agent there rejoins by itself.
      if (r.code === 0 || output.includes('already imported')) await showLink(c, 'Remote control is on')
      else c.ui.notify(`Remote control is on, but Paseo did not add this session: ${output.split('\n').pop()}`, 'warning')
    },
  })

  pi.on('agent_start', () => {
    if (!server) return
    send({ type: 'agent_start' })
    for (const done of [...startWaiters]) done(true)
  })
  pi.on('agent_settled', event => {
    if (server) send({ type: 'agent_settled', aborted: event.aborted })
  })

  pi.on('message_update', event => {
    if (!server) return
    if (partial) partial.message = event.message
    else {
      partial = {
        message: event.message,
        timer: setTimeout(() => {
          if (partial) send({ type: 'message', message: lean(partial.message), done: false })
          partial = undefined
        }, THROTTLE_MS),
      }
    }
  })
  pi.on('message_end', event => {
    if (!server) return
    clearTimeout(partial?.timer)
    partial = undefined
    send({ type: 'message', message: lean(event.message), done: true })
  })

  pi.on('tool_execution_start', ({ toolCallId, toolName, args }) => {
    if (server) send({ type: 'tool', toolCallId, toolName, args, done: false })
  })
  pi.on('tool_execution_update', ({ toolCallId, toolName, args, partialResult }) => {
    if (!server) return
    const event = { type: 'tool', toolCallId, toolName, args, result: lean(partialResult), done: false }
    const pending = partialTools.get(toolCallId)
    if (pending) pending.event = event
    else {
      partialTools.set(toolCallId, {
        event,
        timer: setTimeout(() => {
          const latest = partialTools.get(toolCallId)
          partialTools.delete(toolCallId)
          if (latest) send(latest.event)
        }, THROTTLE_MS),
      })
    }
  })
  // No arguments here: the plugin has them from the start.
  pi.on('tool_execution_end', ({ toolCallId, toolName, result, isError }) => {
    if (!server) return
    clearTimeout(partialTools.get(toolCallId)?.timer)
    partialTools.delete(toolCallId)
    send({ type: 'tool', toolCallId, toolName, result: lean(result), isError, done: true })
  })

  pi.on('session_before_compact', event => {
    if (server) send({ type: 'compaction', key: `${instance}:${++compactions}`, reason: event.reason, done: false })
  })
  pi.on('session_compact', event => {
    if (!server) return
    const { id, tokensBefore } = event.compactionEntry
    send({ type: 'compaction', key: `${instance}:${compactions}`, reason: event.reason, done: true, entryId: id, tokensBefore })
  })
  pi.on('session_compact_failed', event => {
    if (!server) return
    const error = event.aborted ? 'Compaction canceled' : (event.errorMessage ?? 'Compaction failed')
    send({ type: 'compaction', key: `${instance}:${compactions}`, reason: event.reason, done: true, error })
  })

  pi.on('model_select', event => {
    if (server) send({ type: 'config', model: modelId(event.model), thinking: pi.getThinkingLevel() })
  })
  pi.on('thinking_level_select', (event, c) => {
    if (server) send({ type: 'config', model: modelId(c.model), thinking: event.level })
  })
  pi.on('ui_prompt_start', event => {
    if (server) send({ type: 'waiting', title: event.title })
  })
  pi.on('ui_prompt_end', () => {
    if (server) send({ type: 'waiting_end' })
  })
  pi.on('session_tree', () => {
    if (server && !rewinding) send({ type: 'tree' })
  })
  // Quit, /new, /resume or /fork: Paseo shows pi as gone until /rc in the next one.
  pi.on('session_shutdown', event => {
    if (!server) return
    if (event.reason === 'reload' && ctx) (globalThis as Record<symbol, unknown>)[RELOADED] = ctx.sessionManager.getSessionId()
    stop()
  })
  // Only a command gets the context /rc needs, as for rewinding; once the reload is done, run one.
  pi.on('session_start', (event, c) => {
    const g = globalThis as Record<symbol, unknown>
    const session = g[RELOADED]
    delete g[RELOADED]
    if (event.reason === 'reload' && session === c.sessionManager.getSessionId()) {
      setTimeout(() => pi.sendUserMessage('/rc resume', { expandPromptTemplates: true }), 0)
    }
  })
}
