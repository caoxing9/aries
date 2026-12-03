// The Home Screen icon: the app's own or one of its alternates (the magic
// circle in other colours, slime, the pet; `app.config.ts`'s expo-alternate-app-icons). The
// system keeps the choice, so there is nothing of ours to store.

import { getAppIconName, setAlternateAppIcon, supportsAlternateIcons } from 'expo-alternate-app-icons'
import { type AppIconId, appIconOfNative, nativeIconName } from '@aries/core/appIcons'

export { APP_ICONS, type AppIconId } from '@aries/core/appIcons'

/** Settings' previews, small (`assets/app-icon/build.sh`). */
export const APP_ICON_THUMBS: Record<AppIconId, number> = {
  ember: require('../../assets/icons/thumbs/ember.png'),
  synthwave: require('../../assets/icons/thumbs/synthwave.png'),
  slime: require('../../assets/icons/thumbs/slime.png'),
  jelly: require('../../assets/icons/thumbs/jelly.png'),
  inky: require('../../assets/icons/thumbs/inky.png'),
  ivory: require('../../assets/icons/thumbs/ivory.png'),
}

export const canChangeAppIcon = (): boolean => supportsAlternateIcons

export function currentAppIcon(): AppIconId {
  try {
    return appIconOfNative(getAppIconName())
  } catch {
    return 'ember'
  }
}

/** Changes the icon; iOS says so in an alert of its own. */
export async function changeAppIcon(id: AppIconId): Promise<AppIconId> {
  return appIconOfNative(await setAlternateAppIcon(nativeIconName(id)))
}
