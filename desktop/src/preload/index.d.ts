import type { AriesBridge } from '../shared/bridge'

declare global {
  interface Window {
    aries: AriesBridge
  }
}

export {}
