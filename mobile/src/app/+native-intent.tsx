// Links that open the app: a pairing link (`sophon://pair?…`, the QR code
// scanned with the system camera, or tapped) pairs the computer, or
// switches to it when it is paired already; then the home screen.

import { parsePairingLink } from '@sophon/bridge/links'
import { addHost, loadHosts, useHosts } from '@/lib/hosts'
import { notify } from '@/lib/notice'

export async function redirectSystemPath({ path }: { path: string; initial: boolean }): Promise<string> {
  try {
    if (parsePairingLink(path)) {
      if (!useHosts.getState().ready) await loadHosts()
      addHost(path)
      notify('Paired')
      return '/'
    }
  } catch {}
  return path
}
