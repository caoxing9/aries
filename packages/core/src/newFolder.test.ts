import { describe, expect, it } from 'vitest'
import { folderNameFor } from './newFolder'

describe('folderNameFor', () => {
  it('takes the first four words of the first line', () => {
    expect(folderNameFor('Build a todo app with React\nand tests')).toBe('build-a-todo-app')
  })
  it('skips leading blank lines and punctuation', () => {
    expect(folderNameFor('\n\n  Fix: the login page!!')).toBe('fix-the-login-page')
  })
  it('keeps other scripts, cut to 32 characters', () => {
    expect(folderNameFor('帮我写一个记账的小程序')).toBe('帮我写一个记账的小程序')
    expect([...folderNameFor('一'.repeat(50))].length).toBe(32)
  })
  it('stops before a word that would pass 32 characters', () => {
    expect(folderNameFor('make supercalifragilisticexpialidocious things')).toBe('make')
  })
  it('falls back when nothing is left', () => {
    expect(folderNameFor('  ?! ')).toBe('conversation')
    expect(folderNameFor('')).toBe('conversation')
  })
})
