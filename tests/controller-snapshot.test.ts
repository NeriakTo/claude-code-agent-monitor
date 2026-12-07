import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { parseConfig } from '../hooks/config'
import { SNAPSHOT_SCRIPT } from '../hooks/context-snapshot'
import { fromChannel, ok, pane, renderText, start, T0, tag, world } from './kit'

const PATH = '~/example/controller.json'
const TMUX = 'example-session'
const ID = 'example-dialogue'
const CHAT = 'example-channel-id-1234'
const OPTIONS = { options: { controllerSnapshotPath: PATH, contextSnapshotTmuxSession: TMUX, channelNames: CHAT + '=sample' } }
const iso = (at = T0) => new Date(at).toISOString()

const fixture = (on: On, answer: Parameters<typeof world>[1] = () => ok(''), agents?: Parameters<typeof world>[2], id = ID) => {
  const w = world(on, answer, agents)
  on('session.id', () => ({ value: id }))
  const writes = () => w.runs.filter(argv => argv[4] === PATH)
  const latest = () => JSON.parse(writes().at(-1)?.[5] ?? 'null')
  return { w, writes, latest }
}

const submit = ($: Engine, id: string) => $.prompt.submit({ text: tag(CHAT, id), origin: fromChannel(), wait: false })

test('主控快照留空時維持原指令與掛鉤', { options: { quotaCommand: 'example-quota' } }, async ($, on) => {
  const w = world(on, () => ok('[]'))
  let stateReads = 0
  on('state.get', { plugin: 'agent-monitor', key: 'status' }, (_, e, next) => {
    stateReads++
    return next(e)
  })
  await start($)
  await w.clock.settle()
  await $.classic.UserPromptSubmit({ prompt: 'sample', permission_mode: 'plan' })
  expect(stateReads).toBe(0)
  expect(w.status).toEqual([undefined])
  expect(w.runs).toEqual([['example-quota']])
  expect(parseConfig(undefined)).toHaveProperty('controllerSnapshotPath', '')
})

test('主控快照相對路徑只警告一次', { options: { controllerSnapshotPath: 'example/controller.json' } }, async ($, on) => {
  const { w } = fixture(on)
  await start($)
  await start($)
  await w.clock.advance(30_000)
  expect(w.runs).toEqual([])
  expect(w.logs).toHaveLength(1)
  expect(w.logs[0]).toMatch(/^agent-monitor 警告[^\r\n]*controllerSnapshotPath/)
})

test('主控快照符合介面且 argv 傳入路徑與 tmux 名稱', OPTIONS, async ($, on) => {
  const { w, writes, latest } = fixture(on)
  await start($)
  await w.clock.settle()
  expect(writes()).toHaveLength(1)
  expect(writes()[0]).toEqual(['/bin/sh', '-c', SNAPSHOT_SCRIPT, 'agent-monitor', PATH, JSON.stringify(latest()), TMUX])
  expect(latest()).toEqual({
    snapshot_version: 1, session_id: ID, snapshot_at: iso(), state: { status: 'idle', since_at: null, waiting_for: null },
    inbox: [], last_reply_at: null, tools: [], subagents: [], recent: [],
    session: { started_at: iso(), last_compacted_at: null, model: 'Model One', permission_mode: null, compaction_count: 0 },
    claude_quotas: [],
  })
})

test('主控快照收錄頻道顯示名且回覆後清空待回', OPTIONS, async ($, on) => {
  const { w, latest, writes } = fixture(on)
  on('tool.call', () => ({ result: 'ok' }))
  on('session.append', (_, e, next) => next(e))
  await start($)
  await submit($, 'message-example')
  await w.clock.advance(2_000)
  expect(latest()?.inbox).toEqual([{ channel: 'discord #sample', received_at: iso() }])
  expect(writes().at(-1)?.[5]).not.toMatch(/hello|message-example|example-channel-id/)
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: CHAT })
  await w.clock.advance(2_000)
  expect(latest()?.inbox).toEqual([])
  expect(latest()?.last_reply_at).toBe(iso(T0 + 2_000))
  await $.session.append({
    message: { type: 'user', content: [{ type: 'text', text: tag(CHAT, 'delivered-example') }] },
    origin: fromChannel(), door: 'delivery', uuid: 'append-example',
  })
  await w.clock.advance(2_000)
  expect(latest()?.inbox).toEqual([{ channel: 'discord #sample', received_at: iso(T0 + 4_000) }])
})

test('主控快照只保留最舊五十筆待回', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  await start($)
  for (let i = 0; i < 52; i++) {
    await submit($, 'message-' + i)
    await w.clock.advance(1)
  }
  await w.clock.advance(2_000)
  expect(latest()?.inbox.map((item: { received_at: string }) => item.received_at))
    .toEqual(Array.from({ length: 50 }, (_, i) => iso(T0 + i)))
})

test('主控快照跟著工具起訖更新且不寫入 Bash 指令', OPTIONS, async ($, on) => {
  const { w, latest, writes } = fixture(on)
  on('tool.call', async () => {
    await w.clock.sleep(12_000)
    return { result: 'ok' }
  })
  await start($)
  const call = $.tool.call({ tool: 'Bash', command: 'private-example-command', tool_use_id: 'example-tool' })
  await w.clock.advance(2_000)
  expect(latest()?.tools).toEqual([{ id: 'example-tool', name: 'Bash', started_at: iso() }])
  await w.clock.advance(10_000)
  await call
  await w.clock.settle()
  expect(latest()?.tools).toEqual([])
  expect(latest()?.recent).toEqual([{ id: 'example-tool', label: 'Bash', state: 'done', started_at: iso(), ended_at: iso(T0 + 12_000) }])
  expect(writes().some(argv => argv[5]?.includes('private-example-command'))).toBe(false)
})

test('主控快照在窗格關閉時核對背景代理並移到近期', {
  options: { ...OPTIONS.options, dispatchCommand: 'example-dispatch', customCards: 'Example=example-card', quotaCommand: 'example-quota' },
}, async ($, on) => {
  const agent: NonNullable<Parameters<typeof world>[2]>[number] = {
    id: 'agent-example', description: 'sample', type: 'general-purpose', status: 'running',
  }
  const { w, latest } = fixture(on, () => ok(''), [agent])
  on('tool.call', () => ({ result: { status: 'async_launched', agentId: 'agent-example' } }))
  await start($)
  await $.tool.call({ tool: 'Agent', description: 'sample', prompt: 'example', tool_use_id: 'example-call' })
  await w.clock.advance(2_000)
  expect(latest()?.subagents).toEqual([{ id: 'example-call', label: 'sample', started_at: iso(), background: true, state: 'running' }])
  agent.status = 'completed'
  await w.clock.advance(28_000)
  expect(latest()?.subagents).toEqual([])
  expect(latest()?.recent[0]).toMatchObject({ id: 'example-call', state: 'done', ended_at: iso(T0 + 30_000) })
  expect(w.runs.filter(argv => argv[4] !== PATH)).toEqual([['example-quota']])
})

test('主控快照從三個 classic 事件讀取權限模式且不呼叫狀態列', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  on('classic.PostToolUse', () => ({}))
  on('classic.Stop', () => ({}))
  await start($)
  w.status.length = 0
  await $.classic.UserPromptSubmit({ prompt: 'sample', permission_mode: 'plan' })
  await w.clock.advance(2_000)
  expect(latest()?.session.permission_mode).toBe('plan')
  await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: {}, tool_use_id: 'example-tool', permission_mode: 'acceptEdits' })
  await w.clock.advance(2_000)
  expect(latest()?.session.permission_mode).toBe('acceptEdits')
  await $.classic.Stop({ stop_hook_active: false, permission_mode: 'default' })
  await w.clock.advance(2_000)
  expect(latest()?.session.permission_mode).toBe('default')
  expect(w.status).toEqual([])
})

test('主控快照記錄初始 idle 與引擎回報的忙閒切換', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  const forwarded: unknown[] = []
  on('session.state', (_, e) => {
    forwarded.push(e)
    return { status: e.status }
  })
  await start($)
  await w.clock.settle()
  const initial = latest()?.state
  const inputs = [
    { status: 'busy' }, { status: 'waiting', waitingFor: 'input needed' }, { status: 'idle' },
  ] as const
  for (const input of inputs) {
    const at = w.clock.now()
    await $.session.state(input)
    await w.clock.advance(2_000)
    expect(forwarded.at(-1)).toEqual(input)
    expect(latest()?.state).toEqual({
      status: input.status, since_at: iso(at), waiting_for: 'waitingFor' in input ? input.waitingFor : null,
    })
  }
  expect(initial).toEqual({ status: 'idle', since_at: null, waiting_for: null })
})

test('主控快照保留 Claude 額度種類與時間並更新壓縮資訊', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  w.rateLimits = [{ kind: 'five_hour', percentUsed: 15 }]
  on('session.compact', (_, e) => ({ messages: e.messages, tokensAfter: 20_000 }))
  await start($)
  await w.clock.advance(1_000)
  expect(latest()?.claude_quotas).toEqual([{ window: 'five_hour', used_percent: 15, resets_at: null, fetched_at: iso() }])
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'sample', toolUses: [] }] })
  await w.clock.advance(1_000)
  expect(latest()?.session).toMatchObject({ compaction_count: 1, last_compacted_at: iso(T0 + 1_000) })
  await $.session.measure({
    context: { window: 200_000, percent: 26 },
    rateLimits: [{ kind: 'seven_day', percentUsed: 42.5, resetsAt: '2026-10-05T08:00:00+02:00' }],
    changed: ['context', 'rateLimits'],
  })
  await w.clock.advance(2_000)
  expect(latest()?.claude_quotas).toEqual([{ window: 'seven_day', used_percent: 42.5, resets_at: '2026-10-05T06:00:00.000Z', fetched_at: iso(T0 + 2_000) }])
  const ui = await $.ui.mount(pane())
  expect(renderText(await ui.drawn(), 60).join('\n')).toContain('Claude week')
  await ui.unmount()
})

test('主控快照每次重讀模型且讀取失敗時沿用上次值', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  let model = 'First model'
  Object.defineProperty(w, 'model', { get: () => {
    if (model === '') throw new Error('example model lookup failed')
    return model
  } })
  await start($)
  await w.clock.settle()
  expect(latest()?.session.model).toBe('First model')
  model = 'Second model'
  await submit($, 'example-model-message')
  await w.clock.advance(2_000)
  expect(latest()?.session.model).toBe('Second model')
  model = ''
  await w.clock.advance(28_000)
  expect(latest()?.session.model).toBe('Second model')
  expect(latest()?.snapshot_at).toBe(iso(T0 + 30_000))
})

test('主控快照合併兩秒內十次變化且沒有變化時仍更新', OPTIONS, async ($, on) => {
  const { w, writes, latest } = fixture(on)
  await start($)
  await w.clock.settle()
  for (let i = 0; i < 10; i++) await submit($, 'burst-' + i)
  await w.clock.advance(1_999)
  expect(writes()).toHaveLength(1)
  await w.clock.advance(1)
  expect(writes()).toHaveLength(2)
  expect(latest()?.inbox).toHaveLength(10)
  await w.clock.advance(28_000)
  expect(writes()).toHaveLength(3)
  expect(latest()?.snapshot_at).toBe(iso(T0 + 30_000))
  await w.clock.advance(30_000)
  expect(writes()).toHaveLength(4)
  expect(latest()?.snapshot_at).toBe(iso(T0 + 60_000))
})

test('主控快照慢速寫入時只排最新一筆', OPTIONS, async ($, on) => {
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const { w, writes, latest } = fixture(on, async () => {
    if (++calls === 1) await gate
    return ok('')
  })
  try {
    await start($)
    await w.clock.settle()
    await submit($, 'queued-first')
    await w.clock.advance(2_000)
    await submit($, 'queued-last')
    await w.clock.advance(2_000)
    expect(writes()).toHaveLength(1)
  } finally {
    release()
  }
  await w.clock.settle()
  expect(writes()).toHaveLength(2)
  expect(latest()?.inbox).toHaveLength(2)
})

test('主控快照的時間欄位固定輸出 UTC', OPTIONS, async ($, on) => {
  const { w, latest } = fixture(on)
  w.sessionStartedAt = T0 - 10_000
  w.rateLimits = [
    { kind: 'seven_day', percentUsed: 21, resetsAt: '2026-10-05T03:59:30-01:00' },
    { kind: 'five_hour', percentUsed: 10, resetsAt: '2026-10-05T08:00:00' },
  ]
  await start($)
  await w.clock.settle()
  expect(latest()?.snapshot_at).toBe('2026-10-05T04:00:00.000Z')
  expect(latest()?.session.started_at).toBe('2026-10-05T03:59:50.000Z')
  expect(latest()?.claude_quotas[0]).toEqual({
    window: 'seven_day', used_percent: 21, resets_at: '2026-10-05T04:59:30.000Z', fetched_at: '2026-10-05T04:00:00.000Z',
  })
  expect(latest()?.claude_quotas[1]?.resets_at).toBeNull()
})

test('主控快照超過 UTF-8 上限時警告且不執行寫檔', OPTIONS, async ($, on) => {
  const { w } = fixture(on, () => ok(''), [], '界'.repeat(23_000))
  await start($)
  await w.clock.settle()
  expect(w.runs).toEqual([])
  expect(w.logs).toHaveLength(1)
  expect(w.logs[0]).toContain('65,536')
})

test('主控快照寫檔失敗僅記單行除錯且面板照常', OPTIONS, async ($, on) => {
  const { w, writes } = fixture(on, () => ({ ...ok(''), exitCode: 1, stderr: 'example failure\nextra line' }))
  w.rateLimits = [{ kind: 'five_hour', percentUsed: 15 }]
  await start($)
  await w.clock.settle()
  expect(writes()).toHaveLength(1)
  expect(w.logs).toHaveLength(1)
  expect(w.logs[0]).toMatch(/^agent-monitor 警告[^\r\n]*example failure[^\r\n]*$/)
  const ui = await $.ui.mount(pane())
  expect(renderText(await ui.drawn(), 60).join('\n')).toContain('Claude 5h')
  await ui.unmount()
})
