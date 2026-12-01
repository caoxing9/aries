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
