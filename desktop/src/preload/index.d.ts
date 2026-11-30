import type { SophonBridge } from '../shared/bridge'

declare global {
  interface Window {
    sophon: SophonBridge
  }
}

export {}
