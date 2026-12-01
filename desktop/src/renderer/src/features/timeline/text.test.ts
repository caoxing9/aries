import { describe, expect, it } from 'vitest'
import { fileOf, fileOfLink, fileSize, isPath, messageWords, middleCut, quotePieces, splitNotes, withNotes } from './text'

describe('a reply\'s quotes', () => {
  it('cuts a reply where its quotes are', () => {
    const text = 'Use this one:\n\n> So true. Once agents can touch real data,\n> it changes.\n\nOr, lighter:\n\n>Agreed!\n'
    expect(quotePieces(text)).toEqual([
      { markdown: 'Use this one:', quoted: undefined },
      { markdown: '> So true. Once agents can touch real data,\n> it changes.', quoted: 'So true. Once agents can touch real data,\nit changes.' },
      { markdown: 'Or, lighter:', quoted: undefined },
      { markdown: '>Agreed!', quoted: 'Agreed!' },
    ])
  })
  it('keeps code\'s marks', () => {
    const code = 'Run:\n\n```sh\n> not a quote\n```'
    expect(quotePieces(code)).toEqual([{ markdown: code, quoted: undefined }])
  })
})

describe('files a reply names', () => {
  it('reads a link to a file as the file', () => {
    expect(fileOfLink('/Users/me/a.tar.gz')).toBe('/Users/me/a.tar.gz')
    expect(fileOfLink('/Users/me/%E6%8A%A5%E5%91%8A.docx')).toBe('/Users/me/报告.docx')
    expect(fileOfLink('/Users/me/src/a.rs#L12')).toBe('/Users/me/src/a.rs:12')
    for (const not of ['https://example.com/a/b', 'file:///Users/me/a.txt', '#anchor', 'relative/a', '/single']) expect(fileOfLink(not)).toBeNull()
  })
  it('knows a path and leaves its line out', () => {
    expect(isPath('/usr')).toBe(false)
    expect(isPath('~/notes.md')).toBe(true)
    expect(fileOf('/a/b.rs:12:4')).toBe('/a/b.rs')
  })
  it('cuts a long name in its middle and says sizes as Finder does', () => {
    expect(middleCut('4_stem_cap_mount_for_the_bike.stl', 24)).toBe('4_stem_cap_m…he_bike.stl')
    expect(fileSize(1_500)).toBe('1.5 kB')
    expect(fileSize(2_300_000)).toBe('2.3 MB')
  })
})

describe('notes on a reply', () => {
  it('go ahead of the message and come back', () => {
    const notes = [
      { quote: '截图占页面的 2/3', comment: '竖长的截图放右边吧', draft: false },
      { quote: '两行\n引用', comment: '', draft: false },
      { quote: 'x', comment: '多行\n\n评论', draft: false },
    ]
    const sent = withNotes(notes, '顺便把字体也换了')
    expect(sent.startsWith('Notes on your reply:\n\n> 截图占页面的 2/3\n竖长的截图放右边吧\n\n> 两行\n> 引用\n\n> x\n多行\n\n评论\n\n(End of notes)\n\n顺便')).toBe(true)
    expect(splitNotes(sent)).toEqual([notes, '顺便把字体也换了'])
    expect(withNotes([{ quote: 'd', comment: 'e', draft: true }], 'hi')).toBe('hi')
  })
  it('leave another conversation\'s words out of a message copied', () => {
    expect(messageWords('look at this\n\n--- The conversation "other" said …')).toBe('look at this')
  })
})
