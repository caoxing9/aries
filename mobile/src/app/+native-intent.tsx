// Links that open the app: a pairing link (`aries://pair?…`, the QR code
// scanned with the system camera, or tapped) pairs the computer, or
// switches to it when it is paired already; then the home screen. A Live
// Activity's (`aries://chat/<agent>?host=<computer's id at the gateway>`)
// opens that conversation on its computer.

import { parsePairingLink } from '@aries/bridge/links'
import { addHost, loadHosts, useHosts } from '@/lib/hosts'
import { notify } from '@/lib/notice'
import { hostForGateway } from '@/lib/push'

export async function redirectSystemPath({ path }: { path: string; initial: boolean }): Promise<string> {
  try {
    if (parsePairingLink(path)) {
      if (!useHosts.getState().ready) await loadHosts()
      addHost(path)
      notify('Paired')
      return '/'
    }
    const chat = /^(?:aries:\/\/|\/)chat\/([^/?#]+)(?:\?([^#]*))?/.exec(path)
    if (chat) {
      const gateway = new URLSearchParams(chat[2] ?? '').get('host')
      if (gateway) {
        if (!useHosts.getState().ready) await loadHosts()
        const host = await hostForGateway(gateway)
        if (host && useHosts.getState().current !== host.id) useHosts.setState({ current: host.id })
      }
      return `/chat/${chat[1]}`
    }
  } catch {}
  return path
}
