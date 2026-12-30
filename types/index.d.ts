/** Minutes, from the start of the run. */
export type Range = { lo: number; hi: number }

export type Helper = {
  id: string
  name: string
  type: string
  model?: string
  parentId?: string
  startedAt: number
  isResumed: boolean
  /** What the main Claude guessed, before any correction. */
  guess?: Range
  /** What the row counts down from. */
  expected?: Range
  checkedAt?: number
  /** Set once it is no longer running; its row stays until the next batch. */
  outcome?: 'done' | 'failed' | 'stopped'
  endedAt?: number
}

/** Claude's own task list, as the desktop app's plan tool was last given it. */
export type Plan = {
  steps: { text: string; status: 'pending' | 'in_progress' | 'completed' }[]
  isWorking: boolean
  isStopped: boolean
}

/** One finished run, kept across sessions. No names, prompts or answers. */
export type Finished = {
  type: string
  model?: string
  guess?: Range
  minutes: number
}

declare module 'claude-code' {
  interface PluginState {
    'pillbox': {
      helpers: Helper[]
      now: number
      /** Used in this session, newest first, each once. */
      skills: string[]
      /** Those of them used since the person's last message. */
      fresh: string[]
      plan: Plan | null
      /** Both lists unfold and fold together. */
      isOpen: boolean
    }
  }
}
