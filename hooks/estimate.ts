import type { Finished, Range } from '../types'

const MIN_SAMPLES = 3
const MAX_MINUTES = 600
// Runs of seconds say nothing about how good a guess of an hour is.
const MIN_GUESS = 5
// Only a helper that has finished is full, and its row is gone by then.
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
