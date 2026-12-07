// The island's page (`src/renderer/island.html`): its own preload, so it
// takes none of the app's (the app's hands `aries://` links to the first
// page that asks).

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { IslandBridge, IslandPlace, IslandState, TrayDraw } from '../shared/island'

function on<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

const bridge: IslandBridge = {
  onState: (listener) => on<IslandState>('island:state', listener),
  onPlace: (listener) => on<IslandPlace>('island:place', listener),
  setInteractive: (interactive) => ipcRenderer.send('island:interactive', interactive),
  ask: (ask) => ipcRenderer.send('island:ask', ask),
  openAries: () => ipcRenderer.send('island:openAries'),
  ready: () => ipcRenderer.send('island:ready'),
  setSize: (height) => ipcRenderer.send('island:size', height),
  onTrayDraw: (listener) => on<TrayDraw>('island:trayDraw', listener),
  trayImage: (key, dataUrl) => ipcRenderer.send('island:trayImage', key, dataUrl),
}

contextBridge.exposeInMainWorld('island', bridge)
