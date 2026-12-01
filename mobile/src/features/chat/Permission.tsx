// The first thing the agent waits on you for, over the composer: a
// question form, a plan to approve, or a tool to allow (the Mac app's
// agent/PermissionCard.tsx).

import * as Haptics from 'expo-haptics'
import { useState } from 'react'
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { type Permission, questionsOf } from '@sophon/core/model'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { session } from '@/lib/app'
import { t } from '@/lib/i18n'

function answer(agentId: string, permission: Permission, allow: boolean, options: { actionId?: string; updatedInput?: Record<string, unknown> } = {}) {
  void Haptics.impactAsync(allow ? Haptics.ImpactFeedbackStyle.Medium : Haptics.ImpactFeedbackStyle.Light)
  session()?.answerPermission(agentId, permission.id, allow, options)
}

function Button({ label, primary, onPress, disabled }: { label: string; primary?: boolean; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      className={`h-10 flex-1 items-center justify-center rounded-full px-4 ${primary ? 'bg-primary' : 'bg-secondary'} ${disabled ? 'opacity-40' : 'active:opacity-75'}`}
    >
      <Text className={`text-sm font-semibold ${primary ? 'text-primary-foreground' : 'text-foreground'}`} numberOfLines={1}>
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

function Questions({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input) ?? []
  const [chosen, setChosen] = useState<string[][]>(() => questions.map(() => []))
  const [other, setOther] = useState<string[]>(() => questions.map(() => ''))
  const answered = questions.every((_, i) => chosen[i].length > 0 || other[i].trim())
  const pick = (q: number, label: string, multi: boolean) => {
    void Haptics.selectionAsync()
    setChosen((c) => c.map((list, i) => (i !== q ? list : multi ? (list.includes(label) ? list.filter((l) => l !== label) : [...list, label]) : [label])))
    if (!multi) setOther((o) => o.map((v, i) => (i === q ? '' : v)))
  }
  const submit = () => {
    const answers: Record<string, string> = {}
    questions.forEach((q, i) => {
      const typed = other[i].trim()
      answers[q.header] = !typed ? chosen[i].join(', ') : q.multi ? [...chosen[i], typed].join(', ') : typed
    })
    answer(agentId, permission, true, { updatedInput: { ...(permission.input ?? {}), answers } })
  }
  return (
    <Card icon={<Icon sf="questionmark.circle" md="help-outline" size={16} color="primary" />} title={permission.title}>
      <ScrollView style={{ maxHeight: 360 }} contentContainerClassName="gap-4" keyboardShouldPersistTaps="handled">
        {questions.map((q, qi) => (
          <View key={qi} className="gap-2">
            {!!q.header && <Text className="text-xs font-medium text-muted-foreground">{q.header}</Text>}
            <Text className="text-sm leading-5 text-foreground">{q.question}</Text>
            {q.options.map((o) => {
              const on = chosen[qi].includes(o.label)
              return (
                <Pressable
                  key={o.label}
                  onPress={() => pick(qi, o.label, q.multi)}
                  className={`flex-row items-start gap-3 rounded-xl border px-3 py-2.5 ${on ? 'border-primary bg-primary/10' : 'border-border'}`}
                >
                  <View className={`mt-0.5 size-4 items-center justify-center border ${q.multi ? 'rounded-[4px]' : 'rounded-full'} ${on ? 'border-primary bg-primary' : 'border-faint'}`}>
                    {on && (q.multi ? <Icon sf="checkmark" md="check" size={10} color="primary-foreground" weight="semibold" /> : <View className="size-1.5 rounded-full bg-primary-foreground" />)}
                  </View>
                  <View className="flex-1 gap-0.5">
                    <Text className="text-sm font-medium text-foreground">{o.label}</Text>
                    {!!o.description && <Text className="text-xs leading-[18px] text-muted-foreground">{o.description}</Text>}
                  </View>
                </Pressable>
              )
            })}
            <TextInput
              value={other[qi]}
              onChangeText={(v) => setOther((list) => list.map((x, i) => (i === qi ? v : x)))}
              placeholder={q.options.length ? t('Other…') : t('Your answer')}
              placeholderTextColorClassName="accent-faint"
              className="rounded-xl border border-border px-3 py-2.5 text-sm text-foreground"
            />
          </View>
        ))}
      </ScrollView>
      <View className="flex-row gap-2">
        <Button label={t('Dismiss')} onPress={() => answer(agentId, permission, false)} />
        <Button primary label={t('Submit')} disabled={!answered} onPress={submit} />
      </View>
    </Card>
  )
}

export function PermissionCard({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input)
  if (questions?.length && (permission.kind === 'question' || permission.actions.length === 0)) {
    return <Questions key={permission.id} agentId={agentId} permission={permission} />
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
  return (
    <Card icon={<Icon sf="exclamationmark.triangle" md="warning-amber" size={16} color="warning" />} title={permission.title}>
      {!!permission.description && (
        <View className="rounded-xl bg-secondary px-3 py-2">
          <Text selectable className="font-mono text-xs leading-[18px] text-foreground" numberOfLines={8}>
            {permission.description}
          </Text>
        </View>
      )}
      <Actions agentId={agentId} permission={permission} />
    </Card>
  )
}
