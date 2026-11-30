import { contextBridge, ipcRenderer } from 'electron'
import type { SophonBridge } from '../shared/bridge'

const bridge: SophonBridge = {
  platform: process.platform,
  endpoint: () => ipcRenderer.invoke('service:endpoint'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  revealPath: (path) => ipcRenderer.invoke('shell:revealPath', path),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  saveDownload: (name, data) => ipcRenderer.invoke('files:saveDownload', name, data),
}

contextBridge.exposeInMainWorld('sophon', bridge)
