import { Stack } from 'expo-router'
import { useEffect, useMemo } from 'react'
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, View } from 'react-native'
import { useStore } from 'zustand'
import type { ServiceClient } from '@aries/core/client'
import {
  compactionAbout,
  compactionOptions,
  compactionValue,
  experimentRows,
  experimentSettings,
  experimentsAbout,
  habitListStore,
  habitModelHint,
  habitSuggestionsAbout,
  suggestionsAbout,
} from '@aries/core/experiments'
import { Icon } from '@/components/Icon'
import { withHostChip } from '@/components/TabStack'
import { ChoiceRow, Row, Section, SwitchRow, type Choice } from '@/features/settings/ui'
import { useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'

export default function Experiments() {
  useZh()
  const client = useActive((s) => s.session?.client)
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerClassName="pt-3 pb-32">
      <Stack.Screen options={{ title: t('Experimental features'), ...withHostChip() }} />
      <Text className="px-8 pb-5 text-sm text-muted-foreground">{t(experimentsAbout)}</Text>
      {client ? (
        <Features client={client} />
      ) : (
        <Text className="px-8 text-muted-foreground">{t('Not connected to the service')}</Text>
      )}
    </ScrollView>
  )
}

function LearnedHabitsSection({ client }: { client: ServiceClient }) {
  const learned = useMemo(() => habitListStore(client), [client])
  useEffect(() => learned.connect(), [learned])
  const habitState = useStore(learned.store)
  const err = habitState.error || habitState.lastError
  return (
    <Section
      title={habitState.habits.length > 0 ? tf('Learned habits ({})', habitState.habits.length) : t('Learned habits')}
    >
      <Row
        title={habitState.analyzing ? t('Analyzing…') : t('Re-analyze')}
        hint={err ? t(err) : undefined}
        onPress={habitState.analyzing ? undefined : learned.analyze}
      >
        {habitState.analyzing ? <ActivityIndicator size="small" /> : null}
      </Row>
      {habitState.habits.length === 0 ? (
        <View className="px-4 py-3.5">
          <Text className="text-sm leading-5 text-muted-foreground">
            {habitState.analyzing
              ? t('Analyzing…')
              : t('No learned habits yet. Keep chatting normally and Aries will pick them up automatically.')}
          </Text>
        </View>
      ) : (
        habitState.habits.map((habit) => (
          <View key={habit.id} className="min-h-[48px] flex-row items-center gap-3 px-4 py-3">
            <Text className="flex-1 text-sm leading-5 text-foreground">{habit.summary}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('Delete habit')}
              hitSlop={8}
              disabled={habitState.busyId === habit.id}
              onPress={() =>
                Alert.alert(t('Delete habit'), habit.summary, [
                  { text: t('Cancel'), style: 'cancel' },
                  { text: t('Delete'), style: 'destructive', onPress: () => learned.remove(habit.id) },
                ])
              }
              className="size-8 items-center justify-center"
            >
              <Icon sf="trash" md="delete-outline" size={16} color="muted-foreground" />
            </Pressable>
          </View>
        ))
      )}
    </Section>
  )
}

function Features({ client }: { client: ServiceClient }) {
  const settings = useMemo(() => experimentSettings(client), [client])
  useEffect(() => settings.connect(), [settings])
  const { values, error, saving } = useStore(settings.store)
  const providers = useApp((s) => s.providers)
  if (error)
    return (
      <Section>
        <Row title={t('Retry')} hint={t(error)} onPress={settings.refresh} />
      </Section>
    )
  if (!values) return <ActivityIndicator />
  const { suggestions, compaction, habits } = experimentRows(providers, values)

  const modelChoices: Choice<string>[] = [{ id: 'auto', label: t('Auto (default)') }]
  for (const g of habits.groups) {
    if (g.models.length > 0) {
      for (const m of g.models) {
        modelChoices.push({ id: `${g.providerId}\0${m.id}`, label: m.label, subtitle: g.providerLabel })
      }
    } else {
      modelChoices.push({ id: `${g.providerId}\0`, label: g.providerLabel })
    }
  }
  const selectedChoiceId = !habits.provider ? 'auto' : `${habits.provider}\0${habits.model ?? ''}`
  if (selectedChoiceId !== 'auto' && !modelChoices.some((c) => c.id === selectedChoiceId)) {
    modelChoices.push({
      id: selectedChoiceId,
      label: habits.model || habits.provider || selectedChoiceId,
      subtitle: habits.model && habits.provider ? habits.provider : undefined,
    })
  }
  const onPickModel = (id: string) => {
    if (id === 'auto') {
      settings.set({ experiment: 'habitSuggestions', field: 'model', value: null })
      return
    }
    const [provider, model] = id.split('\0')
    settings.set({
      experiment: 'habitSuggestions',
      field: 'model',
      value: model ? { provider, model } : { provider },
    })
  }

  return (
    <>
      {habits.available && (
        <Section title={t('Habit Suggestions')} footer={t(habitSuggestionsAbout)}>
          <SwitchRow
            title={t('Enable habit suggestions')}
            value={habits.enabled}
            disabled={saving}
            onChange={(value) => settings.set({ experiment: 'habitSuggestions', field: 'enabled', value })}
          />
          {habits.enabled && (
            <ChoiceRow
              title={t('Model')}
              hint={t(habitModelHint)}
              value={selectedChoiceId}
              choices={modelChoices}
              onChange={onPickModel}
            />
          )}
        </Section>
      )}
      {habits.available && habits.enabled && <LearnedHabitsSection client={client} />}
      {suggestions.length > 0 && (
        <Section title={t('Input Predictions')} footer={t(suggestionsAbout)}>
          {suggestions.map(({ family, label, enabled }) => (
            <SwitchRow
              key={family}
              title={label}
              value={enabled}
              disabled={saving}
              onChange={(value) => settings.set({ experiment: 'promptSuggestions', family, value })}
            />
          ))}
        </Section>
      )}
      {compaction.length > 0 && (
        <Section title={t('Background compaction')} footer={t(compactionAbout)}>
          {compaction.map(({ family, label, choice }) => (
            <ChoiceRow
              key={family}
              title={label}
              hint={family === 'codex' ? t('Requires a compatible Codex version and endpoint.') : undefined}
              value={choice}
              choices={compactionOptions.map(({ id, label }) => ({ id, label: t(label) }))}
              onChange={(id) =>
                settings.set({ experiment: 'backgroundCompaction', family, value: compactionValue(id) })
              }
            />
          ))}
        </Section>
      )}
      {!habits.available && !suggestions.length && !compaction.length && (
        <Text className="px-8 text-muted-foreground">{t('No experiments are available on this host yet.')}</Text>
      )}
    </>
  )
}
