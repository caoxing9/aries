export function moveEarlierKeys(storage: Storage): void {
  for (const key of Object.keys(storage)) {
    if (!key.startsWith('sophon.')) continue
    const value = storage.getItem(key)
    const now = `aries.${key.slice('sophon.'.length)}`
    if (value !== null && storage.getItem(now) === null) storage.setItem(now, value)
    storage.removeItem(key)
  }
}

if (typeof localStorage !== 'undefined') moveEarlierKeys(localStorage)
