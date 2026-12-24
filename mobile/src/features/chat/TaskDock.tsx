// The conversation's single active (incomplete) task list pinned above the
// phone composer: a compact one-line progress bar that expands on tap so the
// checklist never duplicates across turns or scrolls out of reach.

import { memo, useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { activeTodos, type Earlier, type Item, type TodoLine } from '@aries/core/timeline'
import { Icon } from '@/components/Icon'
import { useApp } from '@/lib/app'
import { tf, useZh } from '@/lib/i18n'

/** `activeTodos` once per timeline snapshot: every store commit runs the selector, only a new `items` scans. */
const todosOf = new WeakMap<Item[], TodoLine[] | null>()

function cachedActiveTodos(items: Item[] | undefined, earlier: Earlier | undefined): TodoLine[] | null {
  if (!items) return null
  const hit = todosOf.get(items)
  if (hit !== undefined) return hit
  const todos = activeTodos(items, earlier)
  todosOf.set(items, todos)
  return todos
}

/**
 * Reads the conversation's own active checklist: the todo item's `lines`, the same array
 * until the list itself changes, so a streamed reply never re-renders the dock.
 */
export const TaskDock = memo(function TaskDock({ agentId, running }: { agentId: string; running: boolean }) {
  useZh()
  const todos = useApp((s) => cachedActiveTodos(s.timelines[agentId]?.items, s.timelines[agentId]?.earlier))
  const [open, setOpen] = useState(false)
  useEffect(() => {
    setOpen(false)
  }, [agentId])
  if (!todos) return null
  const done = todos.filter((l) => l.done).length
  const current = todos.find((l) => l.doing)?.doing ?? todos.find((l) => !l.done)?.text ?? ''
  return (
    <View className="mx-3 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
      <Pressable
        onPress={() => setOpen((was) => !was)}
        className="flex-row items-center gap-2 px-3 py-2 active:bg-accent"
      >
        <Icon sf="checklist" md="checklist" size={14} color="primary" />
        <Text className="text-xs font-medium text-foreground">{tf('Tasks · {}/{} done', done, todos.length)}</Text>
        {!!current && (
          <Text className="min-w-0 flex-1 text-xs text-muted-foreground" numberOfLines={1}>
            {current}
          </Text>
        )}
        <Icon
          sf={open ? 'chevron.down' : 'chevron.up'}
          md={open ? 'expand-more' : 'expand-less'}
          size={14}
          color="faint"
        />
      </Pressable>
      {open && (
        <ScrollView className="max-h-44 border-t border-border px-3 py-2" contentContainerClassName="gap-1.5">
          {todos.map((l, i) => (
            <View key={i} className="flex-row items-start gap-2">
              <Icon
                sf={l.done ? 'checkmark.circle.fill' : l.doing ? 'circle.inset.filled' : 'circle'}
                md={l.done ? 'check-circle' : l.doing ? 'radio-button-checked' : 'radio-button-unchecked'}
                size={15}
                color={l.done ? 'success' : l.doing ? 'primary' : 'faint'}
              />
              <Text
                className={`flex-1 text-xs leading-[18px] ${
                  l.done ? 'text-faint line-through' : l.doing ? 'font-semibold text-foreground' : 'text-foreground'
                }`}
              >
                {l.doing && running ? l.doing : l.text}
              </Text>
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  )
})
