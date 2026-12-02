// The Dock's icon (Settings › Appearance › App icon): the magic circle in
// another colour, while the app runs. The bundle's own icon (Finder,
// Launchpad, the Dock when Aries is closed) stays: changing it would break
// the app's signature. The choice is kept in the prefs so the Dock shows it
// as the app starts, before the window's page has loaded.

import { join } from 'node:path'
import { app, ipcMain, nativeImage } from 'electron'
import { type AppIconId, DEFAULT_APP_ICON, isAppIconId } from '@aries/core/appIcons'
import { readPrefs, writePrefs } from './prefs'

/** The icons, 512 across: `resources/app-icons` here, `Contents/Resources/app-icons` packaged. */
const iconPath = (id: AppIconId) =>
  app.isPackaged
    ? join(process.resourcesPath, 'app-icons', `${id}.png`)
    : join(app.getAppPath(), 'resources', 'app-icons', `${id}.png`)

let shown: AppIconId = DEFAULT_APP_ICON

function show(id: AppIconId): void {
  if (!app.dock || id === shown) return
  const image = nativeImage.createFromPath(iconPath(id))
  if (image.isEmpty()) {
    console.error(`no app icon at ${iconPath(id)}`)
    return
  }
  app.dock.setIcon(image)
  shown = id
}

export function setUpAppIcon(): void {
  const kept = readPrefs().appIcon
  if (isAppIconId(kept)) show(kept)
  ipcMain.on('app:icon', (_event, id: unknown) => {
    if (!isAppIconId(id)) return
    show(id)
    if (readPrefs().appIcon !== id) writePrefs({ appIcon: id })
  })
}
