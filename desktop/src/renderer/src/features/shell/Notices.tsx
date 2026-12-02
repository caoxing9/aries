import { Info, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { t, tn } from '@/i18n'
import { cn } from '@/lib/utils'
import { dismissNotice, runNoticeAction, useNotice } from '@/store/notice'

/**
 * The notice over the main surface: a card centred
 * at its top, under the title row and clear of the composer, with Undo when
 * it has an action and a close button. `top`: the title row's height.
 */
export function NoticeBar({ top = 40 }: { top?: number }) {
  const notice = useNotice((s) => s.notice)
  if (!notice) return null
  return (
    <div className="pointer-events-none absolute inset-x-0 z-40 flex justify-center" style={{ top: top + 8 + 64 }}>
      <div
        role="status"
        data-testid="notice"
        className="pointer-events-auto flex max-w-[420px] min-w-[240px] items-center gap-2 rounded-lg border bg-popover py-2 pr-1 pl-3 shadow-lg animate-in fade-in-0 slide-in-from-top-1"
      >
        <Info
          className={cn('size-[15px] shrink-0', notice.tone === 'error' ? 'text-destructive' : 'text-muted-foreground')}
        />
        <span className="line-clamp-2 min-w-0 flex-1 text-[12px] text-foreground">{tn(notice.message)}</span>
        {notice.action && (
          <Button variant="outline" size="xs" className="h-7 px-2.5 text-[12px]" onClick={runNoticeAction}>
            {t(notice.action.label)}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('Close')}
          className="text-muted-foreground"
          onClick={() => dismissNotice()}
        >
          <X className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}
