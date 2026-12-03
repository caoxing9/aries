import { describe, expect, it } from 'vitest'
import { ATTACHMENT_MAX, ATTACHMENTS_MAX, attachmentKind, attachmentRefusal } from './feedback'

describe('attachments', () => {
  it('takes images, videos and text, by type or by name', () => {
    expect(attachmentKind('Screenshot.png', 'image/png')).toBe('image')
    expect(attachmentKind('a.jpg', '')).toBe('image')
    expect(attachmentKind('Recording.mov', 'video/quicktime')).toBe('video')
    expect(attachmentKind('aries.log', '')).toBe('text')
    expect(attachmentKind('notes', 'text/plain')).toBe('text')
    expect(attachmentKind('IMG_1.heic', 'image/heic')).toBeNull()
    expect(attachmentKind('a.zip', 'application/zip')).toBeNull()
  })

  it('says why a file cannot join the others', () => {
    const shot = { name: 'a.png', type: 'image/png', size: 1000 }
    expect(attachmentRefusal([], shot)).toBeNull()
    expect(attachmentRefusal([], { ...shot, type: 'application/zip', name: 'a.zip' })).toBe('kind')
    expect(attachmentRefusal([], { ...shot, size: ATTACHMENT_MAX + 1 })).toBe('size')
    expect(attachmentRefusal(Array(ATTACHMENTS_MAX).fill(shot), shot)).toBe('count')
    expect(attachmentRefusal([{ size: ATTACHMENT_MAX }, { size: ATTACHMENT_MAX }], shot)).toBe('total')
  })
})
