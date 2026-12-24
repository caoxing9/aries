import { Cpu, RotateCw, Trash2 } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import {
  compactionAbout,
  compactionOptions,
  compactionValue,
  experimentRows,
  experimentSettings,
  habitListStore,
  habitModelHint,
  habitSuggestionsAbout,
  suggestionsAbout,
} from '@aries/core/experiments'
import { ErrorLine, Spinner, Switch } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, useApp } from '@/store/app'
import { ProviderMark } from '../ProviderMark'
import { forbiddenModel } from './agentsLib'
import { SCard, SResetButton, SRow, SSectionAbout, Seg, Select } from './settingsKit'

export function ExperimentsSection() {
  const settings = useMemo(() => experimentSettings(client), [])
  useEffect(() => settings.connect(), [settings])
  const { values, error, saving } = useStore(settings.store)
  const providers = useApp((s) => s.providers)
  if (!values) return error ? <ErrorLine message={t(error)} onRetry={settings.refresh} /> : <Spinner />
  const { suggestions, compaction, habits } = experimentRows(providers, values)

  const selectedProvider = habits.provider ? habits.groups.find((g) => g.providerId === habits.provider) : undefined
  const selectedModel =
    selectedProvider && habits.model ? selectedProvider.models.find((m) => m.id === habits.model) : undefined
  const modelLabel = !habits.provider
    ? t('Auto (default)')
    : selectedModel && selectedProvider
      ? `${selectedModel.label} · ${selectedProvider.providerLabel}`
      : habits.model || selectedProvider?.providerLabel || habits.provider

  const modelGroups = [
    {
      items: [
        {
          id: 'auto',
          label: t('Auto (default)'),
          checked: !habits.provider,
          onSelect: () => settings.set({ experiment: 'habitSuggestions', field: 'model', value: null }),
        },
      ],
    },
    ...habits.groups
      .map((g) => {
        const models = g.models.filter((m) => !forbiddenModel(m.id, m.label))
        const items = models.length
          ? models.map((m) => ({
              id: `${g.providerId}:${m.id}`,
              label: m.label,
              checked: habits.provider === g.providerId && habits.model === m.id,
              onSelect: () =>
                settings.set({
                  experiment: 'habitSuggestions',
                  field: 'model',
                  value: { provider: g.providerId, model: m.id },
                }),
            }))
          : [
              {
                id: g.providerId,
                label: g.providerLabel,
                checked: habits.provider === g.providerId && !habits.model,
                onSelect: () =>
                  settings.set({
                    experiment: 'habitSuggestions',
                    field: 'model',
                    value: { provider: g.providerId },
                  }),
              },
            ]
        return { heading: g.providerLabel, items }
      })
      .filter((g) => g.items.length > 0),
  ]

  return (
    <>
      {error && <ErrorLine message={t(error)} onRetry={settings.refresh} />}
      {habits.available && (
        <SSectionAbout title={t('Habit Suggestions')} about={t(habitSuggestionsAbout)}>
          <SCard>
            <SRow id="habit-suggestions" title={t('Enable habit suggestions')}>
              <Switch
                aria-label={t('Enable habit suggestions')}
                checked={habits.enabled}
                disabled={saving}
                onCheckedChange={(value) => settings.set({ experiment: 'habitSuggestions', field: 'enabled', value })}
              />
            </SRow>
            {habits.enabled && (
              <>
                <SRow
                  title={t('Model')}
                  hint={t(habitModelHint)}
                  reset={
                    habits.provider ? (
                      <SResetButton
                        label={t('Reset to default')}
                        onClick={() => settings.set({ experiment: 'habitSuggestions', field: 'model', value: null })}
                      />
                    ) : null
                  }
                >
                  <Select icon={<Cpu />} label={modelLabel} groups={modelGroups} ariaLabel={t('Model')} />
                </SRow>
                <LearnedHabitsRows />
              </>
            )}
          </SCard>
        </SSectionAbout>
      )}
      {suggestions.length > 0 && (
        <SSectionAbout
          title={t('Input Predictions')}
          about={
            <>
              {t(suggestionsAbout)} {t('Press Tab to accept a suggestion.')}
            </>
          }
        >
          <SCard>
            {suggestions.map(({ family, label, enabled }, index) => (
              <SRow
                key={family}
                id={index === 0 ? 'prompt-suggestions' : undefined}
                title={
                  <span className="flex items-center gap-2.5">
                    <ProviderMark family={family} />
                    {label}
                  </span>
                }
              >
                <Switch
                  aria-label={tf('Input predictions for {}', label)}
                  checked={enabled}
                  disabled={saving}
                  onCheckedChange={(value) => settings.set({ experiment: 'promptSuggestions', family, value })}
                />
              </SRow>
            ))}
          </SCard>
        </SSectionAbout>
      )}
      {compaction.length > 0 && (
        <SSectionAbout title={t('Background compaction')} about={t(compactionAbout)}>
          <SCard>
            {compaction.map(({ family, label, choice }, index) => (
              <SRow
                key={family}
                id={index === 0 ? 'background-compaction' : undefined}
                title={
                  <span className="flex items-center gap-2.5">
                    <ProviderMark family={family} />
                    {label}
                  </span>
                }
                hint={family === 'codex' ? t('Requires a compatible Codex version and endpoint.') : undefined}
              >
                <Seg
                  label={tf('Background compaction for {}', label)}
                  value={choice}
                  options={compactionOptions.map(({ id, label }) => ({ id, label: t(label) }))}
                  onChange={(id) =>
                    settings.set({ experiment: 'backgroundCompaction', family, value: compactionValue(id) })
                  }
                />
              </SRow>
            ))}
          </SCard>
        </SSectionAbout>
      )}
      {!habits.available && !suggestions.length && !compaction.length && (
        <p className="text-sm text-muted-foreground">{t('No experiments are available on this host yet.')}</p>
      )}
    </>
  )
}

function LearnedHabitsRows() {
  const learned = useMemo(() => habitListStore(client), [])
  useEffect(() => learned.connect(), [learned])
  const habitState = useStore(learned.store)
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-t bg-secondary/45 px-4 py-2 text-[12px] text-muted-foreground">
        <span>
          {habitState.habits.length > 0 ? tf('Learned habits ({})', habitState.habits.length) : t('Learned habits')}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1.5 px-2 text-[12px] text-muted-foreground hover:text-foreground"
          disabled={habitState.analyzing}
          onClick={learned.analyze}
        >
          <RotateCw className={cn('size-3', habitState.analyzing && 'animate-spin')} />
          {habitState.analyzing ? t('Analyzing…') : t('Re-analyze')}
        </Button>
      </div>
      {(habitState.error || habitState.lastError) && (
        <div className="border-t px-4 py-2.5 text-[12px] text-destructive">
          {t(habitState.error || habitState.lastError || '')}
        </div>
      )}
      {habitState.habits.length === 0 ? (
        <div className="border-t px-4 py-3.5 text-[12.5px] text-muted-foreground">
          {habitState.analyzing
            ? t('Analyzing…')
            : t('No learned habits yet. Keep chatting normally and Aries will pick them up automatically.')}
        </div>
      ) : (
        habitState.habits.map((habit) => (
          <div
            key={habit.id}
            className="flex items-center justify-between gap-3 border-t px-4 py-2.5 transition-colors hover:bg-accent/35"
          >
            <span className="selectable min-w-0 flex-1 text-[13.5px] text-foreground">{habit.summary}</span>
            <button
              type="button"
              aria-label={t('Delete habit')}
              title={t('Delete habit')}
              disabled={habitState.busyId === habit.id}
              onClick={() => learned.remove(habit.id)}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
            >
              <Trash2 className="size-3.5" />
            </button>
          </div>
        ))
      )}
    </>
  )
}
