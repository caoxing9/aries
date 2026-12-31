import { t, tf } from '@/i18n'
import type { SystemNotification } from '../../../../shared/bridge'
import { onServiceEvent } from '@/store/app'
import { systemSoundHeard, useSettings } from '@/store/settings'

interface Notifier {
  notify(notification: SystemNotification): Promise<void>
}

export function notifySignedOut(bridge: Notifier): void {
  onServiceEvent('plugin.signed_out', (payload) => {
    const settings = useSettings.getState()
    if (!settings.notifyOnAttention) return
    const { pluginId, name } = payload as { pluginId?: string; name?: string }
    if (!pluginId) return
    void bridge.notify({
      title: tf('{} is signed out', name ?? pluginId),
      body: t('Sign in again under Integrations: messages held back are then sent'),
      tag: `signed-out:${pluginId}`,
      silent: !systemSoundHeard(settings.alertSound),
    })
  })
}
