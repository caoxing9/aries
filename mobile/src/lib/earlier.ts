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

export function earliestHostsFile(): File {
  return Platform.OS === 'ios'
    ? new File(Paths.document.parentDirectory, 'Library', 'Application Support', 'Sophon', 'hosts.json')
    : new File(Paths.document, `.${OLD}`, 'hosts.json')
}
