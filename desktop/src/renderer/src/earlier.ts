// The page's storage kept when Aries was Sophon (before 0.2.110): its
// `sophon.*` keys under `aries.*`, once, before any store reads them (this
// is main.tsx's first import). To be deleted with `src/main/migrate.ts`.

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
