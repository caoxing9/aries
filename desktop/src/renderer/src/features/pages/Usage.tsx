// Usage: how much of each provider's plan is used in its windows (the
// five-hour session, the week), and when each resets.

import { Gauge, RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, onConnected, showPage, useApp } from '@/store/app'
import { type ProviderUsage, resetsIn, type UsageWindow, usageOf } from './records'
import { Badge, Card, Empty, ErrorLine, Loading, Page } from '@/components/blocks'

interface UsageState {
  list: ProviderUsage[] | null
  error?: string
  loading: boolean
  at?: number
}

const useUsage = create<UsageState>(() => ({ list: null, loading: false }))

export async function loadUsage(): Promise<void> {
  if (useUsage.getState().loading) return
  useUsage.setState({ loading: true })
  try {
    // Each provider is asked on its own, some over the network.
    const payload = await client.request('provider.usage.list.request', {}, 90_000)
    useUsage.setState({ list: usageOf(payload), error: undefined, loading: false, at: Date.now() })
  } catch (error) {
    useUsage.setState({ error: (error as Error).message, loading: false })
  }
}

onConnected(() => {
  const view = useApp.getState().view
  if (view.kind === 'page' && view.page === 'usage') void loadUsage()
})

function tone(used: number): string {
  if (used >= 90) return 'bg-destructive'
  if (used >= 70) return 'bg-warning'
  return 'bg-primary'
}

function WindowRow({ w, now }: { w: UsageWindow; now: number }) {
  const used = w.used === undefined ? undefined : Math.max(0, Math.min(100, w.used))
  return (
    <div className="px-4 py-3 [&+&]:border-t">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="flex-1 text-[13px]">{w.label}</span>
        <span className="text-[12px] text-muted-foreground">{resetsIn(w.resetsAt, now)}</span>
        <span className="w-12 text-right font-mono text-[12.5px] tabular-nums">{used === undefined ? '—' : `${Math.round(used)}%`}</span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label={`${w.label} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
      >
        {used !== undefined && <div className={cn('h-full rounded-full transition-[width] duration-500', tone(used))} style={{ width: `${Math.max(used, 1.5)}%` }} />}
      </div>
    </div>
  )
}

function ProviderCard({ usage, now }: { usage: ProviderUsage; now: number }) {
  return (
    <section className="mb-5">
      <div className="mb-2 flex items-center gap-2 px-0.5">
        <h2 className="text-[13px] font-semibold">{usage.name}</h2>
        {usage.plan && <Badge className="capitalize">{usage.plan}</Badge>}
      </div>
      <Card>
        {usage.error && <div className="px-4 py-3 text-[12.5px] text-muted-foreground">{usage.error}</div>}
        {usage.windows.map((w) => (
          <WindowRow key={w.id} w={w} now={now} />
        ))}
        {!usage.error && usage.windows.length === 0 && <div className="px-4 py-3 text-[12.5px] text-muted-foreground">No limits reported</div>}
      </Card>
    </section>
  )
}

function UsagePage() {
  const { list, error, loading, at } = useUsage()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    void loadUsage()
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  return (
    <Page
      title="Usage"
      about="How much of each plan’s limits is used, and when they reset. Read from your providers’ own accounts."
      actions={
        <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={loading} onClick={() => void loadUsage()}>
          <RotateCw className={cn(loading && 'animate-spin')} />
          Refresh
        </Button>
      }
    >
      {error && <ErrorLine message={`Could not read usage: ${error}`} onRetry={() => void loadUsage()} className="mb-4" />}
      {!list && !error && <Loading rows={3} />}
      {list && list.length === 0 && (
        <Empty icon={<Gauge />} title="No usage reported">
          Claude Code on a Claude plan and Codex signed in with ChatGPT report their limits here.
        </Empty>
      )}
      {list?.map((u) => (
        <ProviderCard key={u.id} usage={u} now={now} />
      ))}
      {list && at && <p className="mt-2 text-[11.5px] text-muted-foreground">Read at {new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</p>}
    </Page>
  )
}

registerPage({ id: 'usage', label: 'Usage', icon: <Gauge />, component: UsagePage })
registerCommands([
  { id: 'page.usage', label: 'Usage', group: 'Go to', keywords: ['limits', 'quota', 'plan', 'cost'], run: () => showPage('usage') },
])
