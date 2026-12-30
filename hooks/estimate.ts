import type { Finished, Helper, Plan, Range } from '../types'

const MIN_SAMPLES = 3
const MAX_MINUTES = 600
// Runs of seconds say nothing about how good a guess of an hour is.
const MIN_GUESS = 5
// Only a helper that has finished is full.
const MAX_PERCENT = 95
const TAG = /\s*\[\s*~?(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:m|min|mins|minutes)\s*\]\s*$/i

export const toRange = (a: number, b: number): Range | undefined => {
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)

  return hi > 0 && hi <= MAX_MINUTES ? { lo, hi } : undefined
}

/** "Card layout [10-20m]" is the name "Card layout" and 10 to 20 minutes. */
export const readTag = (text: string): { name: string; guess?: Range } => {
  const found = TAG.exec(text)

  if (!found) return { name: text }

  const lo = Number(found[1])
  const guess = toRange(lo, Number(found[2] ?? lo))

  return { name: text.slice(0, found.index), ...(guess && { guess }) }
}

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b)

  return sorted[Math.round((sorted.length - 1) * q)] ?? 0
}

/** The closest runs there are enough of: same type and model, same type, any. */
const similar = (runs: Finished[], type: string, model?: string): Finished[] =>
  [
    runs.filter(r => r.type === type && r.model === model),
    runs.filter(r => r.type === type),
    runs,
  ].find(set => set.length >= MIN_SAMPLES)?.slice(-20) ?? []

export const expect = (
  history: Finished[],
  helper: { type: string; model?: string; guess?: Range },
): Range | undefined => {
  const { guess, type, model } = helper

  if (!guess) {
    const minutes = similar(history, type, model).map(r => r.minutes)

    return minutes.length === 0
      ? undefined
      : { lo: quantile(minutes, 0.25), hi: quantile(minutes, 0.75) }
  }

  // How long runs really took against the middle of their guess.
  const ratios = similar(
    history.filter(r => r.guess && r.guess.hi >= MIN_GUESS),
    type,
    model,
  ).map(r => r.minutes / ((r.guess!.lo + r.guess!.hi) / 2))
  const ratio =
    ratios.length === 0 ? 1 : Math.min(4, Math.max(0.25, quantile(ratios, 0.5)))

  return { lo: guess.lo * ratio, hi: guess.hi * ratio }
}

const round = (minutes: number): number =>
  Math.max(1, minutes > 20 ? Math.round(minutes / 5) * 5 : Math.round(minutes))

/** What a row shows: how full its bar is (no bar without an estimate) and why. */
export const progress = (
  elapsed: number,
  expected?: Range,
): { percent?: number; isOver: boolean; text: string } => {
  const soFar = elapsed < 1 ? 'just started' : `${Math.floor(elapsed)} min so far`

  if (!expected) return { isOver: false, text: soFar }
  if (elapsed >= expected.hi)
    return { percent: MAX_PERCENT, isOver: true, text: 'longer than expected' }

  return {
    percent: Math.min(MAX_PERCENT, Math.round((elapsed / expected.hi) * 100)),
    isOver: false,
    text: `~${round(expected.hi - elapsed)} min left`,
  }
}

const MINUTE = 60_000

/** One bar: what it is about, how full (no bar without a percent), and a note. */
export type Line = { name: string; percent?: number; isOver: boolean; text: string }

export const clip = (text: string, length: number): string =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text

const took = (ms: number): string =>
  ms < MINUTE ? 'under 1 min' : `${Math.round(ms / MINUTE)} min`

export const isLive = (h: Helper): boolean => h.outcome === undefined

/** A finished helper is full; one that failed keeps the bar it had reached. */
export const helperLine = (h: Helper, time: number): Line => {
  const ms = Math.max(0, (h.endedAt ?? time) - h.startedAt)
  const name = clip(h.name, 28)
  const running = progress(ms / MINUTE, h.expected)

  if (isLive(h)) return { name, ...running }
  if (h.outcome === 'done')
    return { name, percent: 100, isOver: false, text: `done · ${took(ms)}` }

  return { ...running, name, isOver: true, text: `${h.outcome} · ${took(ms)}` }
}

/** The whole batch in one bar, which only a new helper can move back. */
export const batchLine = (rows: Helper[], time: number): Line => {
  const [only] = rows
  const count = (outcome: Helper['outcome']) =>
    rows.filter(h => h.outcome === outcome).length
  const done = count('done')
  const span =
    Math.max(...rows.map(h => h.endedAt ?? time)) -
    Math.min(...rows.map(h => h.startedAt))

  if (only && rows.length === 1)
    return done === 1
      ? { name: `✓ ${clip(only.name, 28)} done`, percent: 100, isOver: false, text: took(span) }
      : helperLine(only, time)

  if (done === rows.length)
    return {
      name: `✓ ${done === 2 ? 'Both' : `All ${done}`} helpers done`,
      percent: 100,
      isOver: false,
      text: took(span),
    }

  const bad = (['failed', 'stopped'] as const)
    .filter(outcome => count(outcome) > 0)
    .map(outcome => `${count(outcome)} ${outcome}`)
    .join(' · ')
  const name = `${done} of ${rows.length} done`
  const percents = rows.map(h => helperLine(h, time).percent)
  const percent = percents.some(p => p !== undefined)
    ? Math.floor(percents.reduce<number>((sum, p) => sum + (p ?? 0), 0) / rows.length)
    : undefined
  const bar = percent === undefined ? {} : { percent }
  // With no estimate it ranks last, behind one that is overdue.
  const left = (h: Helper) =>
    h.expected ? Math.max(0, h.expected.hi - (time - h.startedAt) / MINUTE) : -1
  const longest = rows.filter(isLive).sort((a, b) => left(b) - left(a))[0]

  if (!longest) return { name, ...bar, isOver: true, text: bad }

  const { isOver, text } = helperLine(longest, time)

  return { name: bad ? `${name} · ${bad}` : name, ...bar, isOver, text }
}

export const isPlanDone = (plan: Plan): boolean =>
  plan.steps.every(s => s.status === 'completed')

export const planLine = ({ steps, isWorking, isStopped }: Plan): Line => {
  const total = steps.length
  const done = steps.filter(s => s.status === 'completed').length
  const percent = Math.floor((done / total) * 100)

  if (done === total)
    return {
      name: total === 1 ? '✓ Step done' : `✓ All ${total} steps done`,
      percent,
      isOver: false,
      text: '',
    }
  if (!isWorking)
    return {
      name: `${done} of ${total} steps done`,
      percent,
      isOver: isStopped,
      text: isStopped ? 'stopped' : '',
    }

  const started = steps.findIndex(s => s.status === 'in_progress')
  const at = started < 0 ? steps.findIndex(s => s.status === 'pending') : started

  return {
    name: `Step ${at + 1} of ${total}`,
    percent,
    isOver: false,
    text: clip(steps[at]?.text ?? '', 36),
  }
}

/** What the plan tool takes: a whole list, or a change to the one it has. */
export type PlanCall = {
  items?: { content: string; status: Plan['steps'][number]['status'] }[]
  advance?: boolean
  done?: number[]
  start?: number
}

export const changePlan = (was: Plan | null, call: PlanCall): Plan | null => {
  const on = { isWorking: true, isStopped: false }

  if (call.items?.length)
    return { steps: call.items.map(i => ({ text: i.content, status: i.status })), ...on }
  if (!was) return was

  const next = was.steps.findIndex(s => s.status === 'pending')
  const steps = was.steps.map((step, i) => {
    if (call.start === i + 1 || (call.advance && i === next))
      return { ...step, status: 'in_progress' as const }
    if (call.done?.includes(i + 1) || (call.advance && step.status === 'in_progress'))
      return { ...step, status: 'completed' as const }

    return step
  })

  return { steps, ...on }
}
