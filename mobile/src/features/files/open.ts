// A file a conversation names (one it made, changed or lists among its artifacts) opened on its page (`/file`):
// one in the conversation's workspace as the workspace's, one elsewhere as the conversation's artifact, which the
// service reads for it when it is among what that conversation made.

import { router } from 'expo-router'

export interface OpenFrom {
  /** The conversation. */
  agentId: string
  workspaceId?: string
  /** Its workspace's folder. */
  workspaceDir?: string
  /** The folder it works in: a relative path is from here. */
  cwd?: string
}

/** `path` made absolute against `cwd` (when it can be), without `./` steps. */
export function absolutePath(path: string, cwd?: string): string {
  const p = path.replace(/^(\.\/)+/, '')
  if (p.startsWith('/') || !cwd) return p
  return `${cwd.replace(/\/+$/, '')}/${p}`
}

export function openFile(path: string, from: OpenFrom, size?: number): void {
  const abs = absolutePath(path, from.cwd)
  const sized = size === undefined ? {} : { size: String(size) }
  const dir = from.workspaceDir?.replace(/\/+$/, '')
  if (from.workspaceId && dir && abs.startsWith(`${dir}/`)) {
    router.push({
      pathname: '/file',
      params: { workspaceId: from.workspaceId, path: abs.slice(dir.length + 1), ...sized },
    })
    return
  }
  const at = abs.lastIndexOf('/')
  router.push({
    pathname: '/file',
    params: { artifactOf: from.agentId, dir: abs.slice(0, at), path: abs.slice(at + 1), ...sized },
  })
}
