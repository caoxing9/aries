import { lazy, Suspense } from 'react'
import { usePages } from './store'

const LazyPaletteBody = lazy(() => import('./PaletteBody').then((m) => ({ default: m.PaletteBody })))

export function Palette() {
  const open = usePages((s) => s.paletteOpen)
  if (!open) return null
  return (
    <Suspense fallback={null}>
      <LazyPaletteBody />
    </Suspense>
  )
}
