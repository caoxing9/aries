import { Dialog as D } from 'radix-ui'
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
