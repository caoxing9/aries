import { Dialog as D } from 'radix-ui'
import type { ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'

/** A picture, large, over everything; Esc or a click puts it away. */
export function ImageViewer({ url, onClose }: { url: string | null; onClose: () => void }) {
  return (
    <D.Root open={!!url} onOpenChange={(open) => !open && onClose()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]" onClick={onClose} />
        <D.Content
          className="fixed top-1/2 left-1/2 z-50 max-h-[88vh] max-w-[88vw] -translate-x-1/2 -translate-y-1/2 outline-none"
          onClick={onClose}
        >
          <D.Title className="sr-only">{t('Picture')}</D.Title>
          <D.Description className="sr-only">{t('The picture, full size')}</D.Description>
          {url && <img src={url} alt="" className="max-h-[88vh] max-w-[88vw] rounded-lg object-contain shadow-2xl" />}
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

/**
 * A picture's chip with the picture under the pointer, as Claude's: held
 * over it a moment, the picture shows above it, as large as fits a card
 * (pressing the chip shows it full size, as the chip says).
 */
export function PictureHover({ url, name, children }: { url?: string; name: string; children: ReactNode }) {
  if (!url) return <>{children}</>
  return (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {/* The arrow (the tooltip's dark one, in a span of its own) hidden: a card, not a tip. */}
      <TooltipContent
        side="top"
        className="flex max-w-none flex-col items-center gap-1.5 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-lg [&>span]:hidden"
      >
        <img src={url} alt={name} className="max-h-[220px] max-w-[320px] rounded-lg object-contain" />
        <div className="max-w-[300px] truncate px-1 pb-0.5 text-[11.5px] text-muted-foreground">{name}</div>
      </TooltipContent>
    </Tooltip>
  )
}
