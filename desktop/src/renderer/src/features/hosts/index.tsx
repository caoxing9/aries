// Phones and hosts: a command for each host, and the pairing request a
// phone makes, shown wherever the app is (a root of its own over the window,
// so no screen has to hold it). Pairing, devices, spaces and other computers
// are in Settings › Connections.

import { createRoot } from 'react-dom/client'
import { t } from '@/i18n'
import { registerCommands } from '@/lib/registry'
import { notify, showPage } from '@/store/app'
import { BorrowAskDialog, startBorrowClient } from './borrow'
import { PairingRequestDialog } from './dialogs'
import { startHostsClient, useHosts } from './store'

registerCommands([
  {
    id: 'hosts.pair',
    label: 'Pair a device',
    group: 'Settings',
    keywords: ['qr', 'iphone', 'phone', 'pair'],
    run: () => showPage('settings', { tab: 'connections', pair: String(Date.now()) }),
  },
])

// Switching to each host from the palette, as the list of hosts changes.
useHosts.subscribe((s, before) => {
  if (s.state === before.state || !s.state) return
  const all = [...s.state.spaces, ...s.state.hosts]
  registerCommands(
    all.map((h) => ({
      id: `hosts.switch.${h.id ?? 'mac'}`,
      label: `Switch to ${h.name}`,
      group: 'Settings',
      keywords: ['host', 'computer', 'space'],
      when: () => {
        const now = useHosts.getState().state
        const found = now && [...now.spaces, ...now.hosts].find((x) => x.id === h.id)
        return !!found && !found.current
      },
      run: () => void window.aries.hosts.switchTo(h.id),
    })),
  )
})

/**
 * A pairing link opened (scanned on another Mac, clicked in a message):
 * that computer is connected to, saved first when it is new.
 */
function openPairingLink(url: string): void {
  if (!/^(aries|victor):\/\/(pair|relay)/.test(url)) return
  void window.aries.hosts.add('', url, '').then(() => notify(t('Paired')))
}

if (typeof document !== 'undefined' && window.aries?.hosts) {
  window.aries.onOpenUrl?.(openPairingLink)
  const mount = document.createElement('div')
  mount.id = 'aries-hosts-overlay'
  document.body.appendChild(mount)
  createRoot(mount).render(
    <>
      <PairingRequestDialog />
      <BorrowAskDialog />
    </>,
  )
  startHostsClient()
  startBorrowClient()
}
