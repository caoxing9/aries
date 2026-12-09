// The menu bar: Aries, File, Edit, View, Window, Help. The system's own
// items use their roles; the app's actions are sent to the renderer as a
// `menu` message with a command id, and the renderer runs the registry
// command with that id (`lib/registry.ts`, `features/shell/commands.ts`).
// It goes to the window in front; with none, the main one comes forward.
//
// The ids sent, and their shortcuts:
//
//   settings.open       ⌘,     Aries › Settings…
//   workspace.new       ⌘N     File › New Workspace
//   conversation.new    ⌘T     File › New Conversation
//   project.add         ⇧⌘O    File › Add Project…
//   palette.open        ⌘K     View › Command Palette…
//   sidebar.toggle      ⌘B     View › Toggle Sidebar
//   navigate.back       ⌘[     View › Back
//   navigate.forward    ⌘]     View › Forward
//   text.reset          ⌘0     View › Actual Size (the text size back to 14)
//   text.larger         ⌘+ ⌘=  View › Zoom In (the text size, a point up)
//   text.smaller        ⌘-     View › Zoom Out (a point down)
//   diagnostics.copy           Help › Copy Diagnostics
//   feedback.open              Help › Report an Issue…
//   app.quit            ⌘Q     Aries › Quit Aries (asks twice: the page shows the hint)
//
// On macOS a shortcut reaches the page first: a feature that handles the
// same keys itself (and calls `preventDefault`) keeps them, and the menu's
// item is not run twice.

import { join } from 'node:path'
import { app, Menu, type MenuItemConstructorOptions, shell } from 'electron'
import type { UpdateState } from '../shared/bridge'
import { onLanguage, t, tf } from './i18n'
import { serviceHome } from './service'
import { checkForUpdatesFromMenu, installUpdate, onUpdateState, updateState } from './updates'
import { focusedWindow, mainWindow, sendToWindow, showMainWindow } from './window'

const REPOSITORY = 'https://github.com/caoxing9/aries'

/** An item that asks the renderer to run the command `id`. */
function command(
  id: string,
  label: string,
  accelerator?: string,
  extra: Partial<MenuItemConstructorOptions> = {},
): MenuItemConstructorOptions {
  return {
    id,
    label: t(label),
    accelerator,
    click: () => sendToWindow(focusedWindow() ?? showMainWindow(), 'menu', id),
    ...extra,
  }
}

/** "Check for Updates…", or what is downloading; with an update ready, "Restart to Update" above it. */
function updateItems(): MenuItemConstructorOptions[] {
  const state = updateState()
  const downloading = (version: string): MenuItemConstructorOptions => ({
    label: tf('Downloading Aries {}…', version),
    enabled: false,
  })
  const check: MenuItemConstructorOptions = {
    label: t('Check for Updates…'),
    click: () => void checkForUpdatesFromMenu(),
  }
  if (state.status === 'downloading') return [downloading(state.version ?? '')]
  if (state.status !== 'ready') return [check]
  return [
    { label: tf('Restart to Update to {}', state.version ?? ''), click: () => installUpdate() },
    state.fetching ? downloading(state.fetching) : check,
  ]
}

function template(): MenuItemConstructorOptions[] {
  const mac = process.platform === 'darwin'
  const name = app.name
  return [
    ...(mac
      ? [
          {
            label: name,
            submenu: [
              { role: 'about', label: tf('About {}', name) },
              ...updateItems(),
              { type: 'separator' },
              command('settings.open', 'Settings…', 'CmdOrCtrl+,'),
              { type: 'separator' },
              { role: 'services', label: t('Services') },
              { type: 'separator' },
              { role: 'hide', label: tf('Hide {}', name) },
              { role: 'hideOthers', label: t('Hide Others') },
              { role: 'unhide', label: t('Show All') },
              { type: 'separator' },
              {
                label: tf('Quit {}', name),
                accelerator: 'CmdOrCtrl+Q',
                // Asked twice, as Chrome does: the page shows "Press ⌘Q again to quit Aries".
                click: () => {
                  // Not with the window put away: nothing would show the hint.
                  const window = focusedWindow() ?? mainWindow()
                  if (window?.isVisible()) sendToWindow(window, 'menu', 'app.quit')
                  else app.quit()
                },
              },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: t('File'),
      submenu: [
        command('workspace.new', 'New Workspace', 'CmdOrCtrl+N'),
        command('conversation.new', 'New Conversation', 'CmdOrCtrl+T'),
        { type: 'separator' },
        command('project.add', 'Add Project…', 'Shift+CmdOrCtrl+O'),
        { type: 'separator' },
        mac ? { role: 'close', label: t('Close Window') } : { role: 'quit', label: t('Quit') },
      ],
    },
    {
      label: t('Edit'),
      submenu: [
        { role: 'undo', label: t('Undo') },
        { role: 'redo', label: t('Redo') },
        { type: 'separator' },
        { role: 'cut', label: t('Cut') },
        { role: 'copy', label: t('Copy') },
        { role: 'paste', label: t('Paste') },
        { role: 'pasteAndMatchStyle', label: t('Paste and Match Style') },
        { role: 'delete', label: t('Delete') },
        { role: 'selectAll', label: t('Select All') },
        ...(mac
          ? ([
              { type: 'separator' },
              {
                label: t('Speech'),
                submenu: [
                  { role: 'startSpeaking', label: t('Start Speaking') },
                  { role: 'stopSpeaking', label: t('Stop Speaking') },
                ],
              },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: t('View'),
      submenu: [
        command('palette.open', 'Command Palette…', 'CmdOrCtrl+K'),
        command('sidebar.toggle', 'Toggle Sidebar', 'CmdOrCtrl+B'),
        { type: 'separator' },
        command('navigate.back', 'Back', 'CmdOrCtrl+['),
        command('navigate.forward', 'Forward', 'CmdOrCtrl+]'),
        { type: 'separator' },
        // The text size (Settings › Appearance), not Chromium's page zoom:
        // the setting is kept, and the title bar follows it.
        command('text.reset', 'Actual Size', 'CmdOrCtrl+0'),
        command('text.larger', 'Zoom In', 'CmdOrCtrl+Plus'),
        // ⌘= as well, the key + is on without Shift.
        command('text.larger', 'Zoom In', 'CmdOrCtrl+=', {
          id: 'text.larger.equal',
          visible: false,
          acceleratorWorksWhenHidden: true,
        }),
        command('text.smaller', 'Zoom Out', 'CmdOrCtrl+-'),
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('Toggle Full Screen') },
        // Reload and the inspector: in development, or on demand.
        ...(!app.isPackaged || process.env.ARIES_DEVTOOLS
          ? ([
              { type: 'separator' },
              { role: 'reload', label: t('Reload') },
              { role: 'toggleDevTools', label: t('Toggle Developer Tools') },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      role: 'windowMenu',
      label: t('Window'),
      submenu: [
        { role: 'minimize', label: t('Minimize') },
        { role: 'zoom', label: t('Zoom') },
        ...(mac
          ? ([
              { type: 'separator' },
              { role: 'front', label: t('Bring All to Front') },
              { type: 'separator' },
              { role: 'window' },
            ] satisfies MenuItemConstructorOptions[])
          : [{ role: 'close', label: t('Close Window') } satisfies MenuItemConstructorOptions]),
      ],
    },
    {
      role: 'help',
      label: t('Help'),
      submenu: [
        { label: tf('{} on GitHub', name), click: () => void shell.openExternal(REPOSITORY) },
        command('feedback.open', 'Report an Issue…'),
        { type: 'separator' },
        command('diagnostics.copy', 'Copy Diagnostics'),
        { label: t('Show Service Log'), click: () => shell.showItemInFolder(join(serviceHome(), 'service.log')) },
      ],
    },
  ]
}

export function setUpMenu(): void {
  const build = () => Menu.setApplicationMenu(Menu.buildFromTemplate(template()))
  build()
  // In the page's language, built again when it changes.
  onLanguage(build)
  // "Check for Updates…" becomes "Restart to Update" and back, with the version it is at.
  const shown = (state: UpdateState) =>
    [
      state.status,
      'version' in state ? state.version : '',
      state.status === 'ready' ? (state.fetching ?? '') : '',
    ].join(' ')
  let last = shown(updateState())
  onUpdateState((state) => {
    if (shown(state) === last) return
    last = shown(state)
    build()
  })
}
