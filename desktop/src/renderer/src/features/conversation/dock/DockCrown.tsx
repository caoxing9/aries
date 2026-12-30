import { ChevronDown, ChevronUp, ListTodo } from 'lucide-react'
import { tf } from '@/i18n'
import type { Agent } from '@aries/core/model'
import { toggleStepsDock } from './store'
import type { CommandDockModel } from './useCommandDockModel'

export function DockCrown({ agent, model, stepsOpen }: { agent: Agent; model: CommandDockModel; stepsOpen: boolean }) {
  const { todos } = model
  if (!todos) return null

  const doneTodos = todos.filter((l) => l.done).length
  const activeTodoText = todos.find((l) => l.doing)?.doing ?? todos.find((l) => !l.done)?.text ?? ''

  return (
    <div
      data-testid="command-dock-crown"
      className="flex min-h-9 items-center gap-2 border-b border-border/75 bg-secondary/45 pr-2.5 pl-3 text-sm"
    >
      <button
        type="button"
        data-testid="command-dock-steps"
        aria-expanded={stepsOpen}
        onClick={() => toggleStepsDock(agent.id)}
        className="flex h-9 min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-muted-foreground outline-none"
      >
        <ListTodo className="size-(--icon-sm) shrink-0 text-primary" />
        <span className="shrink-0 font-medium text-foreground/85">
          {tf('Tasks · {}/{} done', doneTodos, todos.length)}
        </span>
        {activeTodoText && <span className="min-w-0 flex-1 truncate text-(--fg-faint)">{activeTodoText}</span>}
        {stepsOpen ? (
          <ChevronDown className="ml-auto size-(--icon-sm) shrink-0 text-(--fg-faint)" />
        ) : (
          <ChevronUp className="ml-auto size-(--icon-sm) shrink-0 text-(--fg-faint)" />
        )}
      </button>
    </div>
  )
}
