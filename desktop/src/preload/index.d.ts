import type { AriesBridge } from '../shared/bridge'
import type { IslandBridge } from '../shared/island'

declare global {
  interface Window {
    aries: AriesBridge
    /** Only on the island's page (`src/preload/island.ts`). */
    island?: IslandBridge
  }
}

export {}
