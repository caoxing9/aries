// Settings › Coding agents, read-only on the phone (the Mac app changes
// them) but for installing a CLI the computer lacks: each provider the
// computer has, how it stands and what it is signed in with; pressed, its
// details: the account, where its CLI is, its models. As the Mac app's
// `SettingsAgents.tsx` shows them.

import { useEffect, useMemo, useState } from 'react'
import { Linking, Pressable, Text, View } from 'react-native'
import { create } from 'zustand'
import { elapsed, type Installs, installsListed, installTold } from '@aries/core/installs'
import { type Provider, type ProviderPlan, providerAvailable } from '@aries/core/model'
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
  useInstallNews()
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
  // Its CLI is being installed: not there yet, and nothing wrong.
  const installing = useInstalls((s) => standing === 'missing' && !!installOf(p.id)(s)?.running)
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
            <Dot tone={installing ? 'muted' : STANDING_TONE[standing]} />
            <Text
              className={`flex-1 text-xs ${standing === 'missing' && !installing ? 'text-destructive' : 'text-muted-foreground'}`}
              numberOfLines={2}
            >
              {installing ? t('Installing…') : [t(STANDING_LABEL[standing]), ...summary].join(' · ')}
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

/** The installs on the computer this phone is on, by provider, and whose they are. */
const useInstalls = create<{ of: unknown; list: Installs }>(() => ({ of: null, list: {} }))

const installOf = (id: string) => (s: { of: unknown; list: Installs }) => (s.of === session() ? s.list[id] : undefined)

/** Follows the computer's installs while the card is shown: what runs there now, then as the service tells it. */
function useInstallNews(): void {
  const current = useActive((a) => a.session)
  const open = useApp((s) => s.conn.status === 'open')
  useEffect(() => {
    const s = session()
    if (!s || !open) return
    const put = (next: (list: Installs) => Installs) =>
      useInstalls.setState((st) => ({ of: s, list: next(st.of === s ? st.list : {}) }))
    s.client.request('provider.installs.request').then(
      (payload) => put((list) => installsListed(list, payload, Date.now())),
      // A service from before it told its installs.
      () => {},
    )
    return s.onServiceEvent('provider.install.update', (payload) =>
      put((list) => installTold(list, payload, Date.now())),
    )
  }, [current, open])
}

/** Installs the provider's CLI on the computer, showing how it goes; the provider list follows by itself. */
function InstallButton({ provider }: { provider: string }) {
  const install = useInstalls(installOf(provider))
  const [, tick] = useState(0)
  const [logOpen, setLogOpen] = useState(false)
  const running = !!install?.running
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  const start = () => {
    const s = session()
    if (!s || running) return
    const put = (next: (list: Installs) => Installs) =>
      useInstalls.setState((st) => ({ of: s, list: next(st.of === s ? st.list : {}) }))
    put((list) => ({ ...list, [provider]: { running: true, startedAt: Date.now() } }))
    // The service told how it ended already; one that tells nothing is answered here.
    const ended = (error?: string) =>
      put((list) => {
        if (!list[provider]?.running) return list
        const next = { ...list }
        if (error) next[provider] = { running: false, error }
        else delete next[provider]
        return next
      })
    s.client.request('provider.install.request', { provider }, 16 * 60_000).then(
      () => ended(),
      (e: Error) => ended(e.message),
    )
  }
  const stop = () => {
    session()
      ?.client.request('provider.install.cancel.request', { provider })
      .catch(() => {})
  }
  const log = install?.log ?? []
  return (
    <View className="items-start gap-1.5 self-stretch">
      <View className="flex-row items-center gap-2">
        <Pressable
          onPress={start}
          disabled={running}
          accessibilityRole="button"
          className="flex-row items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 active:opacity-80 disabled:opacity-60"
        >
          {running ? (
            <WorkingMark size={12} />
          ) : (
            <Icon sf="arrow.down.circle" md="download" size={13} color="primary-foreground" />
          )}
          <Text className="text-xs font-medium text-primary-foreground">
            {running ? t('Installing…') : install?.error ? t('Try again') : t('Install')}
          </Text>
        </Pressable>
        {running && (
          <Pressable
            onPress={stop}
            accessibilityRole="button"
            className="rounded-lg px-2.5 py-1.5 active:bg-accent"
            hitSlop={6}
          >
            <Text className="text-xs font-medium text-muted-foreground">{t('Stop')}</Text>
          </Pressable>
        )}
      </View>
      {running && (
        <View className="flex-row items-baseline gap-2 self-stretch">
          <Text className="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
            {elapsed(Date.now() - (install?.startedAt ?? Date.now()))}
          </Text>
          {!!install?.line && (
            <Text className="flex-1 font-mono text-[11px] text-muted-foreground" numberOfLines={1}>
              {install.line}
            </Text>
          )}
        </View>
      )}
      {!running && !!install?.error && (
        <>
          <Text selectable className="text-xs text-destructive">
            {tf('Could not install it: {}', install.error)}
          </Text>
          {log.length > 1 && (
            <Pressable
              onPress={() => setLogOpen((o) => !o)}
              accessibilityRole="button"
              accessibilityState={{ expanded: logOpen }}
              className="flex-row items-center gap-1 active:opacity-70"
              hitSlop={6}
            >
              <Icon
                sf={logOpen ? 'chevron.down' : 'chevron.right'}
                md={logOpen ? 'expand-more' : 'chevron-right'}
                size={10}
                color="muted-foreground"
                weight="semibold"
              />
              <Text className="text-xs text-muted-foreground">{t('Installer output')}</Text>
            </Pressable>
          )}
          {logOpen && log.length > 1 && (
            <View className="self-stretch rounded-lg bg-secondary p-2">
              <Text selectable className="font-mono text-[11px] leading-4 text-muted-foreground">
                {log.join('\n')}
              </Text>
            </View>
          )}
        </>
      )}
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

/** The plan its account is on, as the Mac app's models section tells it. */
function PlanNote({ plan }: { plan: ProviderPlan }) {
  const link = plan.upgradeUri
  return (
    <View className="mb-1.5 gap-0.5">
      <Text selectable className="text-xs text-foreground">
        {tf('Plan: {}', plan.name)}
      </Text>
      {!!link && (
        <Pressable
          accessibilityRole="link"
          className="flex-row items-center gap-1 active:opacity-60"
          onPress={() => void Linking.openURL(link)}
        >
          <Text className="text-[11px] text-muted-foreground">{t('A higher plan offers more models')}</Text>
          <Text className="text-[11px] font-medium text-primary">{t('Upgrade plan')}</Text>
          <Icon sf="arrow.up.right" md="open-in-new" size={11} color="primary" />
        </Pressable>
      )}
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
        {!!p.plan && <PlanNote plan={p.plan} />}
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
