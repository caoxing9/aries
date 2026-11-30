// The branch's commits, newest first: one opens to the files it changed,
// a file to its diff in that commit.

import { ChevronDown, ChevronRight, CloudUpload, GitCommitHorizontal, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Workspace } from '@/lib/model'
import { ago, cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'
import { EmptyState, Spinner, Stat } from './parts'
import { oneSided, splitPath } from './diff'
import { DiffNotice, DiffView } from './DiffView'
import type { Commit, CommitFile } from './git'
import { loadCommitDiff, loadCommitFiles, loadCommits, useReview } from './store'

function CommitFileRow({ cwd, sha, file }: { cwd: string; sha: string; file: CommitFile }) {
  const [open, setOpen] = useState(false)
  const diff = useReview((s) => s.commitDiffs[`${cwd}\0${sha}\0${file.path}`])
  const layout = useSettings((s) => s.diffLayout)
  const { name, dir } = splitPath(file.path)
  const toggle = () => {
    if (!open) loadCommitDiff(cwd, sha, file.path)
    setOpen(!open)
  }
  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex h-8 w-full items-center gap-1.5 pr-3 pl-7 text-left outline-none hover:bg-accent/50 focus-visible:bg-accent/60"
      >
        {open ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 shrink truncate text-[12.5px]" title={file.path}>
          {name}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/80">{dir}</span>
        {file.binary ? (
          <span className="text-[11px] text-muted-foreground">binary</span>
        ) : (
          <Stat additions={file.additions} deletions={file.deletions} className="text-[11px]" />
        )}
      </button>
      {open && (
        <div className="border-y bg-background">
          {diff?.value ? (
            <DiffView file={diff.value} layout={layout === 'split' && !oneSided(diff.value) ? 'split' : 'unified'} />
          ) : diff?.error ? (
            <DiffNotice>{diff.error}</DiffNotice>
          ) : (
            <div className="flex justify-center py-5">
              <Spinner className="size-4" />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CommitRow({ cwd, commit }: { cwd: string; commit: Commit }) {
  const [open, setOpen] = useState(false)
  const files = useReview((s) => s.commitFiles[`${cwd}\0${commit.sha}`])
  const toggle = () => {
    if (!open) loadCommitFiles(cwd, commit.sha)
    setOpen(!open)
  }
  return (
    <div className={cn('border-b border-border/70', open && 'bg-muted/25')}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full items-start gap-2 px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:bg-accent/60"
      >
        <GitCommitHorizontal className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] leading-5" title={commit.subject}>
            {commit.subject || '(no message)'}
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <span className="font-mono">{commit.short}</span>
            <span>·</span>
            <span className="truncate">{commit.author}</span>
            {commit.date && (
              <>
                <span>·</span>
                <span className="shrink-0" title={new Date(commit.date).toLocaleString()}>
                  {ago(commit.date)}
                </span>
              </>
            )}
            {commit.pushed === false && (
              <span className="ml-auto flex shrink-0 items-center gap-1 text-warning" title="Not pushed yet">
                <CloudUpload className="size-3" />
                Local
              </span>
            )}
          </div>
        </div>
        {open ? <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
      </button>
      {open && (
        <div className="pb-1.5">
          {files?.value ? (
            files.value.length ? (
              files.value.map((f) => <CommitFileRow key={f.path} cwd={cwd} sha={commit.sha} file={f} />)
            ) : (
              <div className="py-2 pl-9 text-[12px] text-muted-foreground">No files changed</div>
            )
          ) : files?.error ? (
            <div className="py-2 pr-3 pl-9 text-[12px] text-destructive">{files.error}</div>
          ) : (
            <div className="flex py-2 pl-9">
              <Spinner className="size-3.5" />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function CommitsView({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const commits = useReview((s) => s.commits[cwd])
  useEffect(() => loadCommits(cwd), [cwd])

  if (!commits?.value) {
    if (commits?.error) {
      return (
        <EmptyState icon={<GitCommitHorizontal />} title="Could not list the commits" detail={commits.error}>
          <Button size="sm" variant="outline" className="mt-2" onClick={() => loadCommits(cwd)}>
            <RefreshCw />
            Try again
          </Button>
        </EmptyState>
      )
    }
    return (
      <div className="flex flex-1 items-center justify-center pb-12">
        <Spinner />
      </div>
    )
  }
  if (!commits.value.length) {
    return <EmptyState icon={<GitCommitHorizontal />} title="No commits yet" detail="Commits on this branch show here." />
  }
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        <span className="text-[12.5px] text-muted-foreground">
          {commits.value.length === 60 ? 'Latest 60 commits' : `${commits.value.length} commit${commits.value.length > 1 ? 's' : ''}`}
        </span>
        <span className="flex-1" />
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="Refresh" onClick={() => loadCommits(cwd)}>
          <RefreshCw className={cn('size-3.5', commits.loading && 'animate-spin')} />
        </Button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {commits.value.map((c) => (
          <CommitRow key={c.sha} cwd={cwd} commit={c} />
        ))}
      </div>
    </>
  )
}
