import { contextBridge, ipcRenderer } from 'electron'
import type { SophonBridge } from '../shared/bridge'

const bridge: SophonBridge = {
  platform: process.platform,
  endpoint: () => ipcRenderer.invoke('service:endpoint'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  revealPath: (path) => ipcRenderer.invoke('shell:revealPath', path),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  setAppearance: (mode) => ipcRenderer.invoke('theme:set', mode),
}

contextBridge.exposeInMainWorld('sophon', bridge)
