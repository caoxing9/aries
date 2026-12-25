declare function setTimeout(callback: () => void, ms?: number): number
declare function clearTimeout(id: number | undefined): void

declare interface AbortSignal {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void): void
  removeEventListener(type: 'abort', listener: () => void): void
}
