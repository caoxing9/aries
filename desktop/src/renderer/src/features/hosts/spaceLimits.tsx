import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { client, notify, useApp } from '@/store/app'
import { onAnotherComputer, useHosts } from './store'

interface SpaceLimits {
  caps: Record<string, number>
  spends: Record<string, { spent: number; cap: number }>
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function parseSpaceLimits(raw: unknown): SpaceLimits | null {
  if (!isRecord(raw) || !isRecord(raw.caps) || !isRecord(raw.spends)) return null
  const caps: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw.caps)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) caps[k] = v
  }
  const spends: Record<string, { spent: number; cap: number }> = {}
  for (const [k, v] of Object.entries(raw.spends)) {
    if (
      isRecord(v) &&
      typeof v.spent === 'number' &&
      Number.isFinite(v.spent) &&
      typeof v.cap === 'number' &&
      Number.isFinite(v.cap)
    ) {
      spends[k] = { spent: v.spent, cap: v.cap }
    }
  }
  return { caps, spends }
}

export const useSpaceLimits = create<SpaceLimits>(() => ({ caps: {}, spends: {} }))

export async function refreshSpaceLimits(): Promise<void> {
  if (onAnotherComputer(useHosts.getState().state)) {
    useSpaceLimits.setState({ caps: {}, spends: {} })
    return
  }
  if (useApp.getState().conn.status !== 'open') return
  try {
    const parsed = parseSpaceLimits(await client.request('usage.space_limits.request', {}, 60_000))
    if (parsed && !onAnotherComputer(useHosts.getState().state)) useSpaceLimits.setState(parsed)
  } catch {}
}

export function useSpaceLimitsLive(): SpaceLimits {
  const conn = useApp((s) => s.conn)
  const remote = useHosts((s) => onAnotherComputer(s.state))
  useEffect(() => {
    if (remote) {
      useSpaceLimits.setState({ caps: {}, spends: {} })
      return
    }
    if (conn.status !== 'open') return
    void refreshSpaceLimits()
    const timer = setInterval(() => void refreshSpaceLimits(), 60_000)
    return () => clearInterval(timer)
  }, [conn, remote])
  return useSpaceLimits()
}

export function capWords(limits: SpaceLimits, home: string | undefined): string[] {
  if (!home) return []
  const s = limits.spends[home]
  if (s) {
    const words = [tf('${} of ${} this month', s.spent.toFixed(2), s.cap.toFixed(0))]
    if (s.spent >= s.cap) words.push(t('limit reached'))
    return words
  }
  const cap = limits.caps[home]
  return cap ? [tf('limit ${} a month', cap.toFixed(0))] : []
}

export function SpaceCapDialog({ home, name, onClose }: { home: string; name: string; onClose: () => void }) {
  const { caps, spends } = useSpaceLimits()
  const current = caps[home]
  const spend = spends[home]
  const [value, setValue] = useState(current ? String(current) : '')
  const [error, setError] = useState<string | null>(null)
  const apply = (cap: number | null) => {
    if (onAnotherComputer(useHosts.getState().state)) {
      notify(t('Switch back to this computer to change its space limits'), 'error')
      return
    }
    onClose()
    void client
      .request('usage.space_cap.set.request', { home, cap }, 60_000)
      .then((res) => {
        const parsed = parseSpaceLimits(res)
        if (parsed) useSpaceLimits.setState(parsed)
        else void refreshSpaceLimits()
      })
      .catch((err) => {
        notify((err as Error).message || String(err), 'error')
      })
  }
  const save = () => {
    const c = Number.parseFloat(value.trim().replace(/^\$/, ''))
    if (Number.isFinite(c) && c > 0) apply(c)
    else setError(t('A limit is an amount of dollars, more than 0'))
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex flex-col gap-4 sm:max-w-none" style={{ width: 'min(468px, calc(100vw - 48px))' }}>
        <DialogHeader>
          <DialogTitle>{tf('Monthly limit of “{}”', name)}</DialogTitle>
          <DialogDescription className="text-[12px] leading-[19px] text-muted-foreground">
            {t(
              'What the conversations of this space may cost a calendar month, at API list prices. Past it, the devices it is shared with cannot send messages or start conversations there until the next month; reading stays, and this Mac is not limited.',
            )}
          </DialogDescription>
        </DialogHeader>
        {spend && <p className="text-[12px]">{tf('Used this month: ${}', spend.spent.toFixed(2))}</p>}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
          <span className="text-[14px] text-muted-foreground">$</span>
          <Input
            autoFocus
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setError(null)
            }}
            placeholder={t('e.g. 50')}
            className="flex-1"
          />
          <span className="text-[12px] text-muted-foreground">{t('a month')}</span>
        </form>
        {error && <p className="text-[12px] text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t('Cancel')}
          </Button>
          {current !== undefined && (
            <Button variant="secondary" onClick={() => apply(null)}>
              {t('Remove limit')}
            </Button>
          )}
          <Button onClick={save}>{t('Save')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
