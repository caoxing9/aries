import type { GithubOp, PrAction } from '@aries/core/pr'
import { t } from '@/lib/i18n'

type Json = Record<string, unknown>

export type { GithubOp }

export function keyOf(op: GithubOp): string {
  switch (op.op) {
    case 'inbox':
      return `inbox:${op.state}`
    case 'repo':
      return `repo:${op.root}:${op.state}${op.mine ? ':mine' : ''}`
    case 'diff':
      return `diff:${op.repo}#${op.number}`
    case 'checks':
      return `checks:${op.repo}#${op.number}`
    default:
      return `view:${op.repo}#${op.number}`
  }
}

export type GithubTransport = (op: GithubOp, key: string, timeoutMs: number) => Promise<Json>

let transport: GithubTransport | null = null

export function setGithubTransport(next: GithubTransport | null): void {
  transport = next
}

function translateError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/timed out/i.test(message)) return new Error(t('GitHub did not answer'))
  if (/unsupported service request/i.test(message)) {
    return new Error(t('Update Aries on the computer to use GitHub pull requests'))
  }
  return error instanceof Error ? error : new Error(message)
}

function ask(op: GithubOp, timeoutMs = 90_000): Promise<Json> {
  if (!transport) return Promise.reject(new Error(t('GitHub through the computer is not available yet')))
  const asked = transport(op, keyOf(op), timeoutMs)
  return new Promise<Json>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('GitHub did not answer'))), timeoutMs + 5_000)
    asked.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(translateError(e))
      },
    )
  })
}

export const fetchInbox = (state: string, limit: number, roots: string[]) => ask({ op: 'inbox', roots, state, limit })

export async function fetchRepoPulls(state: string, limit: number, root: string, mine = false): Promise<Json> {
  const data = await ask({ op: 'repo', root, state, limit, ...(mine ? { mine } : {}) })
  if (mine && data.mine !== true) throw new Error(t('Update Aries on the computer to see only your pull requests'))
  return data
}

export const fetchPullRequest = (repo: string, number: number) => ask({ op: 'view', repo, number })

export const fetchChecks = (repo: string, number: number) => ask({ op: 'checks', repo, number })

export const fetchDiff = (repo: string, number: number) => ask({ op: 'diff', repo, number })

export const actOnPullRequest = (repo: string, number: number, action: PrAction) =>
  ask({ op: 'act', repo, number, action }, 150_000)

export const commentOnPullRequest = (repo: string, number: number, body: string) =>
  ask({ op: 'comment', repo, number, body })
