import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({ keepPictures: () => {} }))

const store = await import('./store')
const {
  OBJECT,
  useChat,
  setDraft,
  draftTyped,
  insertChips,
  insertText,
  insertSaid,
  pickMention,
  messageOf,
  chipsFromNames,
  addImage,
  noteCaret,
  attachmentsOf,
  mentionPath,
} = store

const K = 'agent-1'
const image = (name: string) => ({ name, mime: 'image/png', data: 'AAAA', uri: 'file:///tmp/x.png' })

beforeEach(() => {
  useChat.setState({ attachments: {}, drafts: {}, chips: {}, carets: {} })
  noteCaret(K, 0)
})

describe('a draft with chips', () => {
  it('puts a picture where the caret is and names it there in the message', () => {
    setDraft(K, 'look at  please')
    noteCaret(K, 8)
    addImage(K, image('shot.png'))
    const s = useChat.getState()
    expect(s.drafts[K]).toBe(`look at ${OBJECT} please`)
    expect(s.chips[K]).toHaveLength(1)
    expect(s.carets[K]).toBe(9)
    expect(messageOf(K)).toBe('look at [shot.png] please')
  })

  it('lets go of an attachment whose chip is deleted, and takes it back on undo', () => {
    addImage(K, image('a.png'))
    const [chip] = useChat.getState().chips[K]
    draftTyped(K, '', [])
    expect(attachmentsOf(K)).toHaveLength(0)
    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K).map((a) => a.name)).toEqual(['a.png'])
  })

  it('keeps the attachments in the order of their chips', () => {
    addImage(K, image('one.png'))
    addImage(K, image('two.png'))
    const [a, b] = useChat.getState().chips[K]
    draftTyped(K, `${OBJECT} ${OBJECT}`, [b, a])
    expect(attachmentsOf(K).map((x) => x.name)).toEqual(['two.png', 'one.png'])
    expect(messageOf(K)).toBe('[two.png] [one.png]')
  })

  it('turns a picked path into a chip that sends as @path', () => {
    setDraft(K, 'see @sr and')
    pickMention(K, 4, 7, 'src/components', true)
    expect(useChat.getState().drafts[K]).toBe(`see ${OBJECT} and`)
    expect(messageOf(K)).toBe('see @src/components and')
  })

  it('keeps chips when words are put around them', () => {
    addImage(K, image('a.png'))
    noteCaret(K, 0)
    insertText(K, 'before ')
    expect(useChat.getState().drafts[K]).toBe(`before ${OBJECT}`)
    expect(useChat.getState().chips[K]).toHaveLength(1)
    expect(messageOf(K)).toBe('before [a.png]')
  })

  it('drops the chips a replaced text has no room for', () => {
    addImage(K, image('a.png'))
    setDraft(K, 'just words')
    expect(useChat.getState().chips[K]).toEqual([])
    expect(attachmentsOf(K)).toEqual([])
  })

  it('takes object characters out of pasted words', () => {
    insertText(K, `x${OBJECT}y`)
    expect(useChat.getState().drafts[K]).toBe('xy')
  })

  it('puts what was dictated at the caret, spaced from a word before it and run on after Chinese', () => {
    setDraft(K, 'fix it')
    noteCaret(K, 3)
    insertSaid(K, 'the test and')
    expect(useChat.getState().drafts[K]).toBe('fix the test and it')
    expect(useChat.getState().carets[K]).toBe(16)
    setDraft(K, '改一下')
    noteCaret(K, 3)
    insertSaid(K, 'composer 的状态')
    expect(useChat.getState().drafts[K]).toBe('改一下composer 的状态')
  })
})

describe('a queued message back in the box', () => {
  it('gives each named attachment its chip again, the rest at the end', () => {
    const out = chipsFromNames('see [a.png] and [b.md] and [zz]', [
      { id: '1', name: 'a.png' },
      { id: '2', name: 'b.md' },
      { id: '3', name: 'c.png' },
    ])
    expect(out.text).toBe(`see ${OBJECT} and ${OBJECT} and [zz] ${OBJECT}`)
    expect(out.keys).toEqual(['a:1', 'a:2', 'a:3'])
  })
})

describe('insertChips', () => {
  it('goes in at a given place', () => {
    setDraft(K, 'ab')
    insertChips(K, ['m:f:x', 'm:d:y'], 1)
    expect(useChat.getState().drafts[K]).toBe(`a${OBJECT}${OBJECT}b`)
    expect(messageOf(K)).toBe('a@x@yb')
  })
})

describe('an @ chip opened', () => {
  it('is its path within the workspace, a folder without its trailing slash', () => {
    expect(mentionPath('/w/aries', 'src/app.ts')).toBe('src/app.ts')
    expect(mentionPath('/w/aries/', '/w/aries/src/app.ts')).toBe('src/app.ts')
    expect(mentionPath('/w/aries', 'mobile/src/')).toBe('mobile/src')
    expect(mentionPath(undefined, 'docs/')).toBe('docs')
    expect(mentionPath('/w/aries', '/w/aries/')).toBe('.')
    // another workspace's path, by its start, is left as it is
    expect(mentionPath('/w/aries', '/w/aries-2/x.ts')).toBe('/w/aries-2/x.ts')
  })
})
