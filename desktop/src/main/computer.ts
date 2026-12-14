// Computer use (Settings › Computer use; the service's `computer.rs`): on a
// Mac the agents' Cua Driver runs embedded, acting with Aries's own
// Accessibility and Screen Recording grants. These are asked for and
// checked here, as only the app can.

import { desktopCapturer, ipcMain, shell, systemPreferences } from 'electron'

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

ipcMain.handle('computer:ask', async (_event, which: unknown) => {
  if (process.platform !== 'darwin') return permissions()
  if (which === 'accessibility') {
    // Shows macOS's own prompt the first time, which opens the pane.
    if (!systemPreferences.isTrustedAccessibilityClient(true)) await shell.openExternal(`${PANE}?Privacy_Accessibility`)
  } else if (which === 'screenRecording') {
    // Asking for the screen's sources is what puts Aries in the list.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted')
      await shell.openExternal(`${PANE}?Privacy_ScreenCapture`)
  }
  return permissions()
})
