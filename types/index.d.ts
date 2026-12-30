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
}

/** One finished run, kept across sessions. No names, prompts or answers. */
export type Finished = {
  type: string
  model?: string
  guess?: Range
  minutes: number
}

/** Which side of the pill is unfolded. */
export type Open = 'skills' | 'helpers' | null

declare module 'claude-code' {
  interface PluginState {
    'pillbox': {
      helpers: Helper[]
      now: number
      /** Used in this session, newest first, each once. */
      skills: string[]
      open: Open
    }
  }
}
