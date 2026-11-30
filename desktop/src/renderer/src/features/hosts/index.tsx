// Phones and hosts: the Devices & hosts page, a command for each host, and
// the pairing request a phone makes, shown wherever the app is (a root of
// its own over the window, so no screen has to hold it).

import { MonitorSmartphone } from 'lucide-react'
import { createRoot } from 'react-dom/client'
import { registerCommands, registerPage } from '@/lib/registry'
import { notify, showPage } from '@/store/app'
import { PairingRequestDialog } from './dialogs'
import { HostsPage } from './HostsPage'
import { startHostsClient, useHosts } from './store'

registerPage({
  id: 'hosts',
  label: 'Devices & hosts',
  icon: <MonitorSmartphone />,
  component: HostsPage,
  sidebarOrder: 80,
})

registerCommands([{ id: 'hosts.pair', label: 'Pair a phone…', group: 'Devices & hosts', keywords: ['qr', 'iphone', 'pair'], run: () => showPage('hosts') }])

// Switching to each host from the palette, as the list of hosts changes.
useHosts.subscribe((s, before) => {
  if (s.state === before.state || !s.state) return
  const all = [...s.state.spaces, ...s.state.hosts]
  registerCommands(
    all.map((h) => ({
      id: `hosts.switch.${h.id ?? 'mac'}`,
      label: `Switch to ${h.name}`,
      group: 'Devices & hosts',
      keywords: ['host', 'computer', 'space'],
      when: () => {
        const now = useHosts.getState().state
        const found = now && [...now.spaces, ...now.hosts].find((x) => x.id === h.id)
        return !!found && !found.current
      },
      run: () => void window.sophon.hosts.switchTo(h.id),
    })),
  )
})

/**
 * A pairing link opened (scanned on another Mac, clicked in a message):
 * that computer is connected to, saved first when it is new.
 */
function openPairingLink(url: string): void {
  if (!/^(sophon|victor):\/\/(pair|relay)/.test(url)) return
  void window.sophon.hosts.add('', url, '').then(() => notify('Paired'))
}

if (typeof document !== 'undefined' && window.sophon?.hosts) {
  window.sophon.onOpenUrl?.(openPairingLink)
  const mount = document.createElement('div')
  mount.id = 'sophon-hosts-overlay'
  document.body.appendChild(mount)
  createRoot(mount).render(<PairingRequestDialog />)
  startHostsClient()
}
