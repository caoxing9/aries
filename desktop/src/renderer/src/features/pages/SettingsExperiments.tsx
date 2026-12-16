import { useEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import {
  compactionAbout,
  compactionOptions,
  compactionValue,
  experimentRows,
  experimentSettings,
  suggestionsAbout,
} from '@aries/core/experiments'
import { ErrorLine, Spinner, Switch } from '@/components/blocks'
import { t, tf } from '@/i18n'
import { client, useApp } from '@/store/app'
import { ProviderMark } from '../ProviderMark'
import { SCard, SRow, SSectionAbout, Seg } from './settingsKit'

export function ExperimentsSection() {
  const settings = useMemo(() => experimentSettings(client), [])
  useEffect(() => settings.connect(), [settings])
  const { values, error, saving } = useStore(settings.store)
  const providers = useApp((s) => s.providers)
  if (!values) return error ? <ErrorLine message={t(error)} onRetry={settings.refresh} /> : <Spinner />
  const { suggestions, compaction } = experimentRows(providers, values)
  return (
    <>
      {error && <ErrorLine message={t(error)} onRetry={settings.refresh} />}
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
      {!suggestions.length && !compaction.length && (
        <p className="text-sm text-muted-foreground">{t('No experiments are available on this host yet.')}</p>
      )}
    </>
  )
}
