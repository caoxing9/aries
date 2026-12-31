import { memo, useEffect, useMemo } from 'react'
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native'
import { applyPick, filterCommands, relativeTo, type Trigger, triggerAt } from '@aries/core/conversation'
import { filterMentionableProviders, mentionableConversations, mentionableRoles } from '@aries/core/mentions'
import { hidden, hint } from '@aries/core/slash'
import { ago } from '@aries/core/time'
import { Icon } from '@/components/Icon'
import { useApp } from '@/lib/app'
import { t } from '@/lib/i18n'
import { loadCommands, pickConversation, pickMention, setDraft, suggestFiles, useChat } from './store'

const MOST = 8
const MIN_FILES = 4
const SUGGEST_DEBOUNCE_MS = 70

interface Props {
  chatKey: string
  caret: number
  onCaret: (at: number) => void
  agentId?: string
  provider: string
  family: string
  cwd?: string
}

export const Suggestions = memo(function Suggestions(props: Props) {
  const text = useChat((s) => {
    const v = s.drafts[props.chatKey] ?? ''
    return v.includes('/') || v.includes('@') ? v : ''
  })
  const trigger = text ? triggerAt(text, props.caret) : null
  if (trigger?.kind === 'slash' && props.agentId)
    return <Commands {...props} agentId={props.agentId} text={text} trigger={trigger} />
  if (trigger?.kind === 'mention') return <Mentions {...props} text={text} trigger={trigger} />
  return null
})

function Panel({ children }: { children: React.ReactNode }) {
  const { height } = useWindowDimensions()
  return (
    <View className="mx-4 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: Math.min(300, height / 3) }}>
        {children}
      </ScrollView>
    </View>
  )
}

const rowClass = (first: boolean) => `gap-0.5 px-3 py-2 active:bg-accent ${first ? '' : 'border-t border-border'}`

function Commands({
  chatKey,
  onCaret,
  agentId,
  family,
  text,
  trigger,
}: Props & { agentId: string; text: string; trigger: Trigger }) {
  const commands = useChat((s) => s.commands[agentId])
  useEffect(() => loadCommands(agentId), [agentId])
  const rows = useMemo(
    () =>
      Array.isArray(commands)
        ? filterCommands(
            commands.filter((c) => !hidden(c.name)),
            trigger.query,
            MOST,
          )
        : [],
    [commands, trigger.query],
  )
  if (!rows.length) return null
  return (
    <Panel>
      {rows.map((c, i) => {
        const h = hint(c.name, family)
        const detail = h ? (c.description ? `${c.description} · ${t(h)}` : t(h)) : c.description
        return (
          <Pressable
            key={c.name}
            onPress={() => {
              const next = applyPick(text, trigger, c.name)
              setDraft(chatKey, next.text, next.caret)
              onCaret(next.caret)
            }}
            className={rowClass(i === 0)}
          >
            <View className="flex-row items-center gap-1.5">
              <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
                {`/${c.name}`}
              </Text>
              {!!c.hint && (
                <Text className="shrink font-mono text-xs text-muted-foreground" numberOfLines={1}>
                  {c.hint}
                </Text>
              )}
            </View>
            {!!detail && (
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {detail}
              </Text>
            )}
          </Pressable>
        )
      })}
    </Panel>
  )
}

function Mentions({
  chatKey,
  onCaret,
  agentId,
  provider,
  cwd,
  text,
  trigger,
}: Props & { text: string; trigger: Trigger }) {
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const providers = useApp((s) => s.providers)
  const found = useChat((s) => s.suggestions)
  const { query, from, to } = trigger
  useEffect(() => {
    if (!cwd) return
    if (query === '') {
      suggestFiles(cwd, query)
      return
    }
    const timer = setTimeout(() => suggestFiles(cwd, query), SUGGEST_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, cwd])

  const conversations = useMemo(() => mentionableConversations(agents, agentId, query), [agents, agentId, query])
  const roles = useMemo(() => mentionableRoles(providers, query), [providers, query])
  const models = useMemo(() => filterMentionableProviders(providers, provider, query), [providers, provider, query])
  const fileLimit = Math.max(MIN_FILES, MOST - conversations.length - models.length - roles.length)
  const files =
    cwd && found?.cwd === cwd
      ? found.entries.slice(0, fileLimit).map((e) => ({
          path: relativeTo(e.path, cwd),
          dir: e.directory,
        }))
      : []
  if (!roles.length && !conversations.length && !models.length && !files.length) return null

  const pickModel = (providerId: string, model?: string) => {
    const insert = `@${providerId}${model ? `:${model}` : ''} `
    setDraft(chatKey, text.slice(0, from) + insert + text.slice(to), from + insert.length)
    onCaret(from + insert.length)
  }

  return (
    <Panel>
      {roles.map(({ role, provider }, i) => (
        <Pressable
          key={role.id}
          onPress={() => pickModel(role.name)}
          accessibilityRole="button"
          accessibilityLabel={'@' + role.name}
          className={`flex-row items-center gap-2 px-3 py-2.5 active:bg-accent${i ? ' border-t border-border' : ''}`}
        >
          <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
            {[role.icon, '@' + role.name].filter(Boolean).join(' ')}
          </Text>
          <Text className="flex-1 text-xs text-muted-foreground" numberOfLines={1}>
            {role.description || provider.label}
          </Text>
        </Pressable>
      ))}
      {conversations.map((a, i) => {
        const workspace = a.workspaceId ? workspaces[a.workspaceId] : undefined
        const place = workspace?.projectName || a.cwd.split('/').filter(Boolean).pop()
        return (
          <Pressable
            key={a.id}
            onPress={() => {
              pickConversation(chatKey, from, to, a.id)
              onCaret(from + 2)
            }}
            accessibilityRole="button"
            accessibilityLabel={`${t('Conversation')}: ${a.title}`}
            className={`flex-row items-center gap-2 px-3 py-2.5 active:bg-accent${i || roles.length ? ' border-t border-border' : ''}`}
          >
            <Icon sf="bubble.left" md="chat-bubble-outline" size={14} color="muted-foreground" />
            <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
              {a.title}
            </Text>
            <Text className="max-w-[45%] text-xs text-muted-foreground" numberOfLines={1}>
              {[place, ago(a.updatedAt)].filter(Boolean).join(' · ')}
            </Text>
          </Pressable>
        )
      })}
      {models.map((m, i) => {
        const first = m.models[0]
        return (
          <Pressable
            key={`model:${m.provider.id}`}
            onPress={() => pickModel(m.provider.id, first?.id)}
            className={rowClass(i === 0 && !roles.length && !conversations.length)}
          >
            <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
              {`@${m.provider.label}`}
            </Text>
            {m.models.length === 1 && (
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {first.label}
              </Text>
            )}
            {m.models.length > 1 && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                className="mt-1"
                contentContainerClassName="flex-row gap-1.5"
              >
                {m.models.slice(0, 6).map((model) => (
                  <Pressable
                    key={model.id}
                    onPress={(e) => {
                      e.stopPropagation()
                      pickModel(m.provider.id, model.id)
                    }}
                    className="rounded-lg bg-secondary px-2 py-1 active:bg-primary/15"
                  >
                    <Text className="text-[11px] font-medium text-foreground">{model.label}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            )}
          </Pressable>
        )
      })}
      {files.map((f, i) => (
        <Pressable
          key={f.path}
          onPress={() => {
            pickMention(chatKey, from, to, f.path, f.dir)
            onCaret(from + 2)
          }}
          className={rowClass(i === 0 && !roles.length && !conversations.length && !models.length)}
        >
          <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
            {f.dir ? `${f.path}/` : f.path}
          </Text>
        </Pressable>
      ))}
    </Panel>
  )
}
