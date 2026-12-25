import { PaletteBody } from './PaletteBody'
import { usePages } from './store'

export function Palette() {
  const open = usePages((s) => s.paletteOpen)
  if (!open) return null
  return <PaletteBody />
}
