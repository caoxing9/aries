import { describe, expect, it } from 'vitest'
import { UPLOAD_LIMIT } from '@aries/core/conversation'
import { planPicked } from './picked'

describe('planPicked', () => {
  it('sends a picture as a picture', () => {
    expect(planPicked({ type: 'image', mimeType: 'image/png', fileName: 'a.png' })).toEqual({
      kind: 'image',
      name: 'a.png',
      mime: 'image/png',
    })
    expect(planPicked({ type: 'image' })).toEqual({ kind: 'image', name: 'image.jpg', mime: 'image/jpeg' })
  })

  it('uploads a video from the library as a file', () => {
    expect(
      planPicked({ type: 'video', mimeType: 'video/quicktime', fileName: 'IMG_0001.MOV', fileSize: 1000 }),
    ).toEqual({ kind: 'video', name: 'IMG_0001.MOV', mime: 'video/quicktime' })
    expect(planPicked({ type: 'video' })).toEqual({ kind: 'video', name: 'video.mov', mime: 'video/quicktime' })
    expect(planPicked({ mimeType: 'video/mp4' })).toEqual({ kind: 'video', name: 'video.mp4', mime: 'video/mp4' })
  })

  it('refuses a video over the upload limit before reading it', () => {
    expect(planPicked({ type: 'video', fileName: 'long.mov', fileSize: UPLOAD_LIMIT + 1 })).toEqual({
      kind: 'too-large',
      name: 'long.mov',
    })
  })
})
