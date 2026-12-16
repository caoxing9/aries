import { Stack } from 'expo-router'
import { useEffect, useMemo } from 'react'
import { ActivityIndicator, ScrollView, Text } from 'react-native'
import { useStore } from 'zustand'
import type { ServiceClient } from '@aries/core/client'
import {
  compactionAbout,
  compactionOptions,
  compactionValue,
  experimentRows,
  experimentSettings,
  experimentsAbout,
  suggestionsAbout,
} from '@aries/core/experiments'
import { withHostChip } from '@/components/TabStack'
import { ChoiceRow, Row, Section, SwitchRow } from '@/features/settings/ui'
import { useActive, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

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
  const { suggestions, compaction } = experimentRows(providers, values)
  return (
    <>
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
      {!suggestions.length && !compaction.length && (
        <Text className="px-8 text-muted-foreground">{t('No experiments are available on this host yet.')}</Text>
      )}
    </>
  )
}
