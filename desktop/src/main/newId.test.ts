import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/Applications/Aries.app/Contents/MacOS/Aries' }, net: {} }))

const { parseFeed, zipFor } = await import('./newId')

// electron-builder's feed, as a release carries it (0.2.184's, shortened).
const FEED = `version: 0.2.186
files:
  - url: Aries-0.2.186-mac-x64.zip
    sha512: X64ZIP==
    size: 169739209
  - url: Aries-0.2.186-mac-arm64.zip
    sha512: ARMZIP==
    size: 163721609
  - url: Aries-0.2.186-mac-x64.dmg
    sha512: X64DMG==
    size: 176586610
  - url: Aries-0.2.186-mac-arm64.dmg
    sha512: ARMDMG==
    size: 170560700
path: Aries-0.2.186-mac-x64.zip
sha512: X64ZIP==
releaseNotes: |
  - url: not-a-file.zip
  - fix: the Needs you bell stops counting work that merely finished (#354)
releaseDate: '2026-12-07T04:53:55.798Z'
`

describe('the new id feed', () => {
  it('reads its version and zips, not its disk images or notes', () => {
    expect(parseFeed(FEED)).toEqual({
      version: '0.2.186',
      files: [
        { url: 'Aries-0.2.186-mac-x64.zip', sha512: 'X64ZIP==' },
        { url: 'Aries-0.2.186-mac-arm64.zip', sha512: 'ARMZIP==' },
      ],
    })
  })

  it('picks the zip for the Mac it runs on', () => {
    const { files } = parseFeed(FEED)!
    expect(zipFor(files, 'arm64')?.url).toBe('Aries-0.2.186-mac-arm64.zip')
    expect(zipFor(files, 'x64')?.url).toBe('Aries-0.2.186-mac-x64.zip')
  })

  it('is nothing without a version', () => {
    expect(parseFeed('files: []\n')).toBeNull()
    expect(parseFeed('<html>Not Found</html>')).toBeNull()
  })
})
