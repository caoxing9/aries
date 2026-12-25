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
  appIcon?: AppIconId
  localService?: boolean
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
