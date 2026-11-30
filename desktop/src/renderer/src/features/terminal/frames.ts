// The service's binary frames, decoded. A terminal's are
// `[opcode][slot][bytes]`: its output (0x01), a full replay in one frame
// (0x05), or a replay in chunks (0x06 begins, 0x07 carries, 0x08 ends). The
// slot is what `subscribe_terminal_response` said it is for. A download's are
// `[opcode][id length][id][body]`: begin (0x10, its metadata), a chunk
// (0x11), end (0x12). Ported from `terminal_frame` and `download_frame` in
// `src/daemon/connection.rs`.

export const isTerminalFrame = (bytes: Uint8Array): boolean => bytes.length >= 2 && bytes[0] >= 0x01 && bytes[0] <= 0x08

export const isFileFrame = (bytes: Uint8Array): boolean => bytes.length >= 2 && bytes[0] >= 0x10 && bytes[0] <= 0x12

/** Text for a terminal; `reset` when it is a replay that starts the screen again. */
export interface TerminalChunk {
  terminalId: string
  data: string
  reset: boolean
}

/**
 * Which terminal each slot is, and the UTF-8 decoder of each: a character
 * whose bytes are split over two frames is kept until the rest comes.
 */
export class TerminalFrames {
  private slots = new Map<number, string>()
  private decoders = new Map<string, TextDecoder>()

  attach(slot: number, terminalId: string): void {
    for (const [s, id] of this.slots) if (id === terminalId || s === slot) this.slots.delete(s)
    this.slots.set(slot, terminalId)
    this.decoders.set(terminalId, new TextDecoder())
  }

  detach(terminalId: string): void {
    for (const [s, id] of this.slots) if (id === terminalId) this.slots.delete(s)
    this.decoders.delete(terminalId)
  }

  /** A new connection: the service's slots are gone with the old one. */
  clear(): void {
    this.slots.clear()
    this.decoders.clear()
  }

  decode(bytes: Uint8Array): TerminalChunk | null {
    if (!isTerminalFrame(bytes)) return null
    const opcode = bytes[0]
    const terminalId = this.slots.get(bytes[1])
    if (!terminalId || ![0x01, 0x05, 0x06, 0x07].includes(opcode)) return null
    const reset = opcode === 0x05 || opcode === 0x06
    let decoder = this.decoders.get(terminalId)
    if (reset || !decoder) {
      decoder = new TextDecoder()
      this.decoders.set(terminalId, decoder)
    }
    const data = decoder.decode(bytes.subarray(2), { stream: true })
    return { terminalId, data, reset }
  }
}

export type FileFrame =
  | { op: 'begin'; id: string; size?: number; fileName?: string }
  | { op: 'chunk'; id: string; bytes: Uint8Array }
  | { op: 'end'; id: string }

export function fileFrameOf(bytes: Uint8Array): FileFrame | null {
  if (!isFileFrame(bytes)) return null
  const length = bytes[1]
  if (bytes.length < 2 + length) return null
  const id = new TextDecoder().decode(bytes.subarray(2, 2 + length))
  const body = bytes.subarray(2 + length)
  switch (bytes[0]) {
    case 0x10: {
      // A big-endian u16 length, then that much JSON.
      const metaLength = body.length >= 2 ? (body[0] << 8) | body[1] : 0
      let meta: Record<string, unknown> = {}
      try {
        meta = JSON.parse(new TextDecoder().decode(body.subarray(2, 2 + metaLength))) as Record<string, unknown>
      } catch {}
      return {
        op: 'begin',
        id,
        size: typeof meta.size === 'number' ? meta.size : undefined,
        fileName: typeof meta.fileName === 'string' ? meta.fileName : undefined,
      }
    }
    case 0x11:
      return { op: 'chunk', id, bytes: body }
    default:
      return { op: 'end', id }
  }
}

/** The downloads asked for, each collecting its chunks until its end. */
export class Downloads {
  private open = new Map<string, { chunks: Uint8Array[]; resolve: (b: Uint8Array<ArrayBuffer>) => void; reject: (e: Error) => void }>()

  expect(id: string): Promise<Uint8Array<ArrayBuffer>> {
    return new Promise((resolve, reject) => this.open.set(id, { chunks: [], resolve, reject }))
  }

  has(id: string): boolean {
    return this.open.has(id)
  }

  fail(id: string, error: Error): void {
    const d = this.open.get(id)
    if (!d) return
    this.open.delete(id)
    d.reject(error)
  }

  failAll(error: Error): void {
    for (const id of [...this.open.keys()]) this.fail(id, error)
  }

  /** Takes a frame; true when it was one of ours. */
  take(bytes: Uint8Array): boolean {
    const frame = fileFrameOf(bytes)
    const d = frame && this.open.get(frame.id)
    if (!frame || !d) return false
    if (frame.op === 'chunk') d.chunks.push(frame.bytes.slice())
    else if (frame.op === 'end') {
      this.open.delete(frame.id)
      const total = d.chunks.reduce((n, c) => n + c.length, 0)
      const out = new Uint8Array(total)
      let at = 0
      for (const c of d.chunks) {
        out.set(c, at)
        at += c.length
      }
      d.resolve(out)
    }
    return true
  }
}
