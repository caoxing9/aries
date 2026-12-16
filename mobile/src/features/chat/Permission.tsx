// The first thing the agent waits on you for, over the composer: a
// question form, a plan to approve, or a tool to allow (the Mac app's
// agent/PermissionCard.tsx).

import * as Haptics from '@/lib/haptics'
import { useEffect, useState } from 'react'
import { Linking, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { diffEntriesOf } from '@aries/core/diff'
import { AUTO_RESOLVE_SHOWN_MS, autoResolveSecondsLeft, type Permission, questionsOf } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { subscribeTick } from '@/features/orchestration/activity'
import { session, useAppActive } from '@/lib/app'
import { t, tf } from '@/lib/i18n'

function answer(
  agentId: string,
  permission: Permission,
  allow: boolean,
  options: { actionId?: string; updatedInput?: Record<string, unknown> } = {},
) {
  void Haptics.impactAsync(allow ? Haptics.ImpactFeedbackStyle.Medium : Haptics.ImpactFeedbackStyle.Light)
  session()?.answerPermission(agentId, permission.id, allow, options)
}

function Button({
  label,
  primary,
  onPress,
  disabled,
}: {
  label: string
  primary?: boolean
  onPress: () => void
  disabled?: boolean
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      className={`h-10 flex-1 items-center justify-center rounded-full px-4 ${primary ? 'bg-primary' : 'bg-secondary'} ${disabled ? 'opacity-40' : 'active:opacity-75'}`}
    >
      <Text
        className={`text-sm font-semibold ${primary ? 'text-primary-foreground' : 'text-foreground'}`}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  )
}

function Card({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <View className="mx-3 mb-2 gap-3 rounded-2xl border border-border bg-card p-3.5 shadow-sm">
      <View className="flex-row items-center gap-2">
        {icon}
        <Text className="flex-1 text-sm font-semibold text-foreground" numberOfLines={2}>
          {title}
        </Text>
      </View>
      {children}
    </View>
  )
}

function Actions({ agentId, permission }: { agentId: string; permission: Permission }) {
  if (!permission.actions.length)
    return (
      <View className="flex-row gap-2">
        <Button label={t('Deny')} onPress={() => answer(agentId, permission, false)} />
        <Button primary label={t('Allow')} onPress={() => answer(agentId, permission, true)} />
      </View>
    )
  const primary = permission.actions.findIndex((a) => a.allow)
  return (
    <View className="flex-row flex-wrap gap-2">
      {permission.actions.map((action, i) => (
        <Button
          key={`${action.id}-${i}`}
          primary={i === primary}
          label={action.label ? t(action.label) : action.id}
          onPress={() => answer(agentId, permission, action.allow, { actionId: action.id || undefined })}
        />
      ))}
    </View>
  )
}

/**
 * Leaf countdown shown only during a question's final 60 s (`AUTO_RESOLVE_SHOWN_MS`).
 * Uses a single wake timer before the window and the shared 1 s ticker inside it
 * (stopping once expired or backgrounded) so the surrounding Questions form never re-renders.
 */
function AutoResolveCountdown({ permission }: { permission: Permission }) {
  const autoResolveAt = permission.autoResolveAt
  const active = useAppActive()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (autoResolveAt === undefined || !active) return
    let unsubTick: (() => void) | undefined
    let wakeTimer: ReturnType<typeof setTimeout> | undefined

    const startTicking = () => {
      const current = Date.now()
      setNow(current)
      if (current >= autoResolveAt) return
      unsubTick = subscribeTick(() => {
        const tNow = Date.now()
        setNow(tNow)
        if (tNow >= autoResolveAt) {
          unsubTick?.()
          unsubTick = undefined
        }
      })
    }

    const current = Date.now()
    const msUntilWindow = autoResolveAt - AUTO_RESOLVE_SHOWN_MS - current
    if (msUntilWindow > 0) {
      setNow(current)
      wakeTimer = setTimeout(startTicking, msUntilWindow)
    } else {
      startTicking()
    }

    return () => {
      if (wakeTimer !== undefined) clearTimeout(wakeTimer)
      unsubTick?.()
    }
  }, [autoResolveAt, active])

  const left = autoResolveSecondsLeft(permission, now)
  if (left === undefined) return null
  return (
    <Text className="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
      {tf('Continues without an answer in {}s', left)}
    </Text>
  )
}

function Questions({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input) ?? []
  const [chosen, setChosen] = useState<string[][]>(() =>
    questions.map((q) => {
      if (!q.options.length || q.defaultValue === undefined) return []
      const labels = new Set(q.options.map((o) => o.label))
      const raw = Array.isArray(q.defaultValue) ? q.defaultValue : [q.defaultValue]
      return raw.filter((v) => labels.has(v))
    }),
  )
  const [other, setOther] = useState<string[]>(() =>
    questions.map((q) => {
      if (q.defaultValue === undefined || Array.isArray(q.defaultValue)) return ''
      if (q.options.some((o) => o.label === q.defaultValue)) return ''
      return q.defaultValue
    }),
  )
  const answered = questions.every((q, i) => q.required === false || chosen[i].length > 0 || other[i].trim())
  const touch = () => session()?.snoozePermission(agentId, permission.id)
  const pick = (q: number, label: string, multi: boolean) => {
    void Haptics.selectionAsync()
    touch()
    setChosen((c) =>
      c.map((list, i) =>
        i !== q ? list : multi ? (list.includes(label) ? list.filter((l) => l !== label) : [...list, label]) : [label],
      ),
    )
    if (!multi) setOther((o) => o.map((v, i) => (i === q ? '' : v)))
  }
  const submit = () => {
    const answers: Record<string, string> = {}
    const values: Record<string, string | string[]> = {}
    questions.forEach((q, i) => {
      const typed = other[i].trim()
      const key = q.id ?? q.header
      if (q.multi) {
        const picked = typed ? [...chosen[i], typed] : chosen[i]
        answers[q.header] = picked.join(', ')
        values[key] = picked
      } else {
        const val = typed || chosen[i][0] || ''
        answers[q.header] = val
        values[key] = val
      }
    })
    answer(agentId, permission, true, { updatedInput: { ...permission.input, answers, values } })
  }
  return (
    <Card
      icon={<Icon sf="questionmark.circle" md="help-outline" size={16} color="primary" />}
      title={t(permission.title)}
    >
      <ScrollView style={{ maxHeight: 360 }} contentContainerClassName="gap-4" keyboardShouldPersistTaps="handled">
        {questions.map((q, qi) => (
          <View key={qi} className="gap-2">
            {!!q.header && q.header !== q.question && (
              <Text className="text-xs font-medium text-muted-foreground">{q.header}</Text>
            )}
            <Text className="text-sm leading-5 text-foreground">{q.question}</Text>
            {q.options.map((o) => {
              const on = chosen[qi].includes(o.label)
              return (
                <Pressable
                  key={o.label}
                  onPress={() => pick(qi, o.label, q.multi)}
                  className={`flex-row items-start gap-3 rounded-xl border px-3 py-2.5 ${on ? 'border-primary bg-primary/10' : 'border-border'}`}
                >
                  <View
                    className={`mt-0.5 size-4 items-center justify-center border ${q.multi ? 'rounded-[4px]' : 'rounded-full'} ${on ? 'border-primary bg-primary' : 'border-faint'}`}
                  >
                    {on &&
                      (q.multi ? (
                        <Icon sf="checkmark" md="check" size={10} color="primary-foreground" weight="semibold" />
                      ) : (
                        <View className="size-1.5 rounded-full bg-primary-foreground" />
                      ))}
                  </View>
                  <View className="flex-1 gap-0.5">
                    <Text className="text-sm font-medium text-foreground">
                      {o.label === 'Yes' || o.label === 'No' ? t(o.label) : o.label}
                    </Text>
                    {!!o.description && (
                      <Text className="text-xs leading-[18px] text-muted-foreground">{o.description}</Text>
                    )}
                  </View>
                </Pressable>
              )
            })}
            {(q.options.length === 0 || q.allowOther !== false) && (
              <TextInput
                value={other[qi]}
                onFocus={touch}
                onChangeText={(v) => {
                  setOther((list) => list.map((x, i) => (i === qi ? v : x)))
                  if (!q.multi && v.trim()) setChosen((c) => c.map((list, i) => (i === qi ? [] : list)))
                }}
                placeholder={q.options.length ? t('Other…') : t('Your answer')}
                placeholderTextColorClassName="accent-faint"
                className="rounded-xl border border-border px-3 py-2.5 text-sm text-foreground"
              />
            )}
          </View>
        ))}
      </ScrollView>
      {/* One the agent can go on without counts down in its last minute; starting on an answer stops that. */}
      <AutoResolveCountdown permission={permission} />
      <View className="flex-row gap-2">
        <Button label={t('Dismiss')} onPress={() => answer(agentId, permission, false)} />
        <Button primary label={t('Submit')} disabled={!answered} onPress={submit} />
      </View>
    </Card>
  )
}

const MAX_PREVIEW_CHARS = 12_000
const clipPreview = (s: string) => (s.length <= MAX_PREVIEW_CHARS ? s : `${s.slice(0, MAX_PREVIEW_CHARS)}\n…`)
const detailStr = (d: Record<string, unknown>, key: string): string | undefined =>
  typeof d[key] === 'string' && d[key] ? (d[key] as string) : undefined

function hasRichDetail(permission: Permission): boolean {
  const d = permission.detail
  if (!d) return false
  switch (permission.detailType) {
    case 'shell':
      return !!detailStr(d, 'command')
    case 'edit':
    case 'write':
      return (
        !!detailStr(d, 'filePath') ||
        !!detailStr(d, 'unifiedDiff') ||
        !!detailStr(d, 'content') ||
        diffEntriesOf(d).length > 0
      )
    case 'read':
      return !!detailStr(d, 'filePath')
    case 'fetch':
      return !!detailStr(d, 'url')
    case 'search':
      return !!detailStr(d, 'query')
    default:
      return false
  }
}

function PermissionPreview({ permission }: { permission: Permission }) {
  const d = permission.detail
  if (!d) return null
  switch (permission.detailType) {
    case 'shell': {
      const cmd = detailStr(d, 'command')
      const cwd = detailStr(d, 'cwd')
      if (!cmd) return null
      return (
        <View className="gap-1.5">
          {!!cwd && (
            <View className="flex-row items-center gap-1.5">
              <Icon sf="terminal" md="terminal" size={12} color="muted-foreground" />
              <Text selectable className="flex-1 font-mono text-xs text-muted-foreground" numberOfLines={1}>
                {cwd}
              </Text>
            </View>
          )}
          <View className="overflow-hidden rounded-xl border border-border bg-secondary">
            <ScrollView style={{ maxHeight: 160 }}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text selectable className="px-3 py-2 font-mono text-xs leading-[18px] text-foreground">
                  {clipPreview(`$ ${cmd}`)}
                </Text>
              </ScrollView>
            </ScrollView>
          </View>
        </View>
      )
    }
    case 'edit':
    case 'write': {
      const path = detailStr(d, 'filePath')
      const diffLines = permission.detailType === 'edit' || detailStr(d, 'unifiedDiff') ? diffEntriesOf(d) : []
      const content = permission.detailType === 'write' ? detailStr(d, 'content') : undefined
      if (!path && !diffLines.length && !content) return null
      const added = typeof d.addedLines === 'number' ? d.addedLines : 0
      const removed = typeof d.removedLines === 'number' ? d.removedLines : 0
      let chars = 0
      const shown = []
      let cut = false
      for (const line of diffLines) {
        chars += line.text.length
        if (chars > MAX_PREVIEW_CHARS) {
          cut = true
          break
        }
        shown.push(line)
      }
      return (
        <View className="gap-1.5">
          {!!path && (
            <View className="flex-row items-center gap-1.5">
              <Icon
                sf={permission.detailType === 'write' ? 'doc.text' : 'pencil'}
                md={permission.detailType === 'write' ? 'description' : 'edit'}
                size={12}
                color="muted-foreground"
              />
              <Text selectable className="flex-1 font-mono text-xs text-foreground" numberOfLines={2}>
                {path}
              </Text>
              {(added > 0 || removed > 0) && (
                <View className="flex-row items-center gap-1">
                  {added > 0 && <Text className="font-mono text-[11px] font-medium text-success">+{added}</Text>}
                  {removed > 0 && (
                    <Text className="font-mono text-[11px] font-medium text-destructive">-{removed}</Text>
                  )}
                </View>
              )}
            </View>
          )}
          {shown.length > 0 ? (
            <View className="overflow-hidden rounded-xl border border-border bg-secondary">
              <ScrollView style={{ maxHeight: 220 }}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <View className="py-1">
                    {shown.map((line, i) => (
                      <Text
                        key={i}
                        selectable
                        className={`px-3 font-mono text-xs leading-[18px] ${
                          line.kind === 'add'
                            ? 'bg-success/10 text-success'
                            : line.kind === 'del'
                              ? 'bg-destructive/10 text-destructive'
                              : line.kind === 'hunk' || line.kind === 'meta'
                                ? 'text-muted-foreground'
                                : 'text-foreground'
                        }`}
                      >
                        {line.text || ' '}
                      </Text>
                    ))}
                    {cut && <Text className="px-3 font-mono text-xs leading-[18px] text-muted-foreground">…</Text>}
                  </View>
                </ScrollView>
              </ScrollView>
            </View>
          ) : content ? (
            <View className="overflow-hidden rounded-xl border border-border bg-secondary">
              <ScrollView style={{ maxHeight: 220 }}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <Text selectable className="px-3 py-2 font-mono text-xs leading-[18px] text-foreground">
                    {clipPreview(content)}
                  </Text>
                </ScrollView>
              </ScrollView>
            </View>
          ) : null}
        </View>
      )
    }
    case 'read':
    case 'fetch':
    case 'search': {
      const value =
        permission.detailType === 'read'
          ? detailStr(d, 'filePath')
          : permission.detailType === 'fetch'
            ? detailStr(d, 'url')
            : detailStr(d, 'query')
      if (!value) return null
      return (
        <View className="rounded-xl bg-secondary px-3 py-2">
          <Text selectable className="font-mono text-xs leading-[18px] text-foreground" numberOfLines={4}>
            {value}
          </Text>
        </View>
      )
    }
    default:
      return null
  }
}

export function PermissionCard({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input)
  if (questions?.length && (permission.kind === 'question' || permission.actions.length === 0)) {
    return <Questions key={permission.id} agentId={agentId} permission={permission} />
  }
  const urlTarget =
    permission.kind === 'url' && typeof permission.input?.url === 'string' && permission.input.url.trim()
      ? permission.input.url.trim()
      : null
  if (urlTarget) {
    return (
      <Card
        icon={<Icon sf="arrow.up.right.square" md="open-in-new" size={16} color="primary" />}
        title={t(permission.title)}
      >
        {!!permission.description && (
          <Text selectable className="text-sm leading-5 text-foreground">
            {permission.description}
          </Text>
        )}
        <View className="flex-row items-center gap-2 rounded-xl border border-border bg-secondary px-3 py-2">
          <Icon sf="globe" md="language" size={14} color="muted-foreground" />
          <Text selectable className="flex-1 font-mono text-xs text-muted-foreground" numberOfLines={1}>
            {urlTarget}
          </Text>
          <Pressable
            onPress={() => void Linking.openURL(urlTarget)}
            className="h-8 flex-row items-center gap-1 rounded-full bg-background px-3 active:opacity-75"
          >
            <Icon sf="arrow.up.right" md="open-in-new" size={12} color="foreground" />
            <Text className="text-xs font-medium text-foreground">{t('Open link')}</Text>
          </Pressable>
        </View>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const plan = typeof permission.input?.plan === 'string' && permission.input.plan.trim() ? permission.input.plan : null
  if (plan) {
    return (
      <Card icon={<Icon sf="checklist" md="checklist" size={16} color="primary" />} title={t('Plan ready for review')}>
        <ScrollView style={{ maxHeight: 300 }}>
          <Markdown text={plan} />
        </ScrollView>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const isQuestion = permission.kind === 'question'
  const rich = !isQuestion && hasRichDetail(permission)
  return (
    <Card
      icon={
        isQuestion ? (
          <Icon sf="questionmark.circle" md="help-outline" size={16} color="primary" />
        ) : (
          <Icon sf="exclamationmark.triangle" md="warning-amber" size={16} color="warning" />
        )
      }
      title={t(permission.title)}
    >
      {rich ? (
        <PermissionPreview permission={permission} />
      ) : permission.description ? (
        <View className="rounded-xl bg-secondary px-3 py-2">
          <Text selectable className="font-mono text-xs leading-[18px] text-foreground" numberOfLines={8}>
            {permission.description}
          </Text>
        </View>
      ) : null}
      {!!permission.warning && (
        <View className="flex-row items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2">
          <Icon sf="exclamationmark.triangle" md="warning-amber" size={14} color="warning" />
          <Text selectable className="flex-1 text-xs leading-[18px] text-warning">
            {permission.warning}
          </Text>
        </View>
      )}
      <Actions agentId={agentId} permission={permission} />
    </Card>
  )
}
