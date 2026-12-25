import { router } from 'expo-router'

export interface OpenFrom {
  agentId: string
  workspaceId?: string
  workspaceDir?: string
  cwd?: string
}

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
