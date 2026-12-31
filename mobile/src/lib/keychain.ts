import { AppState } from 'react-native'
import * as SecureStore from 'expo-secure-store'

export const KEPT: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }

const TRIES_IN_FRONT = 3
const RETRY_MS = 300
const RECHECK_MS = 2000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function inFront(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      sub.remove()
      resolve()
    }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') done()
    })
    const timer = setTimeout(done, RECHECK_MS)
  })
}

export async function readKept(key: string): Promise<string | null> {
  let failures = 0
  for (;;) {
    try {
      return await SecureStore.getItemAsync(key, KEPT)
    } catch (error) {
      if (AppState.currentState !== 'active') {
        await inFront()
        continue
      }
      failures += 1
      if (failures >= TRIES_IN_FRONT) throw error
      await sleep(RETRY_MS)
    }
  }
}

export const keep = (key: string, value: string): Promise<void> => SecureStore.setItemAsync(key, value, KEPT)
