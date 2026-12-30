import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000
const BAND = {
  plugin: 'pillbox',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 20,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 20 },
    view: { isScrolledBack: false },
  },
} as const

type Agent = { id: string; status: string; description: string; parentId?: string; startTime: number }

/** Stands for the engine: a clock, a store and its list of agents. */
const engine = (on: any, history: unknown[] = [], whileSpawning?: () => Promise<void>) => {
  const agents: Agent[] = []
  const clock = mock.clock(on)
  const seen: string[] = []
  // The store, by hand so a test can read what the mod kept.
  const store = { history, version: 1 }
  on('store.get', () => ({ value: store.history, version: store.version }))
  on('store.set', (_: any, e: any) => {
    if (e.ifVersion !== store.version) return { value: { isSet: false, version: store.version } }
    store.history = e.value
    store.version += 1
    return { value: { isSet: true, version: store.version } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('agent.list', () => ({
    value: agents.map(a => ({
      ...a, type: 'general-purpose', kind: 'local_agent', model: 'sonnet',
      taskStatus: a.status === 'waiting' ? 'running' : a.status, label: a.description,
      cwd: '/', tokenCount: 0, tokenSamples: [],
    })),
  }))
  on('agent.spawn', async (_: any, e: any) => {
    if (e.prompt === 'refuse') return { deny: 'no' }
    seen.push(e.description)
    const id = e.resume?.agentId ?? `a${agents.length + 1}`
    const old = agents.find(a => a.id === id)
    if (old) old.status = 'running'
    else agents.push({ id, status: 'running', description: e.description, startTime: clock.now(), ...(e.parentAgentId && { parentId: e.parentAgentId }) })
    if (e.resume) await whileSpawning?.()
    return { model: 'sonnet', agentId: id }
  })
  on('turn.complete', (_: any, e: any) => ({ text: e.answer ?? '' }))

  return { agents, clock, seen, store }
}

const spawn = ($: any, description: string, more: object = {}) =>
  $.agent.spawn({
    prompt: 'SECRET TASK', description, subagentType: 'general-purpose', tool_use_id: 't',
    provider: { plugin: 'engine', tier: 'core' }, parentModel: 'opus', background: true, fork: false, ...more,
  })

const end = ($: any, agents: Agent[], id: string, status = 'completed', reason = 'answer') => {
  agents.find(a => a.id === id)!.status = status
  return $.turn.complete({ agentId: id, reason, answer: 'SECRET ANSWER', turnId: 'x', durationMs: 1, isAborted: reason === 'aborted' })
}

const start = ($: any) => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

const mount = ($: any, surface = 'desktop') => $.ui.mount({ ...BAND, surface })

/** One string per helper, unfolded when there are several: name, percent, time. */
const lines = async ($: any, surface = 'desktop'): Promise<string[]> => {
  const ui = await mount($, surface)
  const isFolded = await ui.find({ type: 'Button', key: 'helpers', text: /^\+/ })
  if (isFolded) await ui.press({ key: 'helpers' })
  const found = []
  for (const box of await ui.findAll({ type: 'Box' })) {
    const [name, ...rest] = box.children
    if (box.props.gap !== 1 || name?.type !== 'Text' || !rest.length) continue
    if (rest.at(-1).type !== 'Box') continue
    const bar = rest.length === 2 ? `${rest[0].children[0].props.width} ` : ''
    found.push(`${name.children.join('')} · ${bar}${rest.at(-1).children[0].children.join('')}`)
  }
  const more = await ui.find({ type: 'Text', text: /^and \d+ more$/ })
  if (more) found.push(more.text)
  if (isFolded) await ui.press({ key: 'helpers' })
  await ui.unmount()
  return found
}

const runs = (n: number, run: object) =>
  Array.from({ length: n }, () => ({ type: 'general-purpose', model: 'sonnet', ...run }))

test('the tag is read, hidden, and counted down by the timer on every surface', async ($, on) => {
  const { clock, seen } = engine(on)
  await start($)
  await spawn($, 'Card layout [20-30m]')
  expect(seen).toEqual(['Card layout'])
  await clock.advance(12 * MIN)
  for (const s of ['terminal', 'desktop', 'vscode', 'mobile'])
    expect(await lines($, s)).toEqual(['Card layout · 40% ~18 min left'])
})

test('past the low end, then overdue: never 0', async ($, on) => {
  const { clock } = engine(on)
  await start($)
  await spawn($, 'Card layout [10-20m]')
  await clock.advance(15 * MIN)
  expect(await lines($)).toEqual(['Card layout · 75% ~5 min left'])
  await clock.advance(5 * MIN)
  expect(await lines($)).toEqual(['Card layout · 95% longer than expected'])
})

test('no tag: past runs, or no number when there are none', async ($, on) => {
  engine(on)
  await start($)
  await spawn($, 'Bare')
  await spawn($, 'Absurd [0-0m]')
  expect(await lines($)).toEqual([
    'Bare · just started', 'Absurd · just started',
  ])
})

test('no tag, with history', async ($, on) => {
  engine(on, [...runs(2, { minutes: 10 }), ...runs(2, { minutes: 16 })])
  await start($)
  await spawn($, 'Bare')
  expect(await lines($)).toEqual(['Bare · 0% ~16 min left'])
})

test('guesses are corrected by how past guesses turned out', async ($, on) => {
  engine(on, runs(3, { guess: { lo: 10, hi: 20 }, minutes: 7.5 }))
  await start($)
  await spawn($, 'Card layout [20-40m]')
  expect(await lines($)).toEqual(['Card layout · 0% ~20 min left'])
})

test('a finish clears its row and stores the raw guess, no names or text', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Card layout [10-20m]')
  await clock.advance(9 * MIN)
  await end($, agents, 'a1')
  expect(await lines($)).toEqual([])
  const kept = store.history
  expect(kept).toEqual([{ type: 'general-purpose', model: 'sonnet', guess: { lo: 10, hi: 20 }, minutes: 9 }])
  expect(JSON.stringify(kept)).not.toMatch(/SECRET|Card/)
})

test('stopped, failed and refused helpers clear and are not stored', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Stopped [5m]')
  await spawn($, 'Failed [5m]')
  await spawn($, 'Refused [5m]', { prompt: 'refuse' })
  await spawn($, 'Silent [5m]')
  expect(await lines($)).toHaveLength(3)
  await end($, agents, 'a1', 'killed', 'aborted')
  await end($, agents, 'a2', 'failed', 'error')
  // Killed with no end event: the next refresh drops it.
  agents[2]!.status = 'killed'
  await clock.advance(MIN)
  expect(await lines($)).toEqual([])
  expect(store.history).toEqual([])
})

test('a resumed helper starts a new clock with no estimate, and is not stored', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Card layout [10-20m]')
  await clock.advance(9 * MIN)
  await end($, agents, 'a1')
  await clock.advance(60 * MIN)
  await spawn($, 'Card layout', { resume: { agentId: 'a1' } })
  await clock.advance(2 * MIN)
  expect(await lines($)).toEqual(['Card layout · 2 min so far'])
  await end($, agents, 'a1')
  expect(store.history).toHaveLength(1)
})

test('one that only paused keeps its clock when it wakes', async ($, on) => {
  const { agents, clock } = engine(on)
  await start($)
  await spawn($, 'Parent [10-20m]')
  await clock.advance(5 * MIN)
  await end($, agents, 'a1', 'waiting')
  expect(await lines($)).toHaveLength(1)
  await spawn($, 'Parent', { resume: { agentId: 'a1' } })
  await clock.advance(1 * MIN)
  expect(await lines($)).toEqual(['Parent · 30% ~14 min left'])
})

test('several at once, a nested one under its parent', async ($, on) => {
  const { agents, clock } = engine(on)
  await start($)
  await spawn($, 'One [10-20m]')
  await spawn($, 'Two [40-60m]')
  await spawn($, 'Child [5-8m]', { parentAgentId: 'a1' })
  await clock.advance(2 * MIN)
  expect(await lines($)).toEqual([
    'One · 10% ~18 min left',
    '↳ Child · 25% ~6 min left',
    'Two · 3% ~60 min left',
  ])
  // The parent ends first: the child stays, now at the top level.
  await end($, agents, 'a1')
  expect(await lines($)).toEqual([
    'Two · 3% ~60 min left', 'Child · 25% ~6 min left',
  ])
})

test('a parent that ends before its child is not stored; the child is', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Parent [30-60m]')
  await spawn($, 'Child [5-8m]', { parentAgentId: 'a1' })
  await clock.advance(1 * MIN)
  await end($, agents, 'a1')
  expect(store.history).toEqual([])
  await clock.advance(5 * MIN)
  await end($, agents, 'a2')
  expect(store.history).toHaveLength(1)
})

test('runs of seconds do not shrink the guess for a long one', async ($, on) => {
  engine(on, runs(3, { guess: { lo: 0, hi: 1 }, minutes: 0.05 }))
  await start($)
  await spawn($, 'Long job [60-90m]')
  expect(await lines($)).toEqual(['Long job · 0% ~90 min left'])
})

test('a refresh in the middle of a resume does not bring the old clock back', async ($, on) => {
  let refresh = async () => {}
  const { agents, clock, store } = engine(on, [], () => refresh())
  await start($)
  await spawn($, 'Card layout [10-20m]')
  await spawn($, 'Other [90-99m]')
  await clock.advance(9 * MIN)
  await end($, agents, 'a1')
  await clock.advance(60 * MIN)
  refresh = () => clock.advance(MIN)
  await spawn($, 'Card layout', { resume: { agentId: 'a1' } })
  await clock.advance(2 * MIN)
  expect((await lines($)).filter(l => l.startsWith('Card'))).toEqual(['Card layout · 2 min so far'])
  await end($, agents, 'a1')
  expect(store.history).toHaveLength(1)
})

test('more than six are summed up', async ($, on) => {
  engine(on)
  await start($)
  for (let i = 0; i < 8; i += 1) await spawn($, `H${i}`)
  const rows = await lines($)
  expect(rows).toHaveLength(7)
  expect(rows[6]).toBe('and 2 more')
})

test('one already running when the mod loads is picked up', async ($, on) => {
  const { agents, clock } = engine(on)
  await clock.advance(10 * MIN)
  agents.push({ id: 'old', status: 'running', description: 'Old', startTime: 4 * MIN })
  await start($)
  expect(await lines($)).toEqual(['Old · 6 min so far'])
})

test('the request is added only where the Agent tool is offered', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'x', text: 'x', scope: 'shared' }] }))
  const ids = async (tools: string[]) =>
    (await $.prompt.compose({ tools, model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [] })).sections.map(s => s.id)
  expect(await ids(['Bash', 'Agent'])).toEqual(['x', 'pillbox:ask'])
  expect(await ids(['Bash'])).toEqual(['x'])
})

const checkIns = async ($: any, on: any, minutes: number) => {
  const calls: any[] = []
  on('model.complete', (_: any, e: any) => {
    calls.push(e)
    return { value: { isAnswered: true, text: '5-15', usage: { input_tokens: 1, output_tokens: 1 } } }
  })
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'working', toolUses: [] }] }))
  const { clock } = engine(on)
  await start($)
  await spawn($, 'Long [10-20m]')
  await clock.advance(minutes * MIN)
  return calls
}

test('check-ins are off by default', async ($, on) => {
  expect(await checkIns($, on, 60)).toHaveLength(0)
})

test('check-ins on: from 30 minutes, 15 apart, and they revise the row', { options: { checkIn: true } }, async ($, on) => {
  expect(await checkIns($, on, 61)).toHaveLength(3)
  expect(await lines($)).toEqual(['Long · 81% ~14 min left'])
})

const shown = async (ui: any) => (await ui.findAll({ type: 'Text' })).map((t: any) => t.text)
const useSkills = async ($: any, on: any, ...names: string[]) => {
  on('skill.prompt', (_: any, e: any) => ({ text: e.text }))
  for (const skill of names)
    expect((await $.skill.prompt({ skill, text: 'as is' })).text).toBe('as is')
}

test('nothing used and nothing running: nothing drawn', async ($, on) => {
  engine(on)
  await start($)
  const ui = await mount($)
  expect(await ui.findAll({ type: 'Button' })).toEqual([])
  expect(await ui.findAll({ type: 'Box' })).toEqual([])
  await ui.unmount()
})

test('one skill has no toggle', async ($, on) => {
  await useSkills($, on, 'tdd', 'tdd')
  const ui = await mount($)
  expect(await shown(ui)).toEqual(['tdd'])
  expect(await ui.findAll({ type: 'Button' })).toEqual([])
  await ui.unmount()
})

test('skills: newest first, each once, unfolded and folded by a press on every surface', async ($, on) => {
  await useSkills($, on, 'tdd', 'research', 'run', 'tdd')
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile']) {
    const ui = await mount($, surface)
    expect(await shown(ui)).toEqual(['tdd'])
    expect((await ui.find({ type: 'Button', key: 'skills' })).text).toBe('+2 ▾')
    await ui.press({ key: 'skills' })
    expect(await shown(ui)).toEqual(['tdd', 'run', 'research'])
    await ui.press({ key: 'skills' })
    expect(await shown(ui)).toEqual(['tdd'])
    await ui.unmount()
  }
})

test('folded, the helper with the most time left has the bar; either toggle opens and closes both', async ($, on) => {
  const { agents } = engine(on)
  await useSkills($, on, 'tdd', 'run')
  await start($)
  await spawn($, 'Bare')
  await spawn($, 'Short [5-10m]')
  await spawn($, 'Long [20-40m]')
  const ui = await mount($)
  expect(await shown(ui)).toEqual(['run', 'Long', '~40 min left'])
  for (const [first, second] of [['skills', 'helpers'], ['helpers', 'skills']] as const) {
    await ui.press({ key: first })
    expect(await shown(ui)).toEqual([
      'run', '3 helpers', 'tdd', 'Bare', 'just started', 'Short', '~10 min left', 'Long', '~40 min left',
    ])
    await ui.press({ key: second })
    expect(await shown(ui)).toEqual(['run', 'Long', '~40 min left'])
  }
  // Down to one helper: the skills stay open.
  await ui.press({ key: 'helpers' })
  await end($, agents, 'a1')
  await end($, agents, 'a2')
  expect(await shown(ui)).toEqual(['run', 'Long', '~40 min left', 'tdd'])
  await ui.unmount()
})

test('with nothing left to unfold, the next helpers start folded', async ($, on) => {
  const { agents } = engine(on)
  await start($)
  await spawn($, 'Short [5-10m]')
  await spawn($, 'Long [20-40m]')
  const ui = await mount($)
  await ui.press({ key: 'helpers' })
  await end($, agents, 'a1')
  await spawn($, 'New [1-2m]')
  expect(await shown(ui)).toEqual(['Long', '~40 min left'])
  await ui.unmount()
})

test('an overdue bar changes color', async ($, on) => {
  const { clock } = engine(on)
  await start($)
  await spawn($, 'Card layout [10-20m]')
  const fills = async (surface = 'desktop') => {
    const ui = await mount($, surface)
    const boxes = await ui.findAll({ type: 'Box' })
    await ui.unmount()
    return boxes.map((b: any) => b.props.backgroundColor).filter(Boolean)
  }
  expect(await fills()).toEqual(['promptBorder', '#2F968D'])
  expect(await fills('terminal')).toEqual(['userMessageBackground', '#2F968D'])
  await clock.advance(21 * MIN)
  expect(await fills()).toEqual(['promptBorder', 'warning'])
})
