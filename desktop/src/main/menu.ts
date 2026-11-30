// The menu bar: Sophon, File, Edit, View, Window, Help. The system's own
// items use their roles; the app's actions are sent to the renderer as a
// `menu` message with a command id, and the renderer runs the registry
// command with that id (`lib/registry.ts`, `features/shell/commands.ts`).
//
// The ids sent, and their shortcuts:
//
//   settings.open       ⌘,     Sophon › Settings…
//   workspace.new       ⌘N     File › New Workspace
//   conversation.new    ⌘T     File › New Conversation
//   project.add         ⇧⌘O    File › Add Project…
//   palette.open        ⌘K     View › Command Palette…
//   sidebar.toggle      ⌘B     View › Toggle Sidebar
//   navigate.back       ⌘[     View › Back
//   navigate.forward    ⌘]     View › Forward
//   diagnostics.copy           Help › Copy Diagnostics
//
// On macOS a shortcut reaches the page first: a feature that handles the
// same keys itself (and calls `preventDefault`) keeps them, and the menu's
// item is not run twice.

import { join } from 'node:path'
import { app, Menu, type MenuItemConstructorOptions, shell } from 'electron'
import { serviceHome } from './service'
import { checkForUpdatesFromMenu, installUpdate, onUpdateState, updateState } from './updates'
import { sendToRenderer, showMainWindow } from './window'

const REPOSITORY = 'https://github.com/caoxing9/sophon'

/** An item that asks the renderer to run the command `id`. */
function command(id: string, label: string, accelerator?: string, extra: Partial<MenuItemConstructorOptions> = {}): MenuItemConstructorOptions {
  return {
    id,
    label,
    accelerator,
    click: () => {
      showMainWindow()
      sendToRenderer('menu', id)
    },
    ...extra,
  }
}

function updateItem(): MenuItemConstructorOptions {
  const state = updateState()
  if (state.status === 'ready') return { label: `Restart to Update to ${state.version}`, click: () => installUpdate() }
  if (state.status === 'downloading') return { label: `Downloading Sophon ${state.version}…`, enabled: false }
  return { label: 'Check for Updates…', click: () => void checkForUpdatesFromMenu() }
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
              { role: 'about', label: `About ${name}` },
              updateItem(),
              { type: 'separator' },
              command('settings.open', 'Settings…', 'CmdOrCtrl+,'),
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide', label: `Hide ${name}` },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit', label: `Quit ${name}` },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: 'File',
      submenu: [
        command('workspace.new', 'New Workspace', 'CmdOrCtrl+N'),
        command('conversation.new', 'New Conversation', 'CmdOrCtrl+T'),
        { type: 'separator' },
        command('project.add', 'Add Project…', 'Shift+CmdOrCtrl+O'),
        { type: 'separator' },
        mac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        ...(mac
          ? ([
              { type: 'separator' },
              { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: 'View',
      submenu: [
        command('palette.open', 'Command Palette…', 'CmdOrCtrl+K'),
        command('sidebar.toggle', 'Toggle Sidebar', 'CmdOrCtrl+B'),
        { type: 'separator' },
        command('navigate.back', 'Back', 'CmdOrCtrl+['),
        command('navigate.forward', 'Forward', 'CmdOrCtrl+]'),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        // Reload and the inspector: in development, or on demand.
        ...(!app.isPackaged || process.env.SOPHON_DEVTOOLS
          ? ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      role: 'windowMenu',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(mac
          ? ([{ type: 'separator' }, { role: 'front' }, { type: 'separator' }, { role: 'window' }] satisfies MenuItemConstructorOptions[])
          : [{ role: 'close' } satisfies MenuItemConstructorOptions]),
      ],
    },
    {
      role: 'help',
      submenu: [
        { label: `${name} on GitHub`, click: () => void shell.openExternal(REPOSITORY) },
        { label: 'Report an Issue…', click: () => void shell.openExternal(`${REPOSITORY}/issues/new`) },
        { type: 'separator' },
        command('diagnostics.copy', 'Copy Diagnostics'),
        { label: 'Show Service Log', click: () => shell.showItemInFolder(join(serviceHome(), 'service.log')) },
      ],
    },
  ]
}

export function setUpMenu(): void {
  const build = () => Menu.setApplicationMenu(Menu.buildFromTemplate(template()))
  build()
  // "Check for Updates…" becomes "Restart to Update" and back.
  let last = updateState().status
  onUpdateState((state) => {
    if (state.status === last) return
    last = state.status
    build()
  })
}
