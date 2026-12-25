export interface LentFolder {
  id: string
  host: string
  folder: string
  path: string
  computer: string
  used: number
  connected: boolean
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
