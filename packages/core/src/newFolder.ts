// A conversation started with no project yet runs in a folder of its own,
// made for it in Documents/Aries (`~/Documents/Aries/build-a-todo-app`) and named from its
// first words: nobody has to pick a folder before saying what they want.

import type { ServiceClient } from './client'
import { type Project, projectOf } from './model'

/** Where those folders go, on the computer the service runs on: one folder in its user's Documents. */
export const NEW_FOLDER_PARENT = '~/Documents/Aries'

/**
 * A folder name from a message's first words: letters and digits (any
 * script) joined by `-`, lower case, at most four words and 32 characters;
 * `conversation` when nothing is left.
 */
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

/** The folder made (a free name: `-2`, `-3`, … when it is taken) and added as a project. */
export async function newFolderProject(client: ServiceClient, message: string): Promise<Project | null> {
  const payload = await client.request('project.create_directory.request', {
    parentPath: NEW_FOLDER_PARENT,
    name: folderNameFor(message),
    unique: true,
  })
  return projectOf(payload.project)
}
