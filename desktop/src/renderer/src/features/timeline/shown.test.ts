import { describe, expect, it } from 'vitest'
import { shownHere } from './shown'
import type { Artifact } from './store'

const file = (name: string, kind = 'document'): Artifact => ({
  path: `/tmp/${name}`,
  name,
  folder: 'tmp',
  extension: name.includes('.') ? `.${name.split('.').pop()}` : '',
  kind,
  size: 1,
  modified: 0,
})

describe('shownHere', () => {
  it('keeps in Aries what its preview draws', () => {
    for (const name of ['a.png', 'a.html', 'a.pdf', 'a.md', 'a.ts', 'a.csv'])
      expect(shownHere(file(name)), name).toBe(true)
    expect(shownHere(file('a.mov', 'video'))).toBe(true)
  })
  it('hands the rest to its own app', () => {
    for (const name of ['a.docx', 'a.xlsx', 'a.pptx', 'a.zip', 'Makefile'])
      expect(shownHere(file(name)), name).toBe(false)
  })
})
