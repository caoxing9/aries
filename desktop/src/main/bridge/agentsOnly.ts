import { isObject } from './files'

type Json = Record<string, unknown>

const TOO_OLD = 'The service on that computer is older than its Aries: restart Aries there'

const parsed = (text: string): Json | null => {
  try {
    const v = JSON.parse(text) as unknown
    return isObject(v) ? v : null
  } catch {
    return null
  }
}

export class AgentsGate {
  private state: 'new' | 'asked' | 'open' | 'refused' = 'new'
  private waiting: string[] = []

  constructor(
    private readonly device: string,
    private readonly credential: string | null,
  ) {}

  fromDevice(frame: string | Uint8Array): string[] {
    const v = typeof frame === 'string' ? parsed(frame) : null
    if (!v || this.state === 'refused') return []
    if (this.state === 'new') {
      if (v.type !== 'hello') return []
      this.state = 'asked'
      const { auth: _auth, ...hello } = v
      if (isObject(hello.capabilities)) delete hello.capabilities.todo_interactive
      if (this.credential) hello.auth = { kind: 'localCredential', token: this.credential }
      hello.lent = this.device
      return [JSON.stringify(hello)]
    }
    if (v.type !== 'session' && v.type !== 'ping') return []
    const text = JSON.stringify(v)
    if (this.state === 'open') return [text]
    if (this.waiting.length < 200) this.waiting.push(text)
    return []
  }

  fromService(frame: string | Uint8Array): { device: string | null; service: string[]; end?: true } {
    if (typeof frame !== 'string' || this.state === 'refused') return { device: null, service: [] }
    if (this.state === 'open') return { device: frame, service: [] }
    const v = parsed(frame)
    if (v?.type === 'hello.rejected') return { device: frame, service: [] }
    const message = isObject(v?.message) ? v.message : null
    const payload = isObject(message?.payload) ? message.payload : null
    if (payload?.status === 'server_info' && payload.lent === true) {
      this.state = 'open'
      return { device: frame, service: this.waiting.splice(0) }
    }
    this.state = 'refused'
    return { device: JSON.stringify({ type: 'hello.rejected', reason: TOO_OLD }), service: [], end: true }
  }
}
