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
  const count = { lists: 0 }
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
  on('agent.list', () => {
    count.lists += 1
    return { value: agents.map(a => ({
      ...a, type: 'general-purpose', kind: 'local_agent', model: 'sonnet',
      taskStatus: a.status === 'waiting' ? 'running' : a.status, label: a.description,
      cwd: '/', tokenCount: 0, tokenSamples: [],
    })) }
  })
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

  return { agents, clock, count, seen, store }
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
  const isFolded = await ui.find({ type: 'Button', key: 'helpers', text: /▾$/ })
  if (isFolded) await ui.press({ key: 'helpers' })
  const found = []
  for (const box of await ui.findAll({ type: 'Box' })) {
    const [name, ...rest] = box.children
    if (box.props.gap !== 1 || name?.type !== 'Text' || !rest.length) continue
    if (rest.at(-1).type !== 'Box') continue
    // Unfolded, the line for the whole batch is not one of the rows.
    if (isFolded && rest.at(-1).props.width === undefined) continue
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

test('a finish fills its bar and stores the raw guess, no names or text', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Card layout [10-20m]')
  await clock.advance(9 * MIN)
  await end($, agents, 'a1')
  expect(await lines($)).toEqual(['✓ Card layout done · 100% 9 min'])
  const kept = store.history
  expect(kept).toEqual([{ type: 'general-purpose', model: 'sonnet', guess: { lo: 10, hi: 20 }, minutes: 9 }])
  expect(JSON.stringify(kept)).not.toMatch(/SECRET|Card/)
})

test('stopped, failed and refused helpers are named as such and not stored', async ($, on) => {
  const { agents, clock, store } = engine(on)
  await start($)
  await spawn($, 'Stopped [5m]')
  await spawn($, 'Failed [5m]')
  await spawn($, 'Refused [5m]', { prompt: 'refuse' })
  await spawn($, 'Silent [5m]')
  expect(await lines($)).toHaveLength(3)
  await end($, agents, 'a1', 'killed', 'aborted')
  await end($, agents, 'a2', 'failed', 'error')
  // Killed with no end event: the next refresh sees it.
  agents[2]!.status = 'killed'
  await clock.advance(MIN)
  expect(await lines($)).toEqual([
    'Stopped · 0% stopped · under 1 min',
    'Failed · 0% failed · under 1 min',
    'Silent · 10% stopped · under 1 min',
  ])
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
    'Two · 3% ~60 min left', 'Child · 25% ~6 min left', 'One · 100% done · 2 min',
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
    expect((await ui.find({ type: 'Button', key: 'skills' })).text).toBe('3 skills ▾')
    await ui.press({ key: 'skills' })
    expect(await shown(ui)).toEqual(['tdd', 'run', 'research'])
    await ui.press({ key: 'skills' })
    expect(await shown(ui)).toEqual(['tdd'])
    await ui.unmount()
  }
})

test('folded, one bar for the whole batch; either toggle opens and closes both', async ($, on) => {
  const { agents } = engine(on)
  await useSkills($, on, 'tdd', 'run')
  await start($)
  await spawn($, 'Bare')
  await spawn($, 'Short [5-10m]')
  await spawn($, 'Long [20-40m]')
  const ui = await mount($)
  const folded = ['run', '0 of 3 done', '~40 min left']
  expect(await shown(ui)).toEqual(folded)
  for (const [first, second] of [['skills', 'helpers'], ['helpers', 'skills']] as const) {
    await ui.press({ key: first })
    expect(await shown(ui)).toEqual([
      ...folded, 'tdd', 'Bare', 'just started', 'Short', '~10 min left', 'Long', '~40 min left',
    ])
    await ui.press({ key: second })
    expect(await shown(ui)).toEqual(folded)
  }
  await end($, agents, 'a1')
  expect(await shown(ui)).toEqual(['run', '1 of 3 done', '~40 min left'])
  await ui.unmount()
})

/** The folded line's right side: name, percent, note. */
const slot = async ($: any): Promise<string | undefined> => {
  const ui = await mount($)
  let found: string | undefined
  for (const box of await ui.findAll({ type: 'Box' })) {
    const [name, bar, note] = box.children
    if (found || box.props.gap !== 1 || name?.type !== 'Text' || bar?.type !== 'Box') continue
    if (!bar.children[0]?.props?.width) continue
    found = [name.children.join(''), bar.children[0].props.width, note?.children?.[0]?.children?.join('')]
      .filter(Boolean).join(' | ')
  }
  await ui.unmount()
  return found
}

const type = ($: any, kind = 'composer', more: object = {}) =>
  $.prompt.submit({ text: 'hi', wait: false, origin: { kind }, ...more })

test('the bar of a batch only moves forward, and is full when all are done', async ($, on) => {
  const { agents, clock } = engine(on)
  await start($)
  await spawn($, 'One [10m]')
  await spawn($, 'Two [20m]')
  await clock.advance(5 * MIN)
  expect(await slot($)).toBe('0 of 2 done | 37% | ~15 min left')
  await end($, agents, 'a2')
  expect(await slot($)).toBe('1 of 2 done | 75% | ~5 min left')
  await clock.advance(3 * MIN)
  await end($, agents, 'a1')
  expect(await slot($)).toBe('✓ Both helpers done | 100% | 8 min')
})

test('a batch with one that failed is not full and says so', async ($, on) => {
  const { agents, clock } = engine(on)
  await start($)
  for (const name of ['One', 'Two', 'Three']) await spawn($, `${name} [10m]`)
  await clock.advance(5 * MIN)
  await end($, agents, 'a1')
  await end($, agents, 'a2', 'failed', 'error')
  expect(await slot($)).toBe('1 of 3 done · 1 failed | 66% | ~5 min left')
  await end($, agents, 'a3')
  expect(await slot($)).toBe('2 of 3 done | 83% | 1 failed')
})

test('a finished batch stays until the person writes, or new helpers start', async ($, on) => {
  const { agents } = engine(on)
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  await start($)
  const finish = async () => {
    // Under 5 minutes, so these instant runs do not correct later guesses.
    await spawn($, 'Job [4m]')
    await end($, agents, agents.at(-1)!.id)
  }
  const done = '✓ Job done | 100% | under 1 min'
  for (const kind of ['composer', 'bridge', 'sdk', 'unclassified']) {
    await finish()
    for (const other of ['peer', 'task-notification', 'scheduled-trigger']) await type($, other)
    await type($, kind, { turnId: 't1' })
    expect(await slot($)).toBe(done)
    await type($, kind)
    expect(await slot($)).toBeUndefined()
  }
  await finish()
  await spawn($, 'Next [5m]')
  expect(await slot($)).toBe('Next | 0% | ~5 min left')
  // A message while one runs clears nothing.
  await type($)
  expect(await slot($)).toBe('Next | 0% | ~5 min left')
})

test('short helpers move every 5 seconds, long ones every 30, finished ones never', async ($, on) => {
  const { agents, clock, count } = engine(on)
  await start($)
  const during = async (ms: number) => { count.lists = 0; await clock.advance(ms); return count.lists }
  await spawn($, 'Short [1-2m]')
  expect(await during(MIN)).toBe(12)
  await end($, agents, 'a1')
  expect(await during(MIN)).toBe(0)
  await spawn($, 'Long [20m]')
  expect(await during(MIN)).toBe(2)
})

const PLAN = 'mcp__ccd_turn__update_plan'
const items = (...names: string[]) =>
  names.map((content, i) => ({ content, status: i === 0 ? 'in_progress' : 'pending' }))
const finishTurn = ($: any, reason = 'answer') =>
  $.turn.complete({ reason, answer: '', turnId: 'x', durationMs: 1, isAborted: reason === 'aborted' })

test("Claude's own steps have the bar when no helper runs", async ($, on) => {
  const { agents } = engine(on)
  let isError = false
  on('tool.call', { tool: PLAN }, () => ({ result: 'ok', ...(isError && { isError }) }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  const call = (input: object) => $.tool.call({ tool: PLAN, ...input } as any)
  await start($)
  await call({ advance: true })
  expect(await slot($)).toBeUndefined()
  await call({ items: items('Read', 'Build', 'Test', 'Review') })
  expect(await slot($)).toBe('Step 1 of 4 | 0% | Read')
  await call({ advance: true })
  expect(await slot($)).toBe('Step 2 of 4 | 25% | Build')
  await call({ done: [2, 3], start: 4 })
  expect(await slot($)).toBe('Step 4 of 4 | 75% | Review')
  isError = true
  await call({ items: items('Refused') })
  isError = false
  expect(await slot($)).toBe('Step 4 of 4 | 75% | Review')
  // A running helper goes first, then the steps again, then the answer.
  await spawn($, 'Job [5m]')
  expect(await slot($)).toBe('Job | 0% | ~5 min left')
  await end($, agents, 'a1')
  expect(await slot($)).toBe('Step 4 of 4 | 75% | Review')
  await finishTurn($)
  expect(await slot($)).toBe('✓ Job done | 100% | under 1 min')
  await type($)
  expect(await slot($)).toBeUndefined()
  await call({ items: items('Read', 'Build') })
  await finishTurn($, 'aborted')
  expect(await slot($)).toBe('0 of 2 steps done | 0% | stopped')
  // A hand-back wakes Claude, and it goes on.
  await $.turn.start({ text: '', turnId: 'y' })
  await call({ advance: true })
  await finishTurn($)
  expect(await slot($)).toBe('✓ All 2 steps done | 100%')
})

test('skills from before the last message are told apart', async ($, on) => {
  engine(on)
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  await useSkills($, on, 'tdd', 'run')
  await start($)
  await type($)
  const ui = await mount($)
  const label = async () => (await ui.find({ type: 'Button', key: 'skills' })).text
  expect(await shown(ui)).toEqual([])
  expect(await label()).toBe('2 earlier skills ▾')
  await ui.press({ key: 'skills' })
  expect(await shown(ui)).toEqual(['run', 'tdd'])
  await $.skill.prompt({ skill: 'research', text: 'as is' })
  expect(await shown(ui)).toEqual(['research', 'run · earlier', 'tdd · earlier'])
  await ui.press({ key: 'skills' })
  expect(await label()).toBe('3 skills ▾')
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
