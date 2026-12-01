// GitHub, through the computer's `gh` (its own sign-in: Sophon keeps no
// token). The service has no GitHub requests: the old phone asked the
// computer's Sophon itself, with a bridge frame of its own, beside the
// session's (`src/daemon/connection.rs`, answered in `src/daemon/bridge.rs`):
//
//   phone → computer  {"type":"sophon_github_request","key":"<op key>","request":<op>}
//   computer → phone  {"type":"sophon_github","key":"<op key>","ok":true,"data":<answer>}
//                     {"type":"sophon_github","key":"<op key>","ok":false,"error":"…"}
//
// `<op>` and `<answer>` are `src/github.rs`'s (`Op::to_json`, `run`), the Mac
// app's `desktop/src/shared/github.ts` and `main/github.ts`. The phone's
// client sends only session frames, so the way there is a seam:
// `setGithubTransport` (the app sets it once its client can send and hear
// such frames). Until then every call fails with a plain reason.

import { t } from '@/lib/i18n'

type Json = Record<string, unknown>

export type GithubOp =
  | { op: 'inbox'; roots: string[]; state: string; limit: number }
  | { op: 'view'; repo: string; number: number }
  | { op: 'diff'; repo: string; number: number }
  | { op: 'checks'; repo: string; number: number }
  | { op: 'act'; repo: string; number: number; action: PrAction }
  | { op: 'comment'; repo: string; number: number; body: string }

export type PrAction = 'merge' | 'squash' | 'rebase' | 'draft' | 'ready' | 'close' | 'reopen'

/** Where an op's answer is kept: `src/github.rs`'s `Op::key` (an action's and a comment's answer is the pull request as it is after). */
export function keyOf(op: GithubOp): string {
  switch (op.op) {
    case 'inbox':
      return `inbox:${op.state}`
    case 'diff':
      return `diff:${op.repo}#${op.number}`
    case 'checks':
      return `checks:${op.repo}#${op.number}`
    default:
      return `view:${op.repo}#${op.number}`
  }
}

/** Sends `op` to the computer and resolves with the answer's `data` (rejects with its `error`). */
export type GithubTransport = (op: GithubOp, key: string) => Promise<Json>

let transport: GithubTransport | null = null

/** Sets how GitHub ops reach the computer. */
export function setGithubTransport(next: GithubTransport | null): void {
  transport = next
}

function ask(op: GithubOp, timeoutMs = 90_000): Promise<Json> {
  if (!transport) return Promise.reject(new Error(t('GitHub through the computer is not available yet')))
  const asked = transport(op, keyOf(op))
  return new Promise<Json>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('GitHub did not answer'))), timeoutMs)
    asked.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

/** The pull requests that involve the user in `state` (`open` | `merged` | `closed`), the newest `limit`; `roots`: the projects' folders, matched to their repositories. Answer: `{items, local}`. */
export const fetchInbox = (state: string, limit: number, roots: string[]) => ask({ op: 'inbox', roots, state, limit })

/** One pull request (`Detail` of `model.ts`). */
export const fetchPullRequest = (repo: string, number: number) => ask({ op: 'view', repo, number })

/** Its checks: `{checks: [{name, workflow, state, url}]}`. */
export const fetchChecks = (repo: string, number: number) => ask({ op: 'checks', repo, number })

/** Its diff: `{patch, truncated}`. */
export const fetchDiff = (repo: string, number: number) => ask({ op: 'diff', repo, number })

/** Merges, converts, closes or reopens it; answers the pull request as it is after. */
export const actOnPullRequest = (repo: string, number: number, action: PrAction) => ask({ op: 'act', repo, number, action }, 150_000)

/** Comments `body` as the signed-in user; answers the pull request as it is after. */
export const commentOnPullRequest = (repo: string, number: number, body: string) => ask({ op: 'comment', repo, number, body })
