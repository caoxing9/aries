export interface LentFolder {
  id: string
  host: string
  folder: string
  path: string
  computer: string
  used: number
  connected: boolean
  worker?: string
}

export interface BorrowAsk {
  id: number
  place: string
  agentId: string
  computer: string
  folder: string
  conversation: string
  kind: 'command' | 'read'
  text: string
  cwd: string
  network: boolean
  secrets: boolean
  signIn: boolean
  outside: boolean
}

export const visible = (text: string): string =>
  text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`)

export function askWarning(ask: Omit<BorrowAsk, 'id'>, say: (text: string) => string = (text) => text): string {
  if (ask.kind === 'read') return say('Its contents go to that computer and to the model')
  if (ask.outside) return say('It runs as you, with all your files and sign-ins, not only in this folder')
  if (ask.signIn) return say('It runs with your git sign-in, which that computer does not get')
  if (ask.network && ask.secrets)
    return say('With the network and your files with secrets, such as .env: it can send them anywhere')
  if (ask.network) return say('With the network: it can send what it reads anywhere')
  return say('It can read files with secrets, such as .env: what it prints goes to that computer and to the model')
}

export type BorrowAnswer = 'no' | 'once' | 'always'

export interface BorrowBridge {
  open(host: string, folder: string): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>
  list(): Promise<LentFolder[]>
  close(id: string): Promise<void>
  asks(): Promise<BorrowAsk[]>
  answer(id: number, answer: BorrowAnswer): Promise<void>
  setUnasked(id: string, agentId: string, unasked: boolean): Promise<void>
  onChanged(listener: () => void): () => void
}
