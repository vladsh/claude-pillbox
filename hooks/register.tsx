import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, Timer } from 'claude-code'

import type { Finished, Helper, Plan } from '../types'
import {
  batchLine,
  changePlan,
  clip,
  expect,
  helperLine,
  isLive,
  isPlanDone,
  planLine,
  readTag,
  toRange,
} from './estimate'
import type { Line, PlanCall } from './estimate'

const MINUTE = 60_000
const REFRESH_MS = 30_000
// A helper of a minute or two would hardly move at the slow pace.
const QUICK_REFRESH_MS = 5_000
const QUICK_MINUTES = 5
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
const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
// The rest are notifications, other sessions and timers: not the person.
const FROM_PERSON = ['composer', 'bridge', 'sdk', 'unclassified']

const ASK =
  'When you start a subagent with the Agent tool, end its `description` with your rough guess of its running time in minutes, low to high, like `Card layout [10-20m]`.'

const helpers = atom({ plugin: 'pillbox', key: 'helpers' } as const, [])
const now = atom({ plugin: 'pillbox', key: 'now' } as const, 0)
const skills = atom({ plugin: 'pillbox', key: 'skills' } as const, [])
const fresh = atom({ plugin: 'pillbox', key: 'fresh' } as const, [])
const plan = atom({ plugin: 'pillbox', key: 'plan' } as const, null)
const isOpen = atom({ plugin: 'pillbox', key: 'isOpen' } as const, false)

let timer: Timer | undefined
let pace = 0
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

const outcomeOf = (status?: string, reason?: string): Helper['outcome'] => {
  if (status === 'failed' || reason === 'error' || reason === 'refusal') return 'failed'
  if (status === 'killed' || reason === 'aborted') return 'stopped'

  return status === 'completed' || reason === 'answer' ? 'done' : 'stopped'
}

/** Rows a new helper joins: those of a batch still running, else none. */
const batch = (rows: Helper[]): Helper[] => (rows.some(isLive) ? rows : [])

/** Brings the rows in line with the engine's own list of agents. */
async function refresh($: EngineInterface, ended?: { id: string; reason: string }) {
  const time = await $.clock.now()
  const agents = (await $.agent.list()).filter(a => a.kind === 'local_agent')
  const history = await readHistory($)
  const live = new Map<string, AgentInfo>(
    agents.filter(a => LIVE.includes(a.status)).map(a => [a.id, a]),
  )

  await update($, helpers, was => {
    const known = was.map((h): Helper => {
      if (!isLive(h) || live.has(h.id)) return h

      const status = agents.find(a => a.id === h.id)?.status
      const reason = ended?.id === h.id ? ended.reason : undefined

      return { ...h, outcome: outcomeOf(status, reason), endedAt: time }
    })
    // Started before the mod loaded, or by something that raises no spawn.
    const found = [...live.values()]
      .filter(a => !was.some(h => h.id === a.id && isLive(h)))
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
          isResumed: was.some(h => h.id === a.id),
          ...(guess && { guess }),
          ...(expected && { expected }),
        }
      })
    if (found.length === 0) return known

    const joined = was.some(isLive) ? known : []

    return [...joined.filter(h => !found.some(f => f.id === h.id)), ...found]
  })
  await update($, now, () => time)
  // Nothing left to unfold on either side, so the next helpers start folded.
  if ((await read($, helpers)).length < 2 && (await read($, skills)).length < 2)
    await update($, isOpen, () => false)

  // Read last: another refresh may have changed the rows since.
  const running = (await read($, helpers)).filter(isLive)
  const isQuick = running.some(
    h =>
      h.expected &&
      h.expected.hi < QUICK_MINUTES &&
      time - h.startedAt < QUICK_MINUTES * MINUTE,
  )
  const wanted = running.length === 0 ? 0 : isQuick ? QUICK_REFRESH_MS : REFRESH_MS

  if (wanted === pace) return

  timer?.cancel()
  timer = wanted === 0 ? undefined : $.clock.every(wanted, () => tick($))
  pace = wanted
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
      isLive(h) &&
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
    await update($, plan, was => was && { ...was, isWorking: false })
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
      (await read($, helpers)).some(h => h.id === e.resume?.agentId && isLive(h))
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
        : [...batch(was.filter(h => h.id !== id)), helper],
    )
    await refresh($)

    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) {
      await update($, plan, was => {
        if (!was) return was

        // Claude leaves its last step open: the app checks it off here.
        const isLast = !was.steps.some(s => s.status === 'pending')
        const steps =
          e.reason === 'answer' && isLast
            ? was.steps.map(s => ({ ...s, status: 'completed' as const }))
            : was.steps

        return { steps, isWorking: false, isStopped: e.reason !== 'answer' }
      })

      return result
    }

    const helper = (await read($, helpers)).find(h => h.id === e.agentId)
    const agents = await $.agent.list()
    const agent = agents.find(a => a.id === e.agentId)
    // It ended ahead of a helper it started, so its time is not the whole job.
    const isCutShort = agents.some(
      a => a.parentId === e.agentId && LIVE.includes(a.status),
    )
    // One that waits on its own background work ends a turn and is not done.
    const isDone = agent === undefined || agent.status === 'completed'
    await refresh($, { id: e.agentId, reason: e.reason })

    if (helper && isLive(helper) && !helper.isResumed && isDone && !isCutShort && e.reason === 'answer') {
      await remember($, {
        type: helper.type,
        ...(helper.model && { model: helper.model }),
        ...(helper.guess && { guess: helper.guess }),
        minutes: ((await $.clock.now()) - helper.startedAt) / MINUTE,
      })
    }

    return result
  })

  // What is finished stays until the person writes again. A message into a
  // running turn (`turnId`) goes on with the same work, so it clears nothing.
  on('prompt.submit', async ($, e, next) => {
    if (!e.turnId && !e.isMeta && FROM_PERSON.includes(e.origin.kind)) {
      await update($, fresh, () => [])
      await update($, plan, () => null)
      await update($, helpers, batch)
      await refresh($)
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // A helper's hand-back starts a turn too, which goes on with the plan.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined)
      await update($, plan, was => was && { ...was, isWorking: true, isStopped: false })

    return next(e)
  })

  on('tool.call', { tool: PLAN_TOOL }, async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined && result.deny === undefined && !result.isError)
      await update($, plan, was => changePlan(was, e as PlanCall))

    return result
  })

  // Fires for a typed /skill, the Skill tool, and a subagent's skills.
  on('skill.prompt', async ($, e, next) => {
    const first = (was: string[]) => [e.skill, ...was.filter(n => n !== e.skill)]
    await update($, skills, first)
    await update($, fresh, first)

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rows = await read($, helpers)
    const used = await read($, skills)
    const recent = await read($, fresh)
    const steps = await read($, plan)
    const time = await read($, now)
    const isUnfolded = await read($, isOpen)

    if (e.props.hasSurvey || (rows.length === 0 && used.length === 0 && !steps)) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    const height = isTerminal ? 1 : 0.3
    // The grounds the engine's own Progress uses; both follow light and dark.
    const ground = isTerminal ? 'userMessageBackground' : 'promptBorder'
    // One slot: what is running comes first, then what has finished.
    const isPlanShown =
      steps !== null &&
      !rows.some(isLive) &&
      (rows.length === 0 || (steps.isWorking && !isPlanDone(steps)))
    const main = isPlanShown
      ? planLine(steps)
      : rows.length > 0
        ? batchLine(rows, time)
        : undefined
    // Six rows at most, so what runs or went wrong comes before what is done.
    const rank = (h: Helper) => (isLive(h) ? 0 : h.outcome === 'done' ? 2 : 1)
    const sorted = [...rows].sort((a, b) => rank(a) - rank(b))
    // A running helper is not hidden under a parent that has ended.
    const parentOf = (h: Helper) =>
      rows.find(p => p.id === h.parentId && (isLive(p) || !isLive(h)))
    // Each helper is followed by the ones it started.
    const under = (parentId: string | undefined, depth: number): [Helper, number][] =>
      sorted
        .filter(h => parentOf(h)?.id === parentId)
        .flatMap(h => [[h, depth], ...under(h.id, depth + 1)])
    const ordered = under(undefined, 0)
    const hasSkillList = used.length > recent.length || used.length > 1
    const isSkillsOpen = isUnfolded && hasSkillList
    const hasHelperList = rows.length > 1 || (isPlanShown && rows.length > 0)
    const isHelpersOpen = isUnfolded && hasHelperList
    // With none used since the last message, the line says they are old.
    const skillCount = `${used.length} ${recent.length === 0 ? 'earlier ' : ''}${used.length === 1 ? 'skill' : 'skills'}`
    const toggle = () => update($, isOpen, was => !was)

    // `Progress` puts its label on a line of its own, so the bar is two Boxes.
    const line = ({ name, percent, isOver, text }: Line, depth = 0, isAligned = false) => {
      return (
        <Box gap={1} alignItems="center">
          <Text wrap="truncate-end">
            {'↳ '.repeat(depth)}
            {name}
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
          {text !== '' && (
            <Box flexShrink={0} {...(isAligned && { width: TIME_WIDTH })}>
              <Text dimColor>{text}</Text>
            </Box>
          )}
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
            {recent[0] !== undefined && <Text dimColor>{clip(recent[0], 36)}</Text>}
            {hasSkillList && (
              <Button
                key="skills"
                plain
                dimColor
                label={isSkillsOpen ? 'Hide ▴' : `${skillCount} ▾`}
                onPress={toggle}
              />
            )}
          </Box>
          {main && (
            <Box gap={1} alignItems="center">
              {line(main)}
              {hasHelperList && (
                <Button
                  key="helpers"
                  plain
                  dimColor
                  label={
                    isHelpersOpen
                      ? 'Hide ▴'
                      : isPlanShown
                        ? `${rows.length} ${rows.length === 1 ? 'helper' : 'helpers'} ▾`
                        : 'Details ▾'
                  }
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
              {isSkillsOpen &&
                used
                  .filter(name => name !== recent[0])
                  .map(name => (
                    <Text dimColor>
                      {recent.length > 0 && !recent.includes(name) ? `${name} · earlier` : name}
                    </Text>
                  ))}
            </Box>
            {isHelpersOpen && (
              <Box flexDirection="column" alignItems="flex-end">
                {ordered.slice(0, MAX_ROWS).map(([row, depth]) => line(helperLine(row, time), depth, true))}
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
