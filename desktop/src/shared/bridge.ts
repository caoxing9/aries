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
  /** Code review: what the service does not answer. */
  review: ReviewBridge
}

export interface ReviewBridge {
  /** A commit's changed files, as `git diff-tree --numstat -z` prints them. */
  commitFiles(cwd: string, sha: string): Promise<{ ok: true; numstat: string } | { ok: false; error: string }>
}
