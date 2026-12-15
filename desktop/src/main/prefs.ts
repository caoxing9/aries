// What the main process keeps between runs (the window's place, the
// appearance): a small JSON file in the app's data folder. The renderer
// keeps its own settings in localStorage; the appearance is copied here so
// the window opens in it, without a flash of the other one.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { AppIconId } from '@aries/core/appIcons'
import type { Appearance } from '../shared/bridge'

export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
  fullScreen?: boolean
}

interface Prefs {
  window?: WindowBounds
  appearance?: Appearance
  /** The Dock's icon (`appIcon.ts`); unset: the app's own. */
  appIcon?: AppIconId
  /** This Mac runs agents of its own (Settings › Connections); unset: it does. */
  localService?: boolean
  /** Reaching another computer away from its LAN: peer to peer first, or its relay (Settings › Connections); unset: peer to peer. */
  connectPrefer?: 'p2p' | 'relay'
}

let prefs: Prefs | undefined

const file = () => join(app.getPath('userData'), 'shell.json')

export function readPrefs(): Prefs {
  if (!prefs) {
    try {
      prefs = JSON.parse(readFileSync(file(), 'utf8')) as Prefs
    } catch {
      prefs = {}
    }
  }
  return prefs
}

export function writePrefs(patch: Partial<Prefs>): void {
  prefs = { ...readPrefs(), ...patch }
  try {
    writeFileSync(file(), JSON.stringify(prefs, null, 2))
  } catch (error) {
    console.error('could not keep the preferences', error)
  }
}
