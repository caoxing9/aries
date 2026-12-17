// Settings › Coding agents, read-only on the phone (the Mac app changes
// them) but for installing a CLI the computer lacks: each provider the
// computer has, how it stands and what it is signed in with; pressed, its
// details: the account, where its CLI is, its models. As the Mac app's
// `SettingsAgents.tsx` shows them.

import { useEffect, useMemo, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { type Provider, providerAvailable } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { type Diagnostic, methodLabel, parseDiagnostic } from './diagnostic'
import { Dot } from './ui'
import { WorkingMark } from '@/components/WorkingMark'

type Standing =
  | 'off'
  | 'checking'
  | 'ready'
  | 'authenticated'
  | 'unchecked'
  | 'uncheckedCreds'
  | 'unauthenticated'
  | 'signedOut'
  | 'missing'

function standingOf(p: Provider, d: Diagnostic | undefined): Standing {
  if (!p.enabled) return 'off'
  if (p.status === 'loading') return 'checking'
  if (!providerAvailable(p)) return 'missing'
  const l = d?.login
  if (!l) return 'ready'
  if (l.status === 'authenticated') return 'authenticated'
  if (l.status === 'unknown')
    return l.method === 'gemini-api-key' || l.method === 'agent-platform' ? 'uncheckedCreds' : 'unchecked'
  if (l.status === 'unauthenticated') return 'unauthenticated'
  if (!l.signedIn) return 'signedOut'
  return 'ready'
}

const STANDING_LABEL: Record<Standing, string> = {
  off: 'Disabled',
  checking: 'Checking…',
  ready: 'Ready',
  authenticated: 'Authenticated',
  unchecked: 'Installed · Sign-in not checked',
  uncheckedCreds: 'Configured · Not verified yet',
  unauthenticated: 'Not authenticated',
  signedOut: 'Not signed in',
  missing: 'Unavailable',
}

const STANDING_TONE: Record<Standing, 'success' | 'warning' | 'destructive' | 'muted' | 'faint'> = {
  off: 'faint',
  checking: 'faint',
  unchecked: 'muted',
  uncheckedCreds: 'muted',
  ready: 'success',
  authenticated: 'success',
  signedOut: 'warning',
  unauthenticated: 'warning',
  missing: 'destructive',
}

const methodName = (m: string | undefined): string | undefined => {
  const label = methodLabel(m)
  return label ? t(label) : undefined
}

/** Each provider's diagnostic, asked once per session; `loading` while asked. */
function useDiagnostics(ids: string[]): Record<string, Diagnostic | 'loading'> {
  const current = useActive((a) => a.session)
  const open = useApp((s) => s.conn.status === 'open')
  const [byId, setById] = useState<{ of: unknown; list: Record<string, Diagnostic | 'loading'> }>({
    of: null,
    list: {},
  })
  const list = byId.of === current ? byId.list : {}
  const key = ids.join(',')
  useEffect(() => {
    const s = session()
    if (!s || !open) return
    const want = key.split(',').filter((id) => id && !(byId.of === s && byId.list[id]))
    if (!want.length) return
    setById((b) => ({
      of: s,
      list: { ...(b.of === s ? b.list : {}), ...Object.fromEntries(want.map((id) => [id, 'loading' as const])) },
    }))
    for (const id of want) {
      s.client
        .request('provider_diagnostic_request', { provider: id }, 30_000)
        .then(
          (payload) => parseDiagnostic(typeof payload.diagnostic === 'string' ? payload.diagnostic : ''),
          (error: Error): Diagnostic => ({ error: error.message }),
        )
        .then((d) => setById((b) => (b.of === s ? { of: s, list: { ...b.list, [id]: d } } : b)))
    }
  }, [key, current, open])
  return list
}

export function AgentsCard() {
  useZh()
  const providers = useApp((s) => s.providers)
  const ids = useMemo(() => providers.map((p) => p.id), [providers])
  const diagnostics = useDiagnostics(ids)
  const [open, setOpen] = useState<string | null>(null)
  return (
    <View className="mx-4 mb-6 overflow-hidden rounded-xl bg-card">
      {providers.length === 0 && (
        <View className="h-[96px] items-center justify-center">
          <WorkingMark size={24} />
        </View>
      )}
      {providers.map((p, i) => {
        const d = diagnostics[p.id]
        return (
          <View key={p.id}>
            {i > 0 && <View className="ml-4 h-px bg-border" />}
            <AgentRow
              provider={p}
              diagnostic={d === 'loading' ? undefined : d}
              checking={d === 'loading' || d === undefined}
              open={open === p.id}
              onToggle={() => setOpen(open === p.id ? null : p.id)}
            />
          </View>
        )
      })}
    </View>
  )
}

function AgentRow({
  provider: p,
  diagnostic: d,
  checking,
  open,
  onToggle,
}: {
  provider: Provider
  diagnostic?: Diagnostic
  checking: boolean
  open: boolean
  onToggle: () => void
}) {
  const standing = standingOf(p, d)
  const summary: string[] = []
  if (standing === 'missing')
    summary.push(p.error ?? d?.error ?? t("Not installed, or not found on the service's PATH"))
  else if (standing === 'unchecked' || standing === 'uncheckedCreds' || standing === 'unauthenticated') {
    const m = methodName(d?.login?.method)
    if (m) summary.push(m)
    if (p.models.length) summary.push(tf('{} models', p.models.length))
  } else {
    const l = d?.login
    if (l?.signedIn) summary.push([methodName(l.method) ?? t('Signed in'), l.email, l.plan].filter(Boolean).join(' · '))
    if (p.models.length) summary.push(tf('{} models', p.models.length))
  }
  return (
    <View className={open ? 'bg-secondary/50' : ''}>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="flex-row items-start gap-3 px-4 py-3 active:bg-accent"
      >
        <View className="mt-0.5 size-7 items-center justify-center rounded-lg bg-secondary">
          <Icon sf="terminal" md="terminal" size={14} color="muted-foreground" />
        </View>
        <View className="flex-1 gap-1">
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="text-base font-medium text-foreground">{p.label}</Text>
            {!!d?.version && <Text className="font-mono text-xs text-muted-foreground">{d.version}</Text>}
          </View>
          <View className="flex-row items-center gap-1.5">
            <Dot tone={STANDING_TONE[standing]} />
            <Text
              className={`flex-1 text-xs ${standing === 'missing' ? 'text-destructive' : 'text-muted-foreground'}`}
              numberOfLines={2}
            >
              {[t(STANDING_LABEL[standing]), ...summary].join(' · ')}
            </Text>
          </View>
        </View>
        <View className="mt-1.5">
          <Icon
            sf={open ? 'chevron.up' : 'chevron.down'}
            md={open ? 'expand-less' : 'expand-more'}
            size={13}
            color="faint"
            weight="semibold"
          />
        </View>
      </Pressable>
      {open && <Details provider={p} diagnostic={d} checking={checking} />}
    </View>
  )
}

/** The CLIs the service installs on its host, each with its own installer. */
const INSTALLABLE = ['claude', 'codex', 'gemini', 'grok', 'antigravity', 'dsh']

/** Installs the provider's CLI on the computer; the provider list follows by itself. */
function InstallButton({ provider }: { provider: string }) {
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const install = () => {
    const s = session()
    if (!s || running) return
    setRunning(true)
    setError(null)
    s.client.request('provider.install.request', { provider }, 16 * 60_000).then(
      () => setRunning(false),
      (e: Error) => {
        setRunning(false)
        setError(e.message)
      },
    )
  }
  return (
    <View className="items-start gap-1.5">
      <Pressable
        onPress={install}
        disabled={running}
        accessibilityRole="button"
        className="flex-row items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 active:opacity-80 disabled:opacity-60"
      >
        {running ? (
          <WorkingMark size={12} />
        ) : (
          <Icon sf="arrow.down.circle" md="download" size={13} color="primary-foreground" />
        )}
        <Text className="text-xs font-medium text-primary-foreground">{running ? t('Installing…') : t('Install')}</Text>
      </Pressable>
      {!!error && <Text className="text-xs text-destructive">{tf('Could not install it: {}', error)}</Text>}
    </View>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View className="flex-row gap-3">
      <Text className="w-[92px] pt-px text-xs text-muted-foreground">{label}</Text>
      <View className="flex-1">{children}</View>
    </View>
  )
}

function Details({
  provider: p,
  diagnostic: d,
  checking,
}: {
  provider: Provider
  diagnostic?: Diagnostic
  checking: boolean
}) {
  const l = d?.login
  let account: React.ReactNode
  if (!l)
    account = <Text className="text-xs text-muted-foreground">{checking ? t('Checking…') : t('Not reported')}</Text>
  else if (!l.signedIn) {
    const m = methodName(l.method)
    const label =
      l.status === 'unauthenticated'
        ? m
          ? `${t('Not authenticated')} · ${m}`
          : t('Not authenticated')
        : t('Not signed in')
    account = <Text className="text-xs text-warning">{label}</Text>
  } else {
    const parts = [
      methodName(l.method) ?? t('Signed in'),
      l.email,
      l.plan,
      l.expires ? tf('until {}', l.expires) : undefined,
    ].filter(Boolean)
    account = (
      <Text selectable className="text-xs text-foreground">
        {parts.join(' · ')}
      </Text>
    )
  }
  return (
    <View className="gap-2.5 px-4 pt-1 pb-4 pl-[56px]">
      {p.enabled && p.status === 'unavailable' && INSTALLABLE.includes(p.family ?? '') && (
        <InstallButton provider={p.id} />
      )}
      <Field label={t('Account')}>{account}</Field>
      {!!d?.path && (
        <Field label={t('Executable')}>
          <Text selectable className="font-mono text-xs text-muted-foreground">
            {d.path}
          </Text>
        </Field>
      )}
      {!!d?.endpoint && (
        <Field label={t('Endpoint')}>
          <Text selectable className="font-mono text-xs text-muted-foreground">
            {d.endpoint}
          </Text>
        </Field>
      )}
      {!!d?.error && standingOf(p, d) !== 'missing' && (
        <Field label={t('Error')}>
          <Text className="text-xs text-destructive">{d.error}</Text>
        </Field>
      )}
      <Field label={t('Models')}>
        {p.models.length === 0 ? (
          <Text className="text-xs text-muted-foreground">{t('None reported')}</Text>
        ) : (
          <View className="gap-1">
            {p.models.map((m) => (
              <View key={m.id} className="flex-row items-center gap-1.5">
                <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                  {m.label}
                </Text>
                {m.isDefault && <Text className="text-[11px] text-faint">{t('Default')}</Text>}
              </View>
            ))}
          </View>
        )}
      </Field>
    </View>
  )
}
