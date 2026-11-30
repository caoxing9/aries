import { describe, expect, it } from 'vitest'
import { Downloads, fileFrameOf, TerminalFrames } from './frames'

const frame = (opcode: number, slot: number, bytes: Uint8Array | string) => {
  const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  return Uint8Array.from([opcode, slot, ...body])
}

const fileFrame = (opcode: number, id: string, body: Uint8Array = new Uint8Array()) => {
  const idBytes = new TextEncoder().encode(id)
  return Uint8Array.from([opcode, idBytes.length, ...idBytes, ...body])
}

describe('terminal frames', () => {
  it('reads output for the terminal its slot is', () => {
    const f = new TerminalFrames()
    f.attach(3, 't1')
    expect(f.decode(frame(0x01, 3, 'hello'))).toEqual({ terminalId: 't1', data: 'hello', reset: false })
    expect(f.decode(frame(0x01, 4, 'nobody'))).toBeNull()
  })

  it('keeps a character split across frames', () => {
    const f = new TerminalFrames()
    f.attach(0, 't')
    const bytes = new TextEncoder().encode('a中b')
    expect(f.decode(frame(0x01, 0, bytes.subarray(0, 2)))?.data).toBe('a')
    expect(f.decode(frame(0x01, 0, bytes.subarray(2)))?.data).toBe('中b')
  })

  it('starts again on a replay, dropping a half character', () => {
    const f = new TerminalFrames()
    f.attach(1, 't')
    const half = new TextEncoder().encode('中').subarray(0, 1)
    expect(f.decode(frame(0x01, 1, half))?.data).toBe('')
    expect(f.decode(frame(0x05, 1, 'screen'))).toEqual({ terminalId: 't', data: 'screen', reset: true })
  })

  it('reads a chunked replay', () => {
    const f = new TerminalFrames()
    f.attach(2, 't')
    expect(f.decode(frame(0x06, 2, ''))).toEqual({ terminalId: 't', data: '', reset: true })
    expect(f.decode(frame(0x07, 2, 'one '))).toEqual({ terminalId: 't', data: 'one ', reset: false })
    expect(f.decode(frame(0x07, 2, 'two'))?.data).toBe('two')
    expect(f.decode(frame(0x08, 2, ''))).toBeNull()
  })

  it('gives a slot to the terminal attached last', () => {
    const f = new TerminalFrames()
    f.attach(0, 'a')
    f.detach('a')
    expect(f.decode(frame(0x01, 0, 'x'))).toBeNull()
    f.attach(0, 'b')
    expect(f.decode(frame(0x01, 0, 'x'))?.terminalId).toBe('b')
    f.clear()
    expect(f.decode(frame(0x01, 0, 'x'))).toBeNull()
  })

  it('leaves file frames alone', () => {
    const f = new TerminalFrames()
    f.attach(0x10, 'a')
    expect(f.decode(Uint8Array.from([0x10, 0x10, 1]))).toBeNull()
  })
})

describe('file frames', () => {
  it('reads the begin metadata', () => {
    const meta = new TextEncoder().encode(JSON.stringify({ size: 5, encoding: 'binary', fileName: 'a.png' }))
    const body = Uint8Array.from([meta.length >> 8, meta.length & 0xff, ...meta])
    expect(fileFrameOf(fileFrame(0x10, 'req', body))).toEqual({ op: 'begin', id: 'req', size: 5, fileName: 'a.png' })
  })

  it('collects a download under its id', async () => {
    const d = new Downloads()
    const done = d.expect('r1')
    expect(d.take(fileFrame(0x11, 'other', Uint8Array.from([9])))).toBe(false)
    expect(d.take(fileFrame(0x10, 'r1', Uint8Array.from([0, 2, 123, 125])))).toBe(true)
    d.take(fileFrame(0x11, 'r1', Uint8Array.from([1, 2])))
    d.take(fileFrame(0x11, 'r1', Uint8Array.from([3])))
    d.take(fileFrame(0x12, 'r1'))
    expect([...(await done)]).toEqual([1, 2, 3])
    expect(d.has('r1')).toBe(false)
  })

  it('fails a download the service refused', async () => {
    const d = new Downloads()
    const done = d.expect('r2')
    d.fail('r2', new Error('Not a regular file'))
    await expect(done).rejects.toThrow('Not a regular file')
  })
})
