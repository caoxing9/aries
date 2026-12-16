// Follow-ups ("待办") domain model mirroring `crates/aries-service/src/todo.rs`.

export type TodoStatus =
  | 'proposed'
  | 'scheduled'
  | 'checking'
  | 'executing'
  | 'due'
  | 'done'
  | 'auto_resolved'
  | 'dismissed'
  | 'expired'

export interface TodoPerson {
  name: string
  avatar?: string
  handle?: string
}

export interface TodoOrigin {
  source: string
  label: string
  conversationId?: string
  workspaceId?: string
  automationId?: string
  provider?: string
}

export interface TodoRef {
  kind: string
  repo?: string
  number?: number
  file?: string
  line?: number
  url?: string
  codeSnippet?: string
  badge?: string
}

export interface TodoSchedule {
  remindAt?: number
  quietHours: boolean
  deferCount: number
}

export type TodoCheck =
  | { kind: 'none' }
  | {
      kind: 'plugin'
      pluginId: string
      checkId: string
      params: Record<string, unknown>
      lastCheckedAt?: number
      lastOutcome?: string
      lastMessage?: string
      failCount: number
    }
  | {
      kind: 'mock'
      outcome: 'resolved' | 'still_open' | 'waiting' | string
      message: string
      lastCheckedAt?: number
      lastOutcome?: string
      lastMessage?: string
    }

export type TodoAction =
  | { kind: 'none' }
  | {
      kind: 'plugin_action'
      pluginId: string
      actionId: string
      label: string
      params: Record<string, unknown>
      draftText?: string
      requiresConfirm: boolean
    }
  | {
      kind: 'start_agent'
      label: string
      prompt: string
      cwd?: string
    }
  | {
      kind: 'mock_message'
      label: string
      channel: string
      recipient: string
      draftText: string
      sealLabel?: string
    }

export interface TodoResolution {
  kind: string
  seal: string
  note?: string
  at: number
}

export interface TodoItem {
  schemaVersion: number
  revision?: number
  id: string
  title: string
  summary: string
  status: TodoStatus
  kind: string
  project?: string
  who?: TodoPerson
  origin: TodoOrigin
  ref?: TodoRef
  schedule: TodoSchedule
  check: TodoCheck
  action: TodoAction
  resolution?: TodoResolution
  dedupeKey?: string
  createdAt: number
  updatedAt: number
  dueAt?: number
  completedAt?: number
  expiresAt?: number
}

export interface ActionPreview {
  channel: string
  destination: string
  targetKind?: string
  targetValue?: string
  text: string
}

export interface PreparedAction {
  confirmToken: string
  expectedRevision: number
  preview: ActionPreview
}

export type HorizonBucketKey = 'this_week' | 'next_week' | 'next_month' | 'next_quarter' | 'half_year' | 'next_year'

export interface HorizonBucketDef {
  key: HorizonBucketKey
  name: string
  far: boolean
}
