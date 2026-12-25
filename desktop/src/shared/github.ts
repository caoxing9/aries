export type GithubOp =
  | { op: 'inbox'; roots: string[]; state: string; limit: number }
  | { op: 'repo'; root: string; state: string; limit: number; mine?: boolean }
  | { op: 'view'; repo: string; number: number }
  | { op: 'diff'; repo: string; number: number }
  | { op: 'checks'; repo: string; number: number }
  | { op: 'act'; repo: string; number: number; action: string }
  | { op: 'comment'; repo: string; number: number; body: string }

export type GithubAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }
