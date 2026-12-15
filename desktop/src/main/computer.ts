// Computer use (Settings › Computer use; the service's `computer.rs`): on a
// Mac the agents' Cua Driver runs embedded, acting with Aries's own
// Accessibility and Screen Recording grants. These are asked for and
// checked here, as only the app can.

import { app, BrowserWindow, desktopCapturer, ipcMain, shell, systemPreferences } from 'electron'

import { showGrantDock } from './grantDock'
import { t } from './i18n'

const PANE = 'x-apple.systempreferences:com.apple.preference.security'

export interface ComputerPermissions {
  /** Whether this computer asks for these grants at all (a Mac). */
  mac: boolean
  accessibility: boolean
  screenRecording: boolean
}

function permissions(): ComputerPermissions {
  if (process.platform !== 'darwin') return { mac: false, accessibility: true, screenRecording: true }
  return {
    mac: true,
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screenRecording: systemPreferences.getMediaAccessStatus('screen') === 'granted',
  }
}

ipcMain.handle('computer:permissions', () => permissions())

/** Tells the pages a grant came, so Settings shows it without waiting to be in front again. */
function changed(): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('computer:permissionsChanged', permissions())
}

ipcMain.handle('computer:ask', async (_event, which: unknown) => {
  if (process.platform !== 'darwin') return permissions()
  if (which === 'accessibility') {
    // Not macOS's own prompt: the pane, with Aries to drag into its list.
    if (!systemPreferences.isTrustedAccessibilityClient(false)) {
      await shell.openExternal(`${PANE}?Privacy_Accessibility`)
      void showGrantDock(t('Accessibility'), () => systemPreferences.isTrustedAccessibilityClient(false), changed)
    }
  } else if (which === 'screenRecording') {
    // Asking for the screen's sources is what puts Aries in the list.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      await shell.openExternal(`${PANE}?Privacy_ScreenCapture`)
      void showGrantDock(
        t('Screen Recording'),
        () => systemPreferences.getMediaAccessStatus('screen') === 'granted',
        changed,
      )
    }
  }
  return permissions()
})

/** OpenSkydive (github.com/caoxing9/openskydive), the voice capsule that works the Mac's apps. */
const SKYDIVE_SITE = 'https://caoxing9.github.io/openskydive/'

// The sidebar's capsule button: brings up or puts away OpenSkydive's capsule
// through its `openskydive://` link; where it isn't installed, its page.
// Whether it was there to answer.
ipcMain.handle('computer:skydive', async () => {
  if (process.platform !== 'darwin') return false
  if (app.getApplicationNameForProtocol('openskydive://')) {
    await shell.openExternal('openskydive://toggle')
    return true
  }
  await shell.openExternal(SKYDIVE_SITE)
  return false
})
