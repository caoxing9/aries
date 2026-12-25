import { execFileSync } from 'node:child_process'
import { changesFromSubjects } from './whatToTest.mjs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

const isReleased = (version) => {
  try {
    git('rev-parse', '--verify', `refs/tags/v${version}`)
    return true
  } catch {
    return false
  }
}

export function phoneChangesBetween(from, to) {
  if (!from || !to || !isReleased(from) || !isReleased(to)) return []
  const subjects = git('log', '--format=%s', `v${from}..v${to}`, '--', ':/mobile')
  return changesFromSubjects(subjects.split('\n'))
}
