// The explorer's Changes page: every changed file's diff, live, one under the other in
// one scroll, under a slim row with the count and the totals. The whole
// view, split or with line comments, is a tab away ("Open in a tab").

import { FileDiff, Maximize2, RefreshCw } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { plural, t } from '@/i18n'
import { providerAvailable, type Workspace } from '@aries/core/model'
import { useApp } from '@/store/app'
import { showPane } from '../tabs/store'
import { ReviewWithButton } from '../orchestration'
import { totals } from './diff'
import { DiffFiles } from './DiffFiles'
import { EmptyState, Spinner, Stat } from './parts'
import { quoteDiff, reloadChanges, useReview, watchChanges } from './store'

export function ChangesPanel({ workspace }: { workspace: Workspace }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-panel-page="changes">
      <Changes workspace={workspace} />
    </div>
  )
}

function Changes({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const changes = useReview((s) => s.changes[cwd])
  const multiProvider = useApp((s) => s.providers.filter(providerAvailable).length >= 2)
  useEffect(() => watchChanges(cwd), [cwd])

  const files = changes?.files ?? []
  if (!changes?.loaded) {
    return (
      <div className="flex flex-1 items-center justify-center pb-12">
        <Spinner />
      </div>
    )
  }
  if (changes.error && !files.length) {
    return (
      <EmptyState icon={<FileDiff />} title={t('Could not read the changes')} detail={changes.error}>
        <Button size="sm" variant="outline" className="mt-2" onClick={() => reloadChanges(cwd)}>
          <RefreshCw />
          {t('Try again')}
        </Button>
      </EmptyState>
    )
  }
  if (!files.length) {
    return changes.tooLarge ? (
      <EmptyState
        icon={<FileDiff />}
        title={t('Too many changes to show')}
        detail={t('Commit some of them, or look in a terminal.')}
      />
    ) : (
      <EmptyState icon={<FileDiff />} title={t('No changes')} detail={t('What the agents change shows here.')} />
    )
  }
  return (
    <>
      <div className="flex h-[30px] shrink-0 items-center gap-1.5 pr-2 pl-3">
        <span className="text-[12px] text-muted-foreground">{plural(files.length, '1 file', '{} files')}</span>
        <Stat {...totals(files)} />
        <span className="flex-1" />
        <ReviewWithButton workspace={workspace} paths={files.map((f) => f.path)} compact={!multiProvider} />
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          title={t('Open in a tab')}
          aria-label={t('Open in a tab')}
          onClick={() => showPane(cwd, { kind: 'diff', path: null })}
        >
          <Maximize2 className="size-4" />
        </Button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <DiffFiles
          files={files}
          layout="unified"
          className="text-[12px]"
          onQuote={(path, r, words) => quoteDiff(workspace, path, r, words)}
        />
      </div>
    </>
  )
}

/** The workspace's `+adds −dels`, when there are any (beside Changes in the explorer's launcher). */
export function ChangesBadge({ workspace }: { workspace: Workspace }) {
  // While the page shows them, the live changes; else the workspace's record.
  const live = useReview((s) => (s.watching === workspace.directory ? s.changes[workspace.directory] : undefined))
  const sum =
    live?.loaded && !live.error
      ? totals(live.files)
      : { additions: workspace.additions, deletions: workspace.deletions }
  if (!sum.additions && !sum.deletions) return null
  return <Stat {...sum} className="gap-1" />
}
