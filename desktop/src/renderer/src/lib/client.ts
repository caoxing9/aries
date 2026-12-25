import type { Opener } from '@aries/core/client'
import type { EndpointResult } from '../../../shared/bridge'

export { type ConnState, type EventListener, ServiceClient, ServiceError } from '@aries/core/client'

export function loopback(endpoint: () => Promise<EndpointResult>): Opener {
  return async () => {
    const found = await endpoint()
    if (!found.ok) throw new Error(found.error)
    const { url, token } = found.endpoint
    const socket = new WebSocket(url)
    socket.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error('Could not reach the service'))
    })
    const closed = new Promise<void>((resolve) => {
      socket.onclose = () => resolve()
    })
    return {
      url,
      via: 'local',
      hello: {
        type: 'hello',
        protocolVersion: 1,
        capabilities: { compaction_status: true, todo_interactive: true },
        auth: { kind: 'localCredential', token },
      },
      link: {
        send: (frame) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(frame as string | Uint8Array<ArrayBuffer>)
        },
        onFrame: (listener) => {
          socket.onmessage = (event) =>
            listener(event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : String(event.data))
        },
        close: () => socket.close(),
        closed,
      },
    }
  }
}
