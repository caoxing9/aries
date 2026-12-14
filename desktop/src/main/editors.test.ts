import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installedEditors, onPath, openFolder, run } from './editors'

const windows = process.platform === 'win32'
/** On macOS the editors are apps, opened by `open`: not here. */
const byCommand = it.skipIf(process.platform === 'darwin')

// A stand-in for VS Code's `code`, which notes what it was given: run for
// real, through `cmd` on Windows, as the editor's own is.
let root: string
let path: string | undefined
const opened = () => JSON.parse(readFileSync(join(root, 'opened.json'), 'utf8')) as string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aries-editors-'))
  const bin = join(root, 'Tom & Co', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(root, 'note.cjs'),
    `require('fs').writeFileSync(require('path').join(__dirname, 'opened.json'), JSON.stringify(process.argv.slice(2)))`,
  )
  const note = join(root, 'note.cjs')
  if (windows) writeFileSync(join(bin, 'code.cmd'), `@echo off\r\nsetlocal\r\n"${process.execPath}" "${note}" %*\r\n`)
  // As VS Code's folder has it on Windows too: a script for another shell, not what is to run.
  writeFileSync(join(bin, 'code'), `#!/bin/sh\nexec "${process.execPath}" "${note}" "$@"\n`)
  chmodSync(join(bin, 'code'), 0o755)
  path = process.env.PATH
  process.env.PATH = ['', '.', bin, path].join(delimiter)
})

afterEach(() => {
  process.env.PATH = path
  rmSync(root, { recursive: true, force: true })
})

describe('an editor that is a command', () => {
  it('is found on PATH, as the program that runs here', async () => {
    expect(await onPath('code')).toBe(join(root, 'Tom & Co', 'bin', windows ? 'code.cmd' : 'code'))
    expect(await onPath('no-such-editor')).toBeNull()
  })

  it('is given the folder as it is named, whatever a shell would make of it', async () => {
    const program = (await onPath('code'))!
    // Were a shell to read the name, it would run what comes after the `&`.
    for (const name of ['plain', 'two words', 'R&D', 'a&mkdir pwned', '100% (new) ^ !x!', '%PATH%', '设计 稿']) {
      const folder = join(root, name)
      mkdirSync(folder)
      expect(await run(program, folder), name).toBe(true)
      expect(opened()).toEqual([folder])
    }
    expect(existsSync(join(process.cwd(), 'pwned'))).toBe(false)
  })

  it.runIf(windows)('is given a whole drive', async () => {
    expect(await run((await onPath('code'))!, 'C:\\')).toBe(true)
    expect(opened()).toEqual(['C:\\'])
  })

  byCommand('opens the folder, and says when it could not', async () => {
    expect(await installedEditors()).toContain('vscode')
    expect(await openFolder(root, 'vscode')).toBe(true)
    expect(opened()).toEqual([root])
    expect(await openFolder(join(root, 'gone'), 'vscode')).toBe(false)
    expect(await openFolder(root, 'emacs' as 'vscode')).toBe(false)
    process.env.PATH = join(root, 'nothing')
    expect(await installedEditors()).toEqual([])
    expect(await openFolder(root, 'vscode')).toBe(false)
  })
})
