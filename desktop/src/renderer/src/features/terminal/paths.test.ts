import { describe, expect, it } from 'vitest'
import { ancestorsOf, dirOf, type Entry, flatten, imageType, isWithin, parentOf, relativeTo } from './paths'

const e = (path: string, isDir = false): Entry => ({ name: path.split('/').pop() ?? path, path, isDir, size: 0 })

describe('paths', () => {
  it('finds parents and ancestors', () => {
    expect(parentOf('a')).toBe('.')
    expect(parentOf('a/b/c.ts')).toBe('a/b')
    expect(ancestorsOf('a/b/c.ts')).toEqual(['a', 'a/b'])
    expect(ancestorsOf('c.ts')).toEqual([])
    expect(isWithin('a/b', 'a')).toBe(true)
    expect(isWithin('ab', 'a')).toBe(false)
  })

  it("reads the service's parentPath", () => {
    expect(dirOf('', 'x')).toBe('.')
    expect(dirOf('src', 'x')).toBe('src')
    expect(dirOf(undefined, 'x')).toBe('x')
    expect(dirOf('.github', 'x')).toBe('.github')
    expect(dirOf('./src', 'x')).toBe('src')
  })

  it('makes an agent path relative to the workspace', () => {
    const ws = '/Users/me/proj'
    expect(relativeTo('/Users/me/proj/src/a.ts', ws)).toBe('src/a.ts')
    expect(relativeTo('/Users/me/proj/', ws)).toBeNull()
    expect(relativeTo('/Users/me/project/a.ts', ws)).toBeNull()
    expect(relativeTo('/etc/hosts', ws)).toBeNull()
    expect(relativeTo('./src/../README.md', ws)).toBe('README.md')
    expect(relativeTo('../x', ws)).toBeNull()
    expect(relativeTo('~/proj/a.ts', ws, '/Users/me')).toBe('a.ts')
    expect(relativeTo('/private/var/t/proj/a.ts', '/var/t/proj')).toBe('a.ts')
    expect(relativeTo('/var/t/proj/a.ts', '/private/var/t/proj')).toBe('a.ts')
  })

  it('flattens the open folders', () => {
    const listings = {
      '.': [e('src', true), e('lib', true), e('README.md')],
      src: [e('src/a.ts')],
      lib: [e('lib/b.ts')],
    }
    const rows = flatten(listings, new Set(['src']))
    expect(rows.map((r) => [r.entry.path, r.depth, r.expanded])).toEqual([
      ['src', 0, true],
      ['src/a.ts', 1, false],
      ['lib', 0, false],
      ['README.md', 0, false],
    ])
  })

  it('knows images by extension', () => {
    expect(imageType('a/logo.PNG')).toBe('image/png')
    expect(imageType('icon.svg')).toBe('image/svg+xml')
    expect(imageType('.png')).toBeUndefined()
    expect(imageType('main.rs')).toBeUndefined()
  })
})
