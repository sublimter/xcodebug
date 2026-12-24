import { expect, mock, test } from 'claude-code/testing'

const START = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const
const command = (args = '') => ({
  command: 'xcodebug', args, origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 120 },
})
const BAND = {
  plugin: 'xcodebug-live', component: 'AbovePrompt', surface: 'terminal',
  viewport: { columns: 120, rows: 40 },
  props: {
    hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 4 }, view: {},
  },
} as const
const emptyUI = { value: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ live: { rows: [] } }) }] } }
const nativeTool = { name: 'mcp__xcodebug__xcodebug_command', description: 'Run xcodebug', mcp: true }
const reply = (data: { action: string; text: string; target?: { captureId: string } }, isError = false) => ({
  value: { isError, content: [{ type: 'text' as const, text: JSON.stringify(data) }] },
})

test('a native command reports and analyzes only the completed result', async ($, on) => {
  const clock = mock.clock(on)
  const shown: string[] = []
  const prompts: string[] = []
  let finish: (result: ReturnType<typeof reply>) => void = () => {}
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', ($, e) => { prompts.push(e.text); return { text: e.text } })
  on('mcp.call', ($, e) => {
    if (e.tool === 'xcodebug_ui') return emptyUI
    expect(e.server).toBe('xcodebug')
    expect(e.args).toEqual({ args: '', cwd: '/work' })
    return new Promise<ReturnType<typeof reply>>(resolve => { finish = resolve })
  })
  await $.session.start(START)
  await $.command.run(command())
  await clock.advance(1000)
  expect(shown).toEqual([])
  expect(prompts).toEqual([])
  finish(reply({ action: 'launch', text: 'App launched; capture console-1', target: { captureId: 'console-1' } }))
  await clock.advance(1)
  expect(shown).toEqual(['App launched; capture console-1'])
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('console-1')
  expect(prompts[0]).toContain('without repeating the action')
})

test('SDK background acceptance is silent and does not end the live display', async ($, on) => {
  const clock = mock.clock(on)
  let snapshot: { live: { rows: string[]; status?: string } } = { live: { rows: [], status: 'building MyApp' } }
  const shown: string[] = []
  const prompts: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', ($, e) => { prompts.push(e.text); return { text: e.text } })
  on('mcp.call', ($, e) => e.tool === 'xcodebug_ui'
    ? { value: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(snapshot) }] } }
    : { value: { isError: false, content: [{ type: 'text' as const, text: 'MCP tool "xcodebug/xcodebug_command" is still running after 120s. It was moved to the background as task test-task and keeps running; you will receive its result.' }] } })
  await $.session.start(START)
  await $.command.run(command('launch'))
  const ui = await $.ui.mount(BAND)
  await clock.advance(2000)
  expect(shown).toEqual([])
  expect(prompts).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'building MyApp' })).toBeDefined()
  snapshot = { live: { rows: [] } }
  await clock.advance(1000)
  expect(await ui.find({ type: 'Text', text: 'building MyApp' })).toBeUndefined()
})

test('failed native results are shown without asking the model or retrying', async ($, on) => {
  const clock = mock.clock(on)
  const shown: string[] = []
  let prompts = 0
  let calls = 0
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', ($, e) => { prompts += 1; return { text: e.text } })
  on('mcp.call', ($, e) => {
    if (e.tool === 'xcodebug_ui') return emptyUI
    calls += 1
    return reply({ action: 'launch', text: 'build failed: missing dependency' }, true)
  })
  await $.session.start(START)
  await $.command.run(command('launch'))
  await clock.advance(1000)
  expect(shown).toEqual(['build failed: missing dependency'])
  expect(prompts).toBe(0)
  expect(calls).toBe(1)
})

test('cleanup previews and applies once and reports the completed results', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  const shown: string[] = []
  const prompts: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', ($, e) => { prompts.push(e.text); return { text: e.text } })
  on('mcp.call', ($, e) => {
    if (e.tool === 'xcodebug_ui') return emptyUI
    const args = String(e.args?.args)
    calls.push(args)
    return reply({ action: 'cleanup', text: args.includes('apply=true') ? 'Removed eligible cache data' : 'Preview only; no files removed' })
  })
  await $.session.start(START)
  await $.command.run(command('cleanup'))
  await clock.advance(1)
  await $.command.run(command('cleanup scope=cache apply=true'))
  await clock.advance(1)
  expect(calls).toEqual(['cleanup', 'cleanup scope=cache apply=true'])
  expect(shown).toEqual(['Preview only; no files removed', 'Removed eligible cache data'])
  expect(prompts.length).toBe(2)
  expect(prompts[0]).toContain('Preview only; no files removed')
  expect(prompts[1]).toContain('Removed eligible cache data')
})

test('stop can reach MCP while the previous native call is still awaiting its result', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  const shown: string[] = []
  let prompts = 0
  let finish: (result: ReturnType<typeof reply>) => void = () => {}
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', ($, e) => { prompts += 1; return { text: e.text } })
  on('mcp.call', ($, e) => {
    if (e.tool === 'xcodebug_ui') return emptyUI
    const args = String(e.args?.args)
    calls.push(args)
    if (args === 'stop') {
      finish(reply({ action: 'launch', text: 'launch cancelled' }, true))
      return reply({ action: 'stop', text: 'Cancelled 1 request' })
    }
    return new Promise<ReturnType<typeof reply>>(resolve => { finish = resolve })
  })
  await $.session.start(START)
  await $.command.run(command('launch'))
  await clock.advance(0)
  await $.command.run(command('stop'))
  await clock.advance(1000)
  expect(calls).toEqual(['launch', 'stop'])
  expect(shown).toContain('launch cancelled')
  expect(shown).toContain('Cancelled 1 request')
  expect(prompts).toBe(0)
})

test('a native command keeps the directory in which it was submitted', async ($, on) => {
  const clock = mock.clock(on)
  let cwd = '/original'
  let received: unknown
  on('session.start', () => ({ cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: cwd }))
  on('ui.log', () => ({ value: undefined }))
  on('mcp.call', ($, e) => {
    if (e.tool === 'xcodebug_ui') return emptyUI
    received = e.args?.cwd
    return reply({ action: 'stop', text: 'stopped' })
  })
  await $.session.start({ ...START, cwd })
  await $.command.run(command('stop'))
  cwd = '/moved'
  await clock.advance(1000)
  expect(received).toBe('/original')
})

test('a dropped analysis prompt does not hide the completed operation', async ($, on) => {
  const clock = mock.clock(on)
  const shown: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('prompt.submit', () => ({ drop: 'user stopped the turn' }))
  on('mcp.call', ($, e) => e.tool === 'xcodebug_ui' ? emptyUI : { value: {
    isError: false, content: [{ type: 'text' as const, text: 'transport rendering' }],
    structuredContent: { action: 'status', text: 'no captures' },
  } })
  await $.session.start(START)
  await $.command.run(command('status'))
  await clock.advance(1000)
  expect(shown).toContain('no captures')
  expect(shown).toContain('Xcodebug result is above; analysis skipped: user stopped the turn')
})

test('headless sessions keep the existing command instead of dispatching a native action', async ($, on) => {
  const clock = mock.clock(on)
  let calls = 0
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('command.run', () => ({ text: 'legacy skill result' }))
  on('mcp.call', () => { calls += 1; return emptyUI })
  await $.session.start({ ...START, isInteractive: false })
  const result = await $.command.run(command('doctor'))
  expect(result.text).toBe('legacy skill result')
  // Only the existing startup display check is allowed; no native command call.
  await clock.advance(1000)
  expect(calls).toBe(1)
})

test('an installed skill command stays usable without attempting a conflicting registration', async ($, on) => {
  const clock = mock.clock(on)
  let registrations = 0
  const shown: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.list', () => ({ value: [{ name: 'xcodebug', source: 'user' as const, description: 'xcodebug skill' }] }))
  on('tool.list', () => ({ value: [nativeTool] }))
  on('command.register', ($, e) => { registrations += 1; return { value: { command: e.name } } })
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.log', ($, e) => { shown.push(e.text); return { value: undefined } })
  on('mcp.call', ($, e) => e.tool === 'xcodebug_ui' ? emptyUI : reply({ action: 'stop', text: 'capture stopped' }))
  await $.session.start(START)
  await $.command.run(command('stop'))
  await clock.advance(1000)
  expect(registrations).toBe(0)
  expect(shown).toEqual(['capture stopped'])
})

test('a Mod-only command explains an unavailable MCP tool instead of falling through', async ($, on) => {
  const clock = mock.clock(on)
  let actions = 0
  on('session.start', () => ({ cwd: '/work' }))
  on('command.list', () => ({ value: [] }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('tool.list', () => ({ value: [{ ...nativeTool, name: 'mcp__xcodebug__xcodebug' }] }))
  on('mcp.call', ($, e) => { if (e.tool !== 'xcodebug_ui') actions++; return emptyUI })
  await $.session.start(START)
  const result = await $.command.run(command('launch'))
  await clock.advance(1000)
  expect(result.text).toContain('No action started')
  expect(result.text).toContain('xcodebug_command')
  expect(result.text).toContain('restart Claude Code')
  expect(actions).toBe(0)
})
