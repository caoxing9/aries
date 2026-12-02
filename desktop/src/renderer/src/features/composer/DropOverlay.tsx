// While files are dragged over the window: the whole main area marked as
// where they go (the window takes them anywhere, `attach.ts`). It lets the
// pointer through, so the drop still lands on the window.

import { Upload } from 'lucide-react'
import { t } from '@/i18n'
import { useComposerUi } from './attach'

export function DropOverlay() {
  const shown = useComposerUi((s) => s.dropping && s.shown !== null)
  if (!shown) return null
  return (
    <div
      data-testid="drop-overlay"
      className="pointer-events-none absolute inset-2 z-40 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-primary bg-background/85 text-primary backdrop-blur-[2px]"
    >
      <Upload className="size-7" />
      <span className="text-sm font-medium">{t('Drop files or folders to add them')}</span>
    </div>
  )
}
