// electron-updater gives up on a request once nothing has come for a while (a minute), but it starts that clock on
// the request's `socket` event, and Electron's `net`, which it uses, never sends one. A request left unanswered (a
// Mac asleep mid-check, a network gone) then held that check, and with it every later one, for as long as the app
// ran: a newer release was never looked for again. `failWhenStalled` is that clock without the socket.

import type { EventEmitter } from 'node:events'

/** Enough of Electron's `ClientRequest`. */
export interface StallableRequest extends EventEmitter {
  abort(): void
}

/**
 * Aborts `request` and tells `fail` once nothing has come for `timeout` ms: no answer yet, or a body that stopped.
 * Each piece of the body starts the clock again; the end of the body, or of the request (an error, an abort), stops it.
 */
export function failWhenStalled(request: StallableRequest, fail: (error: Error) => void, timeout: number): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => clearTimeout(timer)
  const wait = () => {
    stop()
    timer = setTimeout(() => {
      request.abort()
      fail(new Error('Request timed out'))
    }, timeout)
  }
  wait()
  request.on('response', (response: EventEmitter) => {
    wait()
    // Only watched: electron-updater has piped the body already, in its own handler, which runs first.
    response.on('data', wait)
    for (const end of ['end', 'error', 'aborted']) response.on(end, stop)
  })
  // Not on its `close`: Electron's request, a stream written to, says it as soon as it is sent.
  for (const end of ['error', 'abort']) request.on(end, stop)
}
