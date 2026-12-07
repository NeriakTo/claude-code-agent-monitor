import { expect, test } from 'claude-code/testing'
import { parseConfig } from '../hooks/config'
import { buildControllerSnapshot, isControllerSnapshot } from '../hooks/controller-snapshot'
import { ok, start, T0, world } from './kit'

const CHAT = 'example-channel-id-1234'
const ID = 'example-dialogue'
const iso = (at = T0) => new Date(at).toISOString()

test('主控快照清理標籤並限制各清單與 UTF-8 大小', { options: { controllerSnapshotPath: '/example/controller.json' } }, async ($, on) => {
  const label = '\u0000\n\u0085' + '🐾'.repeat(81)
  const rows = Array.from({ length: 53 }, (_, i) => ({ id: 'row-' + i, startedAt: T0 + i }))
  const snapshot = buildControllerSnapshot({
    id: ID, now: T0, state: null,
    pending: rows.map(row => ({ key: row.id, server: 'example', chatId: CHAT, at: row.startedAt, isAlerted: false })).reverse(),
    lastReplyAt: T0, actions: rows.map(row => ({ ...row, tool: 'Read', label })).reverse(),
    agents: [
      ...rows.map(row => ({ ...row, description: label, endedAt: null, isBackground: false, agentId: null, status: null })).reverse(),
      { id: 'earlier-finished', startedAt: T0 - 1, description: label, endedAt: T0, isBackground: false, agentId: null, status: null },
      { id: 'already-recorded', startedAt: T0 - 2, description: label, endedAt: T0, isBackground: true, agentId: null, status: 'running', isRecorded: true },
      { id: 'earlier-remote', startedAt: T0 - 3, description: label, endedAt: T0, isBackground: true, agentId: null, status: 'remote' },
    ],
    recent: rows.map(row => ({ ...row, label, endedAt: row.startedAt + 1_000, status: 'done' })),
    session: { startedAt: T0, wakeAt: null, wakeText: '', compactAt: null, compactCount: 0 },
    status: { model: null, permissionMode: null }, quotas: [],
  }, parseConfig({ channelNames: CHAT + '=' + label.replace('\n', '') }))
  expect(snapshot.inbox).toHaveLength(50)
  expect(snapshot.inbox[0]).toEqual({ channel: 'example #' + '🐾'.repeat(71), received_at: iso() })
  expect(snapshot.tools.map(row => row.id)).toEqual(rows.slice(0, 50).map(row => row.id))
  expect(snapshot.subagents).toHaveLength(30)
  expect(snapshot.subagents[0]).toMatchObject({ id: 'earlier-remote', state: 'remote', background: true, label: '🐾'.repeat(80) })
  expect(snapshot.subagents[1]).toMatchObject({ id: 'row-0', state: 'running', background: false })
  expect(snapshot.recent.map(row => row.id)).toEqual(rows.slice(-10).reverse().map(row => row.id))
  expect(snapshot.recent[0]?.label).toBe('🐾'.repeat(80))
  expect(isControllerSnapshot(snapshot)).toBe(true)
  expect(new TextEncoder().encode(JSON.stringify(snapshot) + '\n').length).toBeLessThanOrEqual(65_536)
  expect(isControllerSnapshot({ ...snapshot, snapshot_at: '2026-10-05T04:00:00+00:00' })).toBe(false)
  expect(isControllerSnapshot({ ...snapshot, snapshot_at: '2026-02-30T04:00:00Z' })).toBe(false)
  expect(isControllerSnapshot({ ...snapshot, tools: [...snapshot.tools, snapshot.tools[0]] })).toBe(false)
  expect(isControllerSnapshot({ ...snapshot, last_reply_at: 0 })).toBe(false)
  expect(isControllerSnapshot({ ...snapshot, state: { status: 'busy', since_at: null, waiting_for: 'sample' } })).toBe(false)

  const w = world(on, () => ok(''))
  on('session.id', () => ({ value: ID }))
  await start($)
  await w.clock.settle()
  expect(isControllerSnapshot(JSON.parse(w.runs[0]?.[5] ?? 'null'))).toBe(true)
})
