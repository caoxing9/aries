// A shared space's monthly spending cap (the NSH app's `space_limits.rs`
// and its `SpaceCap` dialog): USD a calendar month, at API list prices;
// past it, the devices the space is shared with cannot send messages or
// start conversations there until the next month (the bridge refuses them,
// `src/main/usageScan.ts`). Reading stays, and this Mac is not limited.

import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'

interface SpaceLimits {
  caps: Record<string, number>
  spends: Record<string, { spent: number; cap: number }>
}

export const useSpaceLimits = create<SpaceLimits>(() => ({ caps: {}, spends: {} }))

export async function refreshSpaceLimits(): Promise<void> {
  try {
    useSpaceLimits.setState(await window.sophon.usage.spaceLimits())
  } catch {}
}

/** Keeps the caps and the spends fresh while a page shows them (the spend is measured every five minutes). */
export function useSpaceLimitsLive(): SpaceLimits {
  useEffect(() => {
    void refreshSpaceLimits()
    const timer = setInterval(() => void refreshSpaceLimits(), 60_000)
    return () => clearInterval(timer)
  }, [])
  return useSpaceLimits()
}

/** What a space's row says of its month: `$12.30 of $50 this month`, `limit reached`, or its cap alone. */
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
    onClose()
    void window.sophon.usage.setSpaceCap(home, cap).then(refreshSpaceLimits)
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
          <Button variant="secondary" className="h-9" onClick={onClose}>
            {t('Cancel')}
          </Button>
          {current !== undefined && (
            <Button variant="secondary" className="h-9" onClick={() => apply(null)}>
              {t('Remove limit')}
            </Button>
          )}
          <Button className="h-9" onClick={save}>
            {t('Save')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
