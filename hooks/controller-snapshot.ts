import type { Action, AgentRun, Pending, QuotaRow, RecentRun, SessionInfo, StatusInfo } from '../types'
import type { Config } from './config'
import { channelLabel } from './logic'

export const CONTROLLER_SNAPSHOT_MAX_BYTES = 65_536
const INBOX_LIMIT = 50
const TOOL_LIMIT = 50
const AGENT_LIMIT = 30
const RECENT_LIMIT = 10
const LABEL_LIMIT = 80
const CONTROL = /\p{Cc}/u

export type ControllerState = {
  status: 'busy' | 'waiting' | 'idle'
  sinceAt: number | null
  waitingFor: string | null
}

type SnapshotInput = {
  id: string
  now: number
  state: ControllerState | null
  pending: readonly Pending[]
  lastReplyAt: number | null
  actions: readonly Action[]
  agents: readonly AgentRun[]
  recent: readonly RecentRun[]
  session: SessionInfo
  status: StatusInfo
  quotas: readonly QuotaRow[]
}

const iso = (at: number): string => new Date(at).toISOString()
const optionalIso = (at: number | null): string | null => at === null ? null : iso(at)
const quotaResetIso = (reset: string | undefined): string | null => {
  if (typeof reset !== 'string') return null
  // A timestamp with no offset does not identify an instant.
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(reset)) return null
  const at = Date.parse(reset)
  return Number.isFinite(at) ? iso(at) : null
}
const textLabel = (value: string): string =>
  [...value.replace(/\p{Cc}/gu, '')].slice(0, LABEL_LIMIT).join('')

// RUNNING labels can contain the fallback Bash command or a dispatch argument.
const recentLabel = (label: string): string =>
  label.startsWith('Bash "') || label === 'dispatch' || label.startsWith('dispatch -> ') ? 'Bash' : textLabel(label)

export const buildControllerSnapshot = (input: SnapshotInput, cfg: Config) => ({
  snapshot_version: 1 as const,
  session_id: input.id,
  snapshot_at: iso(input.now),
  state: input.state === null ? null : {
    status: input.state.status,
    since_at: optionalIso(input.state.sinceAt),
    waiting_for: input.state.status === 'waiting' ? input.state.waitingFor : null,
  },
  inbox: [...input.pending].sort((a, b) => a.at - b.at).slice(0, INBOX_LIMIT).map(p => ({
    channel: textLabel(channelLabel(cfg, p.server, p.chatId)),
    received_at: iso(p.at),
  })),
  last_reply_at: optionalIso(input.lastReplyAt),
  tools: [...input.actions].sort((a, b) => a.startedAt - b.startedAt).slice(0, TOOL_LIMIT).map(a => ({
    id: a.id, name: a.tool, started_at: iso(a.startedAt),
  })),
  subagents: input.agents
    .filter(a => a.isBackground
      ? !a.isRecorded && (a.status === 'running' || a.status === 'remote')
      : a.endedAt === null)
    .sort((a, b) => a.startedAt - b.startedAt).slice(0, AGENT_LIMIT).map(a => ({
      id: a.id, label: textLabel(a.description), started_at: iso(a.startedAt),
      background: a.isBackground, state: a.isBackground ? a.status : 'running',
    })),
  recent: [...input.recent].sort((a, b) => b.endedAt - a.endedAt).slice(0, RECENT_LIMIT).map(r => ({
    id: r.id, label: recentLabel(r.label), state: r.status,
    started_at: iso(r.startedAt), ended_at: iso(r.endedAt),
  })),
  session: {
    started_at: optionalIso(input.session.startedAt),
    last_compacted_at: optionalIso(input.session.compactAt),
    model: input.status.model,
    permission_mode: input.status.permissionMode,
    compaction_count: input.session.compactCount,
  },
  claude_quotas: input.quotas.flatMap(q => q.kind === undefined || q.usedPercent === null || q.fetchedAt === null
    ? []
    : [{
        window: q.kind, used_percent: q.usedPercent,
        resets_at: quotaResetIso(q.resetTime), fetched_at: iso(q.fetchedAt),
      }]),
})

export const controllerSnapshotBytes = (payload: string): number =>
  new TextEncoder().encode(payload).length + 1 // SNAPSHOT_SCRIPT appends a newline.

type Check = (value: unknown) => boolean
const string = (value: unknown): value is string => typeof value === 'string'
const label: Check = value => string(value) && !CONTROL.test(value) && [...value].length <= LABEL_LIMIT
const time: Check = value => {
  if (!string(value)) return false
  const match = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/.exec(value)
  const parsed = new Date(value)
  return match !== null && Number.isFinite(parsed.getTime()) && parsed.toISOString().split('.')[0] === match[1]
}

const nullable = (check: Check): Check => value => value === null || check(value)
const oneOf = (...values: string[]): Check => value => string(value) && values.includes(value)
const list = (check: Check, max = Infinity): Check => value =>
  Array.isArray(value) && value.length <= max && [...value].every(check)
const record = (fields: Record<string, Check>): Check => value => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return Object.keys(row).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, check]) => Object.hasOwn(row, key) && check(row[key]))
}

const stateFields = record({
  status: oneOf('busy', 'waiting', 'idle'), since_at: nullable(time), waiting_for: nullable(string),
})
const state: Check = value => {
  if (!stateFields(value)) return false
  const row = value as { status: string; waiting_for: string | null }
  return row.status === 'waiting' || row.waiting_for === null
}

const snapshotFields = record({
  snapshot_version: value => value === 1,
  session_id: string,
  snapshot_at: time,
  state: nullable(state),
  inbox: list(record({ channel: nullable(label), received_at: time }), INBOX_LIMIT),
  last_reply_at: nullable(time),
  tools: list(record({ id: string, name: string, started_at: time }), TOOL_LIMIT),
  subagents: list(record({
    id: string, label, started_at: time, background: value => typeof value === 'boolean', state: nullable(string),
  }), AGENT_LIMIT),
  recent: list(record({
    id: string, label, state: oneOf('done', 'failed', 'cancelled'), started_at: time, ended_at: time,
  }), RECENT_LIMIT),
  session: record({
    started_at: nullable(time), last_compacted_at: nullable(time), model: nullable(string),
    permission_mode: nullable(string), compaction_count: nullable(Number.isInteger),
  }),
  claude_quotas: list(record({ window: string, used_percent: Number.isFinite, resets_at: nullable(time), fetched_at: time })),
})

export const isControllerSnapshot = (value: unknown): boolean =>
  snapshotFields(value) && controllerSnapshotBytes(JSON.stringify(value)) <= CONTROLLER_SNAPSHOT_MAX_BYTES
