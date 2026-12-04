// An absolute path, or none yet.
export type Followed = string | null

// What the Ask pane last drew: tokens as the API counted them, `at` as HH:MM.
export type Answer = { prompt: string; text: string; note?: string; read: number; write: number; input: number; output: number; at: string }

declare module 'claude-code' {
  interface PluginState {
    view: { plan: Followed; file: Followed; stamp: number; ask: Answer | null }
  }
}
