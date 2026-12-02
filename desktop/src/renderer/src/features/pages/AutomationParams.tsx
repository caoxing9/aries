// What an automation says for what its trigger and its plugin's automation
// ask: a switch, some of a list, or words to type.
// What it says is kept in the editor's drafts, under whose the parameter
// is (`trigger/<name>`, `automation/<name>`), and goes with the automation
// when it is saved.

import { Check, ListFilter, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client } from '@/store/app'
import { Input, Modal, SearchField, Spinner, Switch } from '@/components/blocks'
import { type PluginChoice, type PluginParam, paramKey } from './records'

const picked = (value: string): string[] =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)

/** The rows of some of a plugin's parameters, for the automation in the editor. */
export function ParamRows({
  plugin,
  params,
  drafts,
  onDraft,
}: {
  plugin: string
  params: PluginParam[]
  drafts: Record<string, string>
  onDraft: (key: string, value: string) => void
}) {
  return (
    <>
      {params.map((param) => {
        const key = paramKey(param)
        return (
          <ParamRow
            key={key}
            plugin={plugin}
            param={param}
            value={drafts[key] ?? param.value}
            onChange={(v) => onDraft(key, v)}
          />
        )
      })}
    </>
  )
}

function ParamRow({
  plugin,
  param,
  value,
  onChange,
}: {
  plugin: string
  param: PluginParam
  value: string
  onChange: (value: string) => void
}) {
  const [choosing, setChoosing] = useState(false)
  const words = (
    <div className="min-w-0 flex-1">
      <div className="text-[14px]">{param.label}</div>
      {param.hint && <div className="mt-0.5 text-[12.5px] text-muted-foreground">{param.hint}</div>}
    </div>
  )
  if (param.kind === 'switch') {
    return (
      <div className="flex items-center gap-4 border-t px-4 py-3">
        {words}
        <Switch
          checked={['yes', 'true', '1', 'on'].includes(value)}
          onCheckedChange={(on) => onChange(on ? 'yes' : 'no')}
          aria-label={param.label}
        />
      </div>
    )
  }
  if (param.kind === 'multi') {
    const all = picked(value)
    return (
      <div className="flex flex-col gap-2 border-t px-4 py-3">
        <div className="flex items-center gap-3">
          {words}
          <span className="text-[12.5px] text-muted-foreground">
            {all.length === 0 ? (param.optional ? t('Any') : t('None picked yet')) : tf('{} picked', all.length)}
          </span>
          <Button variant="outline" size="sm" onClick={() => setChoosing(true)}>
            <ListFilter />
            {t('Choose…')}
          </Button>
        </div>
        {all.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {all.map((one) => (
              <button
                key={one}
                type="button"
                aria-label={t('Remove')}
                onClick={() => onChange(all.filter((x) => x !== one).join(','))}
                className="flex h-7 items-center gap-1.5 rounded-full bg-foreground/6 px-3 text-[12.5px] hover:bg-foreground/10"
              >
                <span className="font-mono">{one}</span>
                <X className="size-3 text-muted-foreground" />
              </button>
            ))}
          </div>
        )}
        {choosing && (
          <ChoicesDialog
            plugin={plugin}
            param={{ ...param, value }}
            onClose={() => setChoosing(false)}
            onDone={(v) => onChange(v)}
          />
        )}
      </div>
    )
  }
  return (
    <div className="flex items-center gap-4 border-t px-4 py-3">
      {words}
      <Input
        className="h-8 w-[260px] text-[13px]"
        defaultValue={value}
        onChange={(e) => onChange(e.target.value.trim())}
        placeholder={param.optional ? t('Optional') : t('Not filled in yet')}
      />
    </div>
  )
}

/** Picking some of a parameter's choices: those its manifest gives, and those the host lists when asked. */
function ChoicesDialog({
  plugin,
  param,
  onClose,
  onDone,
}: {
  plugin: string
  param: PluginParam
  onClose: () => void
  onDone: (value: string) => void
}) {
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState(() => picked(param.value))
  const [listed, setListed] = useState<PluginChoice[] | string | null>(param.dynamic ? null : [])
  useEffect(() => {
    if (!param.dynamic) return
    const ask: Record<string, unknown> = { pluginId: plugin, name: param.name }
    if (param.of.kind === 'trigger') ask.trigger = param.of.id
    if (param.of.kind === 'automation') ask.automation = param.of.id
    client
      .request('plugin/options', ask, 60_000)
      .then((p) => {
        const options = Array.isArray(p.options) ? p.options : []
        setListed(
          options
            .map((c: Record<string, unknown>) => ({
              value: typeof c.value === 'string' ? c.value : '',
              label: typeof c.label === 'string' && c.label ? c.label : typeof c.value === 'string' ? c.value : '',
              hint: typeof c.hint === 'string' ? c.hint : '',
            }))
            .filter((c: PluginChoice) => c.value),
        )
      })
      .catch((error: Error) => setListed(error.message))
  }, [plugin, param])
  const choices = useMemo(() => {
    const all: PluginChoice[] = [...param.options]
    for (const c of Array.isArray(listed) ? listed : []) if (!all.some((k) => k.value === c.value)) all.push(c)
    // What is picked already and no longer listed stays to untick.
    for (const v of picked(param.value))
      if (!all.some((k) => k.value === v)) all.unshift({ value: v, label: v, hint: '' })
    const needle = query.trim().toLowerCase()
    return all
      .filter((c) => !needle || c.value.toLowerCase().includes(needle) || c.label.toLowerCase().includes(needle))
      .slice(0, 300)
  }, [param, listed, query])
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={param.label}
      width={520}
      footer={
        <div className="flex w-full items-center gap-2">
          <span className="flex-1 text-[12.5px] text-muted-foreground">{tf('{} picked', chosen.length)}</span>
          <Button variant="secondary" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={() => {
              onDone(chosen.join(','))
              onClose()
            }}
          >
            {t('Done')}
          </Button>
        </div>
      }
    >
      <SearchField value={query} onChange={setQuery} placeholder={t('Search')} autoFocus />
      <div className="scroll-thin mt-2 h-[360px] overflow-y-auto">
        {listed === null ? (
          <div className="flex h-24 items-center justify-center">
            <Spinner />
          </div>
        ) : (
          <>
            {typeof listed === 'string' && <p className="px-2 py-2 text-[12.5px] text-destructive">{listed}</p>}
            {choices.length === 0 && (
              <p className="px-2 py-2 text-[12.5px] text-muted-foreground">{t('Nothing matches')}</p>
            )}
            {choices.map((c) => {
              const on = chosen.includes(c.value)
              return (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => setChosen(on ? chosen.filter((v) => v !== c.value) : [...chosen, c.value])}
                  className="flex min-h-9 w-full items-center gap-3 rounded-lg px-2 text-left hover:bg-accent"
                >
                  <span
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center rounded border',
                      on ? 'border-primary bg-primary text-primary-foreground' : 'border-border',
                    )}
                  >
                    {on && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{c.label}</span>
                  {c.hint && <span className="truncate text-[12.5px] text-muted-foreground">{c.hint}</span>}
                </button>
              )
            })}
          </>
        )}
      </div>
    </Modal>
  )
}
