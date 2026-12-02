// What the phone app kept when Aries was Sophon (before 0.2.110): its
// Keychain items move to the names it reads now, once, before any is read
// (`movedEarlier()` first, at each), and its cache folders go. To be
// deleted once no phone runs a version before 0.2.110.

import { Directory, File, Paths } from 'expo-file-system'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'

const OLD = 'sophon'
const KEYS = [
  'hosts',
  'clientId',
  'settings',
  'projects.folded',
  'lastChoice',
  'pushGateways',
  'pushDevice',
  'pushForgotten',
]

let moving: Promise<void> | null = null

/** Moves the earlier items (once; later calls wait for the first). */
export function movedEarlier(): Promise<void> {
  moving ??= (async () => {
    for (const key of KEYS) {
      try {
        const value = await SecureStore.getItemAsync(`${OLD}.${key}`)
        if (value === null) continue
        if ((await SecureStore.getItemAsync(`aries.${key}`)) === null)
          await SecureStore.setItemAsync(`aries.${key}`, value)
        await SecureStore.deleteItemAsync(`${OLD}.${key}`)
      } catch {}
    }
    for (const name of [OLD, `${OLD}-files`]) {
      try {
        const dir = new Directory(Paths.cache, name)
        if (dir.exists) dir.delete()
      } catch {}
    }
  })()
  return moving
}

/** The hosts the phone app before this one (Rust, the same bundle id) kept. */
export function earliestHostsFile(): File {
  return Platform.OS === 'ios'
    ? new File(Paths.document.parentDirectory, 'Library', 'Application Support', 'Sophon', 'hosts.json')
    : new File(Paths.document, `.${OLD}`, 'hosts.json')
}
