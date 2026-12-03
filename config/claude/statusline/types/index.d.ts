export type Git = { cwd: string; text: string }
export type Facts = {
  cwd: string
  home: string
  // display name, as `Opus 5.5`
  model: string
  modelId: string
  // the compaction window /context measures against
  window?: number
}

declare module 'claude-code' {
  interface PluginState {
    statusline: { now: number; git: Git | null; facts: Facts | null }
  }
}
