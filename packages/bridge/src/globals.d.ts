// What the package uses of the platforms (Node, Chromium and Hermes all
// have them), declared for its own check, which runs with no DOM or Node
// types so that it uses nothing else of theirs.

declare function setTimeout(callback: () => void, ms?: number): number
declare function clearTimeout(id: number | undefined): void

declare interface AbortSignal {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void): void
  removeEventListener(type: 'abort', listener: () => void): void
}
