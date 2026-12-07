// What an automation says for what its trigger and its plugin's automation
// ask: a switch, some of a list, or words to type.
// What it says is kept in the editor's drafts, under whose the parameter
// is (`trigger/<name>`, `automation/<name>`), and goes with the automation
// when it is saved.

import { Check, Copy, Download, ExternalLink, ListFilter, RotateCw, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, onConnected } from '@/store/app'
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
      {param.hint && <div className="selectable mt-0.5 text-[12.5px] text-muted-foreground">{param.hint}</div>}
    </div>
  )
  if (param.kind === 'switch') {
    const checked = ['yes', 'true', '1', 'on'].includes(value)
    return (
      <div className="border-t px-4 py-3">
        <div className="flex items-center gap-4">
          {words}
          <Switch checked={checked} onCheckedChange={(on) => onChange(on ? 'yes' : 'no')} aria-label={param.label} />
        </div>
        {checked && (param.checkable || param.installable || param.removable || param.guide) && (
          <ParamGuide plugin={plugin} param={param} />
        )}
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

interface CheckResult {
  ok: boolean
  installed: boolean
  tone: 'ready' | 'warning' | 'muted'
  status: string
  detail: string
}

interface ParamGuideEntry {
  result: CheckResult | null
  checkError: string | null
  checking: boolean
  action: 'install' | 'remove' | null
  actionError: string | null
  seq: number
}

const emptyGuideEntry = (): ParamGuideEntry => ({
  result: null,
  checkError: null,
  checking: false,
  action: null,
  actionError: null,
  seq: 0,
})

// Module-level store preserves in-flight install/remove actions across switch off/on
// remounts and prevents overlapping host mutations for the same parameter.
let connectionGeneration = 0
const guideEntries = new Map<string, ParamGuideEntry>()
const guideListeners = new Map<string, Set<() => void>>()

function getGuideEntry(key: string): ParamGuideEntry {
  return guideEntries.get(key) ?? emptyGuideEntry()
}

function updateGuideEntry(key: string, patch: Partial<ParamGuideEntry>): ParamGuideEntry {
  const next: ParamGuideEntry = { ...getGuideEntry(key), ...patch }
  guideEntries.set(key, next)
  for (const listener of guideListeners.get(key) ?? []) listener()
  return next
}

function subscribeGuideEntry(key: string, listener: () => void): () => void {
  let set = guideListeners.get(key)
  if (!set) {
    set = new Set()
    guideListeners.set(key, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set?.size === 0) guideListeners.delete(key)
  }
}

onConnected(() => {
  connectionGeneration += 1
  guideEntries.clear()
  for (const listeners of guideListeners.values()) {
    for (const listener of listeners) listener()
  }
})

async function refreshParamCheck(
  key: string,
  req: { pluginId: string; name: string; trigger?: string; automation?: string },
  opts: { showSpinner: boolean; clearError: boolean },
): Promise<void> {
  const gen = connectionGeneration
  const seq = getGuideEntry(key).seq + 1
  updateGuideEntry(key, {
    seq,
    ...(opts.showSpinner ? { checking: true } : {}),
    ...(opts.clearError ? { actionError: null } : {}),
  })
  try {
    const res = await client.request('plugin/param-check', req)
    if (connectionGeneration !== gen || getGuideEntry(key).seq !== seq) return
    const ok = res.ok === true
    const installed = typeof res.installed === 'boolean' ? res.installed : ok
    const tone =
      res.tone === 'ready' || res.tone === 'warning' || res.tone === 'muted' ? res.tone : ok ? 'ready' : 'warning'
    updateGuideEntry(key, {
      result: {
        ok,
        installed,
        tone,
        status: typeof res.status === 'string' ? res.status : '',
        detail: typeof res.detail === 'string' ? res.detail : '',
      },
      checkError: null,
      checking: false,
    })
  } catch (error: unknown) {
    if (connectionGeneration !== gen || getGuideEntry(key).seq !== seq) return
    updateGuideEntry(key, {
      checkError: error instanceof Error ? error.message : String(error),
      checking: false,
    })
  }
}

async function runParamAction(
  key: string,
  req: { pluginId: string; name: string; trigger?: string; automation?: string },
  kind: 'install' | 'remove',
  checkable: boolean,
): Promise<void> {
  if (getGuideEntry(key).action !== null) return
  const gen = connectionGeneration
  updateGuideEntry(key, { action: kind, actionError: null })
  try {
    const res = await client.request(
      'plugin/param-action',
      { ...req, action: kind },
      kind === 'install' ? 190_000 : 130_000,
    )
    if (connectionGeneration !== gen) return
    if (res.ok === false) {
      updateGuideEntry(key, {
        actionError: typeof res.message === 'string' && res.message ? res.message : t('Action failed'),
      })
    }
  } catch (error: unknown) {
    if (connectionGeneration !== gen) return
    updateGuideEntry(key, { actionError: error instanceof Error ? error.message : String(error) })
  }
  if (connectionGeneration !== gen) return
  // Refresh status before clearing `action` so mounted or remounted guides swap atomically.
  if (checkable) {
    await refreshParamCheck(key, req, { showSpinner: false, clearError: false })
  }
  if (connectionGeneration === gen) {
    updateGuideEntry(key, { action: null })
  }
}

/** Live readiness check, explicit install/remove controls, and copyable guidance rendered beneath an enabled switch parameter. */
function ParamGuide({ plugin, param }: { plugin: string; param: PluginParam }) {
  const ofKind = param.of.kind
  const ofId = param.of.kind === 'own' ? '' : param.of.id
  const cacheKey = `${plugin}:${ofKind}:${ofId}:${param.name}`

  const [, setTick] = useState(0)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  useEffect(() => subscribeGuideEntry(cacheKey, () => setTick((n) => n + 1)), [cacheKey])

  const entry = getGuideEntry(cacheKey)
  const { result, checkError, checking, action, actionError } = entry
  const gen = connectionGeneration

  const requestTarget = useCallback(
    () => ({
      pluginId: plugin,
      name: param.name,
      ...(ofKind === 'trigger' ? { trigger: ofId } : ofKind === 'automation' ? { automation: ofId } : {}),
    }),
    [plugin, param.name, ofKind, ofId],
  )

  useEffect(() => {
    if (!param.checkable) return
    const cur = getGuideEntry(cacheKey)
    // If an install/remove action is already running (e.g. switch toggled off/on mid-action),
    // wait for it to finish and refresh rather than starting a competing check.
    if (cur.action !== null) return
    void refreshParamCheck(cacheKey, requestTarget(), { showSpinner: !cur.result, clearError: true })
  }, [cacheKey, param.checkable, requestTarget, gen])

  const copyCommand = (command: string) => {
    void navigator.clipboard
      ?.writeText(command)
      .then(() => {
        setCopiedKey(command)
        window.setTimeout(() => setCopiedKey((cur) => (cur === command ? null : cur)), 1500)
      })
      .catch(() => {})
  }

  const busy = action !== null || checking
  const showInstall =
    param.installable &&
    (action === 'install' || (action === null && (!param.checkable || (result !== null && !result.installed))))
  const showRemove =
    param.removable &&
    (action === 'remove' || (action === null && (!param.checkable || (result !== null && result.installed))))
  const installLabel = param.guide?.installLabel || t('Install')
  const removeLabel = param.guide?.removeLabel || t('Remove')
  const visibleCommands = (param.guide?.commands ?? []).filter((item) => {
    if (!item.when || item.when === 'always') return true
    if (!result) return false
    return item.when === 'installed' ? result.installed : !result.installed
  })

  const dotClass = checkError
    ? 'bg-destructive'
    : result
      ? result.tone === 'ready'
        ? 'bg-emerald-500'
        : result.tone === 'warning'
          ? 'bg-amber-500'
          : 'bg-muted-foreground/60'
      : 'bg-muted-foreground/60'

  const statusText =
    action === 'install'
      ? t('Installing…')
      : action === 'remove'
        ? t('Removing…')
        : checkError
          ? checkError
          : result
            ? result.status
            : checking
              ? t('Checking…')
              : ''

  return (
    <div className="mt-3 flex flex-col gap-2.5 rounded-lg border bg-muted/35 p-3">
      {(param.checkable || param.installable || param.removable) && (
        <div className="flex items-start gap-2.5">
          <div className="mt-1.5 flex size-2 shrink-0 items-center justify-center">
            {action !== null || (checking && !result) ? (
              <Spinner className="size-3 text-muted-foreground" />
            ) : (
              <span className={cn('size-2 rounded-full', dotClass)} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="selectable text-[13px] font-medium">{statusText}</div>
            {result?.detail && !checkError && (
              <div className="selectable mt-0.5 text-[12px] text-muted-foreground">{result.detail}</div>
            )}
            {actionError && <div className="selectable mt-1 text-[12px] text-destructive">{actionError}</div>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {showInstall && (
              <Button
                variant="default"
                size="sm"
                className="h-7 px-2.5 text-[12px]"
                disabled={busy}
                onClick={() => void runParamAction(cacheKey, requestTarget(), 'install', param.checkable)}
              >
                <Download className="size-3.5" />
                {installLabel}
              </Button>
            )}
            {showRemove && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7 text-muted-foreground hover:text-destructive"
                disabled={busy}
                aria-label={removeLabel}
                title={removeLabel}
                onClick={() => void runParamAction(cacheKey, requestTarget(), 'remove', param.checkable)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            )}
            {param.checkable && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[12px]"
                disabled={busy}
                onClick={() =>
                  void refreshParamCheck(cacheKey, requestTarget(), { showSpinner: true, clearError: true })
                }
              >
                <RotateCw className={cn('size-3', checking && 'animate-spin')} />
                {t('Check again')}
              </Button>
            )}
          </div>
        </div>
      )}
      {visibleCommands.length > 0 && (
        <div className="flex flex-col gap-2">
          {visibleCommands.map((item) => {
            const copied = copiedKey === item.command
            return (
              <div key={item.command} className="flex flex-col gap-1">
                {item.label && <div className="text-[12px] text-muted-foreground">{item.label}</div>}
                <div className="flex items-center gap-2 rounded-md border bg-background/80 px-2.5 py-1.5">
                  <code className="selectable min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-foreground">
                    {item.command}
                  </code>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 shrink-0 px-2 text-[11.5px]"
                    onClick={() => copyCommand(item.command)}
                  >
                    {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                    {copied ? t('Copied') : t('Copy')}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      {param.guide?.docsUrl && (
        <div>
          <button
            type="button"
            onClick={() => void window.aries?.openExternal(param.guide!.docsUrl)}
            className="inline-flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground"
          >
            <span>{param.guide.docsLabel || param.guide.docsUrl}</span>
            <ExternalLink className="size-3" />
          </button>
        </div>
      )}
    </div>
  )
}
