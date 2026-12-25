import type { ServiceClient } from './client'
import { type Project, projectOf } from './model'

export const NEW_FOLDER_PARENT = '~/Documents/Aries'

export function folderNameFor(message: string): string {
  const words = (message.split('\n').find((line) => line.trim()) ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 4)
  let name = ''
  for (const word of words) {
    const next = name ? `${name}-${word}` : word
    if ([...next].length > 32) {
      if (!name) name = [...word].slice(0, 32).join('')
      break
    }
    name = next
  }
  return name || 'conversation'
}

export async function newFolderProject(client: ServiceClient, message: string): Promise<Project | null> {
  const payload = await client.request('project.create_directory.request', {
    parentPath: NEW_FOLDER_PARENT,
    name: folderNameFor(message),
    unique: true,
  })
  return projectOf(payload.project)
}
