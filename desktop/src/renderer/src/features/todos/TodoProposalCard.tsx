// Compact inline follow-up proposal strip rendered in the conversation timeline
// when Aries's `aries_todo` MCP proposes a follow-up, allowing 1-click accept ("好") or dismiss ("不用").

import { Check, Sparkles, X } from 'lucide-react'
import { useEffect } from 'react'
import { showPage } from '@/store/app'
import { formatShortDate } from './lib'
import { playTodoSound } from './sound'
import { acceptTodo, dismissTodo, ensureTodoSubscription, useTodos } from './store'

export function TodoProposalCard({
  todoId,
  fallbackTitle,
  fallbackSummary,
}: {
  todoId: string
  fallbackTitle?: string
  fallbackSummary?: string
}) {
  const enabled = useTodos((s) => s.enabled)
  const item = useTodos((s) => s.items.find((it) => it.id === todoId))

  useEffect(() => {
    ensureTodoSubscription()
  }, [])

  const title = item?.title || fallbackTitle || '后续跟进'
  const sub = item?.ref?.file
    ? `${item.ref.file}${item.ref.line ? `:${item.ref.line}` : ''}`
    : item?.summary || fallbackSummary || ''

  const status = item?.status

  return (
    <div
      className="my-1.5 flex items-center gap-3 rounded-2xl border bg-card px-3.5 py-2.5 shadow-xs"
      style={{ borderColor: 'color-mix(in srgb, var(--primary) 26%, var(--border))' }}
    >
      <span
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-primary"
        style={{ background: 'color-mix(in srgb, var(--primary) 12%, transparent)' }}
      >
        <Sparkles className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium text-foreground">{title}</div>
        {sub && <div className="truncate font-mono text-[11.5px] text-muted-foreground">{sub}</div>}
      </div>

      {!enabled ? (
        <span className="shrink-0 text-[12px] text-muted-foreground">待办已关闭</span>
      ) : !item || status === 'proposed' ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              playTodoSound('stamp')
              void acceptTodo(todoId)
            }}
            className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-3 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            <Check className="size-3" />好
          </button>
          <button
            type="button"
            onClick={() => {
              playTodoSound('tear')
              void dismissTodo(todoId)
            }}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-background px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <X className="size-3" />
            不用
          </button>
        </div>
      ) : status === 'dismissed' ? (
        <span className="shrink-0 text-[12px] text-muted-foreground">已忽略</span>
      ) : (
        <button
          type="button"
          onClick={() => showPage('todos')}
          className="shrink-0 rounded-full bg-secondary px-2.5 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          {status === 'scheduled'
            ? `已记下 · ${formatShortDate(item.schedule.remindAt)}`
            : status === 'auto_resolved'
              ? '已自清'
              : status === 'done'
                ? '已完成'
                : '查看待办'}
        </button>
      )}
    </div>
  )
}
