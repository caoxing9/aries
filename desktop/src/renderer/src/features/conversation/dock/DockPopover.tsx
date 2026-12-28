import { ChevronDown, ListTodo } from 'lucide-react'
import { t, tf } from '@/i18n'
import type { TodoLine } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { CalmDot } from './DockProgressRing'
import { closeCommandDock } from './store'

export function DockPopover({ todos }: { todos: TodoLine[] }) {
  const doneCount = todos.filter((l) => l.done).length
  return (
    <div data-testid="command-dock-popover" className="flex max-h-[260px] flex-col border-b border-border/75 bg-card">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/55 px-3 py-2">
        <ListTodo className="size-3.5 text-primary" />
        <span className="text-[12px] font-medium text-foreground">
          {tf('Tasks · {}/{} done', doneCount, todos.length)}
        </span>
        <button
          type="button"
          onClick={closeCommandDock}
          className="ml-auto flex h-5 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-muted-foreground hover:bg-(--hl) hover:text-foreground"
        >
          {t('Show less')}
          <ChevronDown className="size-3" />
        </button>
      </div>
      <div className="scroll-thin flex-1 space-y-0.5 overflow-y-auto p-1.5">
        {todos.map((line, i) => (
          <div
            key={i}
            className={cn(
              'flex min-h-[30px] items-center gap-2.5 rounded-lg px-2.5 text-[12.5px]',
              line.doing && 'bg-(--hl) font-medium text-foreground',
              line.done && 'text-(--fg-faint) line-through',
              !line.doing && !line.done && 'text-foreground/85',
            )}
          >
            <CalmDot tone={line.done ? 'done' : line.doing ? 'active' : 'stopped'} />
            <span className="min-w-0 flex-1 truncate">{line.doing || line.text}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
