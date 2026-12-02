import { CircleAlert, X } from 'lucide-react'
import { t, tn } from '@/i18n'
import { dismissNotice, runNoticeAction, useNotice } from '@/store/notice'

/**
 * The notice over the main surface: a small pill in the text's colour (dark,
 * or light in dark mode), centred near its top, under the title row and clear
 * of the composer, so it reads as on top of the conversation rather than in
 * it. One control at its end: the action (Undo) when it has one, else a close
 * button; an error has a mark before its message. `top`: the title row's height.
 */
export function NoticeBar({ top = 40 }: { top?: number }) {
  const notice = useNotice((s) => s.notice)
  if (!notice) return null
  const error = notice.tone === 'error'
  const message = tn(notice.message)
  return (
    <div className="pointer-events-none absolute inset-x-0 z-40 flex justify-center px-4" style={{ top: top + 8 + 64 }}>
      <div
        // A new notice comes in afresh, even over the one before.
        key={notice.id}
        role={error ? 'alert' : 'status'}
        data-testid="notice"
        className="pointer-events-auto flex max-w-[480px] min-w-0 items-center gap-2 rounded-xl bg-foreground py-1 pr-1 pl-3.5 text-[13px] leading-[18px] text-background shadow-lg animate-in fade-in-0 slide-in-from-top-2 zoom-in-95 duration-200"
      >
        {error && <CircleAlert className="size-3.5 shrink-0 text-[#e5675a] dark:text-[#b53333]" />}
        <span className="line-clamp-2 min-w-0 py-[5px]" title={message}>
          {message}
        </span>
        {notice.action ? (
          <>
            <span aria-hidden className="h-3.5 w-px shrink-0 bg-background/25" />
            <button
              type="button"
              className="h-7 shrink-0 rounded-lg px-2 font-semibold outline-none hover:bg-background/15 focus-visible:ring-2 focus-visible:ring-background/40"
              onClick={runNoticeAction}
            >
              {t(notice.action.label)}
            </button>
          </>
        ) : (
          <button
            type="button"
            aria-label={t('Close')}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-background/60 outline-none hover:bg-background/15 hover:text-background focus-visible:ring-2 focus-visible:ring-background/40"
            onClick={() => dismissNotice()}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
