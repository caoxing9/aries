// What the renderer asks about agents of other computers working on folders
// of this one (`window.aries.borrow`, `src/main/borrow`).

/** A folder of this computer an agent of another one works on. */
export interface LentFolder {
  id: string
  /** The other computer (its host's id). */
  host: string
  folder: string
  /** The folder as the app's project names it (`folder` is where its links lead). */
  path: string
  /** What the other computer is called. */
  computer: string
  /** When it was last used (ms). */
  used: number
  connected: boolean
}

/** Something such an agent wants, which the user is asked. */
export interface BorrowAsk {
  id: number
  /** The `LentFolder` it is for. */
  place: string
  /** The conversation's agent, as the other computer says. */
  agentId: string
  computer: string
  folder: string
  conversation: string
  kind: 'command' | 'read'
  /** The command, or the file. */
  text: string
  /** Where in the folder the command runs (`.`: at its top). */
  cwd: string
  network: boolean
  /** It may read the folder's files that hold secrets. */
  secrets: boolean
  /** It is `git push` or `git fetch`, with the user's sign-in. */
  signIn: boolean
  /** It runs as the user, not kept to the folder: their computer is trusted. */
  outside: boolean
}

/** `always`: this conversation's commands that read secrets, without the network, until the app quits. */
export type BorrowAnswer = 'no' | 'once' | 'always'

export interface BorrowBridge {
  /** Makes a place on computer `host` for a conversation on `folder` of this one; where it runs there. */
  open(host: string, folder: string): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>
  list(): Promise<LentFolder[]>
  /** Takes a folder back. */
  close(id: string): Promise<void>
  /** What waits for an answer now, the oldest first. */
  asks(): Promise<BorrowAsk[]>
  answer(id: number, answer: BorrowAnswer): Promise<void>
  /** Conversation `agentId` on folder `id` asks nothing, as its mode was chosen here, or asks again. */
  setUnasked(id: string, agentId: string, unasked: boolean): Promise<void>
  /** The folders, or what waits for an answer, changed. */
  onChanged(listener: () => void): () => void
}
