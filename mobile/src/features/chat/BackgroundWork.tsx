// What the agent has going outside its turn, as T3 Code has it on the
// phone: one line at the conversation's end (a terminal or a dashed
// circle, what runs, how long one has run, Stop), and, tapped, a sheet
// with each piece (its command, Open sub-agent, Stop). Not a mark of its
// own by the composer.

import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { type BackgroundItem, backgroundWork, type Subagent, type WorkPiece } from '@aries/core/conversation'
import { type Agent, isRunning, supervisedWorkersOf } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { runTime } from '@aries/core/text'
import { Icon } from '@/components/Icon'
import { session, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { stopBackground, useChat } from './store'

const NO_SUBS: Subagent[] = []
const NO_WORK: BackgroundItem[] = []

/** When the phone first saw each piece of background work: how long it has run, when the service does not say. */
const firstSeen = new Map<string, number>()

/** The agent's work outside its turn, worded in the app's language; `null` when there is none. */
function useWork(agentId: string) {
  useZh()
  const subs = useChat((s) => s.subagents[agentId] ?? NO_SUBS)
  const background = useChat((s) => s.background[agentId] ?? NO_WORK)
  const work = useMemo(() => backgroundWork(background, subs), [background, subs])
  const now = Date.now()
  for (const p of work?.pieces ?? []) if (!firstSeen.has(p.id)) firstSeen.set(p.id, now)
  return work
}

function stopAll(agentId: string, pieces: WorkPiece[]): void {
  for (const p of pieces) if (p.stopToken) stopBackground(agentId, p.id, p.stopToken)
}

/** The line at the conversation's end; tapped, the sheet. Also shows live Aries-orchestrated workers. */
export function BackgroundWorkLine({ agent }: { agent: Agent }) {
  const work = useWork(agent.id)
  const agents = useApp((s) => s.agents)
  const activeWorkers = useMemo(
    () => supervisedWorkersOf(agents, agent.id).filter((w) => isRunning(w) || w.pending.length > 0),
    [agents, agent.id],
  )
  const only = work?.pieces.length === 1 ? work.pieces[0] : undefined
  const ticking = !!only || activeWorkers.length > 0
  const [, tick] = useState(0)
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  if (!work && activeWorkers.length === 0) return null
  const commandsOnly = work ? work.pieces.every((p) => p.kind === 'command') : false
  const schedulesOnly = work ? work.pieces.every((p) => p.kind === 'schedule') : false
  const stoppable = work ? work.pieces.some((p) => p.stopToken) : false
  const secs = only ? Math.max(1, Math.floor((Date.now() - (firstSeen.get(only.id) ?? Date.now())) / 1000)) : 0
  return (
    <View className="mt-1 mb-2 gap-1.5">
      {activeWorkers.map((w) => {
        const started = Date.parse(w.lastUserMessageAt || w.createdAt)
        const wSecs = Number.isFinite(started) ? Math.max(1, Math.floor((Date.now() - started) / 1000)) : 0
        const label = w.lineage?.label || conversationTitle(w)
        return (
          <Pressable
            key={w.id}
            accessibilityLabel={label}
            onPress={() => router.push({ pathname: '/chat/[agentId]', params: { agentId: w.id } })}
            className="flex-row items-center gap-2 rounded-xl border border-border bg-secondary/50 px-3 py-2 active:opacity-60"
          >
            <Icon sf="circle.dashed" md="data-usage" size={14} color="primary" />
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {label}
              </Text>
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {w.pending.length > 0
                  ? t('Waiting approval')
                  : w.lineage?.notifyParent
                    ? t('Auto-delivers to main')
                    : t('Working…')}
              </Text>
            </View>
            {wSecs > 0 && <Text className="text-xs text-faint tabular-nums">{runTime(wSecs)}</Text>}
            {isRunning(w) && (
              <Pressable
                hitSlop={8}
                onPress={() => session()?.stopAgent(w.id)}
                className="rounded-full px-2 py-1 active:bg-accent"
              >
                <Text className="text-xs font-medium text-muted-foreground">{t('Stop')}</Text>
              </Pressable>
            )}
          </Pressable>
        )
      })}
      {work && (
        <Pressable
          accessibilityLabel={work.title}
          onPress={() => router.push({ pathname: '/background', params: { agentId: agent.id } })}
          className="flex-row items-center gap-2 rounded-xl py-1.5 active:opacity-60"
        >
          <Icon
            sf={commandsOnly ? 'terminal' : schedulesOnly ? 'clock' : 'circle.dashed'}
            md={commandsOnly ? 'terminal' : schedulesOnly ? 'schedule' : 'data-usage'}
            size={14}
            color="muted-foreground"
          />
          <Text className="shrink text-sm text-muted-foreground" numberOfLines={1}>
            {work.title}
          </Text>
          <View className="flex-1" />
          {!!only && <Text className="text-xs text-faint tabular-nums">{runTime(secs)}</Text>}
          {stoppable && (
            <Pressable
              hitSlop={8}
              onPress={() => stopAll(agent.id, work.pieces)}
              className="rounded-full px-2 py-1 active:bg-accent"
            >
              <Text className="text-xs font-medium text-muted-foreground">{t('Stop')}</Text>
            </Pressable>
          )}
        </Pressable>
      )}
    </View>
  )
}

/** The sheet: each piece of the work, its command, Open sub-agent and Stop. */
export function BackgroundWorkSheet({ agentId }: { agentId: string }) {
  const work = useWork(agentId)
  if (!work) {
    return (
      <View className="flex-1 items-center bg-background pt-10">
        <Text className="text-sm text-muted-foreground">{t('Nothing running in the background')}</Text>
      </View>
    )
  }
  return (
    <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-6 px-5 pt-6 pb-10">
      {work.pieces.map((p) => (
        <View key={p.id} className="gap-2">
          <View className="flex-row items-baseline gap-3">
            <Text className="flex-1 text-[15px] font-semibold text-foreground" numberOfLines={2}>
              {p.label && p.label !== p.command
                ? p.label
                : p.kind === 'schedule'
                  ? t('Schedule')
                  : p.kind === 'command'
                    ? t('Command')
                    : t('Sub-agent')}
            </Text>
            <Text className="text-xs text-muted-foreground">
              {p.kind === 'schedule' ? t('Scheduled') : t('Running')}
            </Text>
          </View>
          {!!p.command && (
            <Text
              selectable
              className="rounded-xl border border-border bg-secondary px-3 py-2 font-mono text-[13px] text-foreground"
            >
              {p.command}
            </Text>
          )}
          {!!p.detail && <Text className="text-xs text-muted-foreground">{p.detail}</Text>}
          <View className="flex-row gap-2">
            {p.kind === 'subagent' && (
              <Pressable
                onPress={() => router.replace({ pathname: '/subagent', params: { parentId: agentId, id: p.id } })}
                className="h-9 items-center justify-center rounded-full border border-border px-4 active:bg-accent"
              >
                <Text className="text-sm text-foreground">{t('Open sub-agent')}</Text>
              </Pressable>
            )}
            {!!p.stopToken && (
              <Pressable
                onPress={() => stopBackground(agentId, p.id, p.stopToken!)}
                className="h-9 items-center justify-center rounded-full border border-border px-4 active:bg-accent"
              >
                <Text className="text-sm text-destructive">{t('Stop')}</Text>
              </Pressable>
            )}
          </View>
        </View>
      ))}
    </ScrollView>
  )
}
