import { useEffect, useState } from 'react'
import { type Artifact, blobUrlOf } from './store'

/** A blob URL of a file of this Mac, once read; `null` until then or when it can't be. */
export function useBlobUrl(artifact: Artifact, enabled = true): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    blobUrlOf(artifact)
      .then((u) => live && setUrl(u))
      .catch(() => live && setUrl(null))
    return () => {
      live = false
    }
  }, [artifact.path, artifact.modified, enabled])
  return url
}
