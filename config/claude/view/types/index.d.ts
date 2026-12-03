// An absolute path, or none yet.
export type Followed = string | null

declare module 'claude-code' {
  interface PluginState {
    view: { plan: Followed; file: Followed; stamp: number }
  }
}
