// What the page asks of GitHub through this computer's `gh`
// (`src/main/github.ts`), and its answer: the JSON the NSH app's views read.

export type GithubOp =
  | { op: 'inbox'; roots: string[]; state: string; limit: number }
  | { op: 'view'; repo: string; number: number }
  | { op: 'diff'; repo: string; number: number }
  | { op: 'checks'; repo: string; number: number }
  | { op: 'act'; repo: string; number: number; action: string }
  | { op: 'comment'; repo: string; number: number; body: string }

export type GithubAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }
