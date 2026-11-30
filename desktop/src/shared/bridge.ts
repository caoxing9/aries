// What the preload script hands the renderer (`window.sophon`): the
// renderer talks to the service itself, over its WebSocket; the main
// process only finds it, starts it and does what needs the system.

export interface ServiceEndpoint {
  /** `ws://127.0.0.1:<port>/ws` */
  url: string
  /** The local credential the service wrote for this run. */
  token: string
  /** The service's home directory. */
  home: string
}

export type EndpointResult = { ok: true; endpoint: ServiceEndpoint } | { ok: false; error: string }

export interface SophonBridge {
  platform: string
  /** Starts the service when it is not running, then reads where it listens. */
  endpoint(): Promise<EndpointResult>
  /** Opens a URL in the default browser (http, https and mailto only). */
  openExternal(url: string): Promise<void>
  /** Shows a file or folder in the Finder. */
  revealPath(path: string): Promise<void>
  /** Asks for a folder; `null` when the dialog was cancelled. */
  pickFolder(): Promise<string | null>
  /** Claude Code sessions running in the background on this Mac (`claude agents --json`). */
  claudeBackgroundSessions(): Promise<string[]>
  /** Stops one there (`claude stop`); its conversation is kept. */
  claudeStop(session: string): Promise<{ ok: true } | { ok: false; error: string }>
}
