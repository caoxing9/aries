// What core uses of the platforms (both the Mac app's Chromium and the
// phone's Hermes have them), declared for its own check, which runs with
// no DOM or Node types so that it uses nothing else of theirs.

declare class TextEncoder {
  encode(input?: string): Uint8Array
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean })
  decode(input?: Uint8Array): string
}

declare function setTimeout(callback: () => void, ms?: number): number
declare function clearTimeout(id: number | undefined): void
declare function setInterval(callback: () => void, ms?: number): number
declare function clearInterval(id: number | undefined): void

declare const console: {
  error(...args: unknown[]): void
  warn(...args: unknown[]): void
  log(...args: unknown[]): void
}
