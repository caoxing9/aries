import type { AriesBridge } from '../shared/bridge'
import type { IslandBridge } from '../shared/island'

declare global {
  interface Window {
    aries: AriesBridge
    island?: IslandBridge
  }
}

export {}
