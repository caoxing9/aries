import { join } from 'node:path'
import { app, Menu, type MenuItemConstructorOptions, shell } from 'electron'
import type { UpdateState } from '../shared/bridge'
import { onLanguage, t, tf } from './i18n'
import { serviceHome } from './service'
import { checkForUpdatesFromMenu, installUpdate, onUpdateState, updateState } from './updates'
import { focusedWindow, mainWindow, sendToWindow, showMainWindow } from './window'

const REPOSITORY = 'https://github.com/caoxing9/aries'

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
                click: () => {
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
        command('text.reset', 'Actual Size', 'CmdOrCtrl+0'),
        command('text.larger', 'Zoom In', 'CmdOrCtrl+Plus'),
        command('text.larger', 'Zoom In', 'CmdOrCtrl+=', {
          id: 'text.larger.equal',
          visible: false,
          acceleratorWorksWhenHidden: true,
        }),
        command('text.smaller', 'Zoom Out', 'CmdOrCtrl+-'),
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('Toggle Full Screen') },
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

export function menuUpdateKey(state: UpdateState): string {
  if (state.status === 'downloading') return `downloading:${state.version ?? ''}`
  if (state.status === 'ready') return `ready:${state.version ?? ''}:${state.fetching ?? ''}`
  return 'check'
}

export function setUpMenu(): void {
  const build = () => Menu.setApplicationMenu(Menu.buildFromTemplate(template()))
  build()
  onLanguage(build)
  let last = menuUpdateKey(updateState())
  onUpdateState((state) => {
    const next = menuUpdateKey(state)
    if (next === last) return
    last = next
    build()
  })
}
