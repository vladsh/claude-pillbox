import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, Timer } from 'claude-code'

import type { Finished, Helper } from '../types'
import { expect, progress, readTag, toRange } from './estimate'

const MINUTE = 60_000
const REFRESH_MS = 30_000
const KEPT_RUNS = 200
const MAX_ROWS = 6
const BAR_WIDTH = 12
// Flexoki cyan 500: a raw color is the same in light and dark, and this one reads on both.
const BAR_COLOR = '#2F968D'
// As wide as "longer than expected", so the bars line up.
const TIME_WIDTH = 20
const CHECK_IN_AFTER_MS = 30 * MINUTE
const CHECK_IN_EVERY_MS = 15 * MINUTE
const LIVE = ['pending', 'running', 'waiting']

const ASK =
  'When you start a subagent with the Agent tool, end its `description` with your rough guess of its running time in minutes, low to high, like `Card layout [10-20m]`.'

const helpers = atom({ plugin: 'pillbox', key: 'helpers' } as const, [])
const now = atom({ plugin: 'pillbox', key: 'now' } as const, 0)
const skills = atom({ plugin: 'pillbox', key: 'skills' } as const, [])
const isOpen = atom({ plugin: 'pillbox', key: 'isOpen' } as const, false)

const clip = (text: string, length: number): string =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text

let timer: Timer | undefined
let isCheckInOn = false

async function readHistory($: EngineInterface): Promise<Finished[]> {
  return ((await $.store.get('history')) as Finished[] | undefined) ?? []
}

/** Other sessions write the same list, so write only over what was read. */
async function remember($: EngineInterface, run: Finished) {
  for (let tries = 0; tries < 5; tries += 1) {
    const held = await $.store.get('history', { isVersioned: true })
    const runs = [...((held.value as Finished[] | undefined) ?? []), run]
    const { isSet } = await $.store.set('history', runs.slice(-KEPT_RUNS), {
      ifVersion: held.version,
    })

    if (isSet) return
  }
}

/** Brings the rows in line with the engine's own list of agents. */
async function refresh($: EngineInterface) {
  const time = await $.clock.now()
  const agents = (await $.agent.list()).filter(a => a.kind === 'local_agent')
  const history = await readHistory($)
  const live = new Map<string, AgentInfo>(
    agents.filter(a => LIVE.includes(a.status)).map(a => [a.id, a]),
  )
  let left = 0

  await update($, helpers, was => {
    const known = was.filter(h => live.has(h.id))
    // Started before the mod loaded, or by something that raises no spawn.
    const found = [...live.values()]
      .filter(a => !was.some(h => h.id === a.id))
      .map((a): Helper => {
        const { name, guess } = readTag(a.description)
        const about = { type: a.type, ...(a.model && { model: a.model }) }
        const expected = expect(history, { ...about, ...(guess && { guess }) })

        return {
          id: a.id,
          name,
          ...about,
          ...(a.parentId && { parentId: a.parentId }),
          startedAt: a.startTime,
          isResumed: false,
          ...(guess && { guess }),
          ...(expected && { expected }),
        }
      })
    const rows = [...known, ...found]
    left = rows.length

    return rows
  })
  await update($, now, () => time)
  // Nothing left to unfold on either side, so the next helpers start folded.
  if (left < 2 && (await read($, skills)).length < 2) await update($, isOpen, () => false)

  if (left === 0) {
    timer?.cancel()
    timer = undefined
  } else {
    timer ??= $.clock.every(REFRESH_MS, () => tick($))
  }
}

async function tick($: EngineInterface) {
  await refresh($)
  if (isCheckInOn) await checkIn($)
}

/** Off unless the person turns it on: asks a small model to revise a range. */
async function checkIn($: EngineInterface) {
  const time = await $.clock.now()
  const due = (await read($, helpers)).filter(
    h =>
      time - h.startedAt >= CHECK_IN_AFTER_MS &&
      time - (h.checkedAt ?? 0) >= CHECK_IN_EVERY_MS,
  )

  for (const helper of due) {
    await update($, helpers, was =>
      was.map(h => (h.id === helper.id ? { ...h, checkedAt: time } : h)),
    )
    const rows = await $.session.messages({ agentId: helper.id, last: 12 })

    if ('deny' in rows) continue

    const actions = rows
      .map(m => [m.text.slice(0, 200), ...m.toolUses.map(t => t.tool)].join(' '))
      .join('\n')
    const elapsed = (time - helper.startedAt) / MINUTE
    const reply = await $.model.complete({
      model: 'haiku',
      maxTokens: 20,
      prompt: `A helper is working on "${helper.name}". It has run ${Math.round(elapsed)} minutes. Its latest actions:\n${actions}\n\nRoughly how many more minutes will it need? Reply with only a range, like 5-15.`,
    })
    const found = reply.isAnswered && /(\d+)\s*-\s*(\d+)/.exec(reply.text)
    const more = found ? toRange(Number(found[1]), Number(found[2])) : undefined

    if (more) {
      const expected = { lo: elapsed + more.lo, hi: elapsed + more.hi }
      await update($, helpers, was =>
        was.map(h => (h.id === helper.id ? { ...h, expected } : h)),
      )
    }
  }
}

export const register: Register = (on, options) => {
  isCheckInOn = options.checkIn === true

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await refresh($)

    return result
  })

  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)

    return e.tools.includes('Agent')
      ? {
          sections: [
            ...sections,
            { id: 'pillbox:ask', text: ASK, scope: 'session' },
          ],
        }
      : { sections }
  })

  on('agent.spawn', async ($, e, next) => {
    // Workflow agents are not in the engine's list; teammates never "finish".
    if (e.workflow || e.isTeammate) return next(e)

    const { name, guess } = readTag(e.description)
    // A resumed run is new work under the old name, so its old guess is void.
    const isResumed = e.resume !== undefined
    // A row still here belongs to a run that only paused: it keeps its clock.
    // Read first, as a refresh during `next` may add a row of its own.
    const isPaused =
      isResumed &&
      (await read($, helpers)).some(h => h.id === e.resume?.agentId)
    const result = await next(isResumed ? e : { ...e, description: name })

    if (result.agentId === undefined) return result

    const id = result.agentId
    const startedAt = await $.clock.now()
    const about = { type: e.subagentType, model: result.model }
    const expected = isResumed
      ? undefined
      : expect(await readHistory($), { ...about, ...(guess && { guess }) })
    const helper: Helper = {
      id,
      name,
      ...about,
      ...(e.parentAgentId && { parentId: e.parentAgentId }),
      startedAt,
      isResumed,
      ...(guess && !isResumed && { guess }),
      ...(expected && { expected }),
    }
    await update($, helpers, was =>
      isPaused && was.some(h => h.id === id)
        ? was
        : [...was.filter(h => h.id !== id), helper],
    )
    await refresh($)

    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) return result

    const helper = (await read($, helpers)).find(h => h.id === e.agentId)
    const agents = await $.agent.list()
    const agent = agents.find(a => a.id === e.agentId)
    // It ended ahead of a helper it started, so its time is not the whole job.
    const isCutShort = agents.some(
      a => a.parentId === e.agentId && LIVE.includes(a.status),
    )
    // One that waits on its own background work ends a turn and is not done.
    const isDone = agent === undefined || agent.status === 'completed'
    await refresh($)

    if (helper && !helper.isResumed && isDone && !isCutShort && e.reason === 'answer') {
      await remember($, {
        type: helper.type,
        ...(helper.model && { model: helper.model }),
        ...(helper.guess && { guess: helper.guess }),
        minutes: ((await $.clock.now()) - helper.startedAt) / MINUTE,
      })
    }

    return result
  })

  // Fires for a typed /skill, the Skill tool, and a subagent's skills.
  on('skill.prompt', async ($, e, next) => {
    await update($, skills, was => [e.skill, ...was.filter(n => n !== e.skill)])

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rows = await read($, helpers)
    const used = await read($, skills)
    const time = await read($, now)
    const isUnfolded = await read($, isOpen)

    if (e.props.hasSurvey || (rows.length === 0 && used.length === 0)) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    const height = isTerminal ? 1 : 0.3
    // The grounds the engine's own Progress uses; both follow light and dark.
    const ground = isTerminal ? 'userMessageBackground' : 'promptBorder'
    const elapsed = (h: Helper) => Math.max(0, time - h.startedAt) / MINUTE
    // With no estimate it ranks last, behind one that is overdue.
    const left = (h: Helper) =>
      h.expected ? Math.max(0, h.expected.hi - elapsed(h)) : -1
    const longest = [...rows].sort((a, b) => left(b) - left(a))[0]
    // Each helper is followed by the ones it started.
    const under = (parentId: string | undefined, depth: number): [Helper, number][] =>
      rows
        .filter(h =>
          parentId === undefined
            ? !rows.some(p => p.id === h.parentId)
            : h.parentId === parentId,
        )
        .flatMap(h => [[h, depth], ...under(h.id, depth + 1)])
    const ordered = under(undefined, 0)
    const isSkillsOpen = isUnfolded && used.length > 1
    const isHelpersOpen = isUnfolded && rows.length > 1
    const toggle = () => update($, isOpen, was => !was)

    // `Progress` puts its label on a line of its own, so the bar is two Boxes.
    const line = (row: Helper, depth: number, isAligned: boolean) => {
      const { percent, isOver, text } = progress(elapsed(row), row.expected)

      return (
        <Box gap={1} alignItems="center">
          <Text wrap="truncate-end">
            {'↳ '.repeat(depth)}
            {clip(row.name, 28)}
          </Text>
          {percent !== undefined && (
            <Box
              width={BAR_WIDTH}
              height={height}
              flexShrink={0}
              backgroundColor={ground}
            >
              <Box
                width={`${percent}%`}
                height={height}
                backgroundColor={isOver ? 'warning' : BAR_COLOR}
              />
            </Box>
          )}
          <Box flexShrink={0} {...(isAligned && { width: TIME_WIDTH })}>
            <Text dimColor>{text}</Text>
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" width="100%">
        <Box
          columnGap={2}
          flexWrap="wrap"
          alignItems="center"
          justifyContent="space-between"
        >
          <Box gap={1} alignItems="center">
            {used[0] !== undefined && <Text dimColor>{clip(used[0], 36)}</Text>}
            {used.length > 1 && (
              <Button
                key="skills"
                plain
                dimColor
                label={isSkillsOpen ? 'Hide ▴' : `+${used.length - 1} ▾`}
                onPress={toggle}
              />
            )}
          </Box>
          {longest && (
            <Box gap={1} alignItems="center">
              {isHelpersOpen ? (
                <Text>{rows.length} helpers</Text>
              ) : (
                line(longest, 0, false)
              )}
              {rows.length > 1 && (
                <Button
                  key="helpers"
                  plain
                  dimColor
                  label={isHelpersOpen ? 'Hide ▴' : `+${rows.length - 1} ▾`}
                  onPress={toggle}
                />
              )}
            </Box>
          )}
        </Box>
        {(isSkillsOpen || isHelpersOpen) && (
          <Box
            columnGap={2}
            flexWrap="wrap"
            alignItems="flex-start"
            justifyContent="space-between"
          >
            <Box flexDirection="column">
              {isSkillsOpen && used.slice(1).map(name => <Text dimColor>{name}</Text>)}
            </Box>
            {isHelpersOpen && (
              <Box flexDirection="column" alignItems="flex-end">
                {ordered.slice(0, MAX_ROWS).map(([row, depth]) => line(row, depth, true))}
                {ordered.length > MAX_ROWS && (
                  <Text dimColor>and {ordered.length - MAX_ROWS} more</Text>
                )}
              </Box>
            )}
          </Box>
        )}
      </Box>
    )
  })
}
