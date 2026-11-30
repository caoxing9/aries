// Small pieces of the pull request pages: GitHub's mark, a pull request's
// state as a mark and a word, a label, a person, the messages in place of
// a list.

import { CircleAlert, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, type LucideIcon } from 'lucide-react'
import { useState } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { isZh, t } from '@/i18n'
import { cn } from '@/lib/utils'

/** GitHub's mark (the Invertocat), in the text's colour. */
export function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn('size-3.5 shrink-0 fill-current', className)}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

/** Tones of the NSH app's kit: its violet and its "running" blue. */
export const VIOLET = 'text-[#8250df] dark:text-[#a78bfa]'
export const BLUE_DOT = 'bg-[#3b82f6] dark:bg-[#60a5fa]'

/** A pull request's state as GitHub marks it: icon, colour, word. */
export function statusMark(state: string, draft: boolean): { Icon: LucideIcon; tone: string; word: string } {
  switch (state.toLowerCase()) {
    case 'merged':
      return { Icon: GitMerge, tone: VIOLET, word: t('Merged') }
    case 'closed':
      return { Icon: GitPullRequestClosed, tone: 'text-destructive', word: t('Closed') }
    default:
      // "Open" of a pull request is 开启 (the table's 打开 is a verb).
      return draft
        ? { Icon: GitPullRequestDraft, tone: 'text-muted-foreground', word: t('Draft') }
        : { Icon: GitPullRequest, tone: 'text-success', word: isZh() ? '开启' : t('Open') }
  }
}

/** A label, small. */
export function LabelChip({ name }: { name: string }) {
  return <span className="flex h-[18px] max-w-40 shrink-0 items-center truncate rounded-full bg-foreground/[0.06] px-1.5 text-[11px] text-muted-foreground">{name}</span>
}

/** "Review requested": outlined, as the NSH app's warning badge. */
export function ReviewRequested() {
  return (
    <span className="flex h-[22px] shrink-0 items-center rounded-full border border-border px-2 text-[12px] font-medium whitespace-nowrap">
      {t('Review requested')}
    </span>
  )
}

/** A person, as GitHub shows them: their picture and login. */
export function Person({ login, size = 16 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState(false)
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span className="shrink-0 overflow-hidden rounded-full bg-foreground/[0.08]" style={{ width: size, height: size }}>
        {!failed && (
          <img
            src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`}
            alt=""
            draggable={false}
            onError={() => setFailed(true)}
            className="size-full object-cover"
          />
        )}
      </span>
      <span className="truncate text-[12px] text-muted-foreground">{login}</span>
    </span>
  )
}

export function Dot() {
  return <span className="text-[12px] text-muted-foreground/60">·</span>
}

/** A message in place of a list. */
export function Message({ children }: { children: React.ReactNode }) {
  return <div className="py-8 text-center text-[14px] text-muted-foreground">{children}</div>
}

/** Why something could not be shown. */
export function Failure({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center gap-2 py-6">
      <CircleAlert className="size-5 text-destructive" />
      <p className="max-w-[520px] text-center text-[12px] text-destructive">{t(message)}</p>
    </div>
  )
}

export function Loading({ size = 20, className }: { size?: number; className?: string }) {
  return <Spinner className={cn('text-muted-foreground', className)} style={{ width: size, height: size }} />
}
