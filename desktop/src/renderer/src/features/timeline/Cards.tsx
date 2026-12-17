import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Copy,
  ExternalLink,
  Eye,
  File,
  FileDiff,
  FilePen,
  FileText,
  FolderOpen,
  Globe,
  ImageIcon,
  Layers,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Play,
  Sparkles,
  X,
} from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { isZh, plural, t, tf } from '@/i18n'
import type { Item, TodoLine } from '@aries/core/timeline'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { ImageViewer } from '../conversation/Attachments'
import { notify } from '@/store/app'
import { openPanel } from '@/store/layout'
import { openPathFromConversation } from '@/features/terminal/files'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { StatusDot } from '../StatusDot'
import {
  type ArtifactItem,
  describe,
  formatTurnMeta,
  type Group,
  liveTurnKey,
  resolveLiveTurnStart,
  shortCount,
  targetShown,
  tokensIn,
  type TurnDurationPlacement,
  turnHumanStartedAt,
  type TurnMeta,
  turnStartedAt,
  workChanges,
  workSummary,
  workTally,
} from '@aries/core/fold'
import { subscribeTick } from '../orchestration/activity'
import {
  isPagePath,
  openPageFromConversation,
  openPath,
  pressFile,
  previewPath,
  setFold,
  showPathBeside,
  statPaths,
  useTimelineUi,
} from './store'
import {
  elapsed,
  extOf,
  fileKind,
  fileSize,
  fileUrl,
  gist,
  middleCut,
  nameOf,
  shortDir,
  workingLabel,
} from '@aries/core/text'
import { Lines, ToolGlyph, toolVerb } from './ToolRow'

const KIND_ICONS: Record<string, typeof File> = {
  image: ImageIcon,
  text: FileText,
  layers: Layers,
  archive: Archive,
  play: Play,
  globe: Globe,
  file: File,
}

function KindIcon({ name, size = 14 }: { name: string; size?: number }) {
  const { icon, tone } = fileKind(name)
  const Icon = KIND_ICONS[icon] ?? File
  return <Icon style={{ width: size, height: size, color: tone }} className="shrink-0" />
}

/**
 * A turn's work done, one line (the quiet display's, as DSH Go's): what it
 * did said as a sentence ("Ran 3 commands, edited 2 files, 1 failed"),
 * the lines its edits added and took out; pressed, its steps show under it.
 */
export function WorkLine({ agentId, items, group }: { agentId: string; items: Item[]; group: Group }) {
  const [tl] = workTally(items, group.start, group.end)
  const [summary, added, removed] = workSummary(items, group.start, group.end)
  let words: string
  if (tl.calls > 0) {
    words = describe(summary)
    if (tl.failed > 0) words += t(', ') + tf('{} failed', tl.failed)
    if (tl.stopped) words = `${t('Stopped')} · ${words}`
  } else {
    const hasThought = items.slice(group.start, group.end).some((i) => i.kind === 'reasoning' && i.text.trim())
    if (hasThought && tl.messages === 0 && tl.failed === 0 && !tl.stopped) {
      words = group.live ? t('Thinking…') : t('Thought')
    } else {
      const parts = [tl.stopped ? t('Stopped') : t('Completed')]
      if (tl.messages > 0) parts.push(tl.messages === 1 ? t('1 message') : tf('{} messages', tl.messages))
      if (tl.failed > 0) parts.push(tf('{} failed', tl.failed))
      words = parts.join(' · ')
    }
  }
  const Icon = tl.failed > 0 ? CircleAlert : CircleCheck
  return (
    <button
      type="button"
      data-find-skip=""
      onClick={() => setFold(agentId, group.id, !group.open)}
      aria-expanded={group.open}
      className="group/work -mx-2 flex h-7 w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 text-left select-none hover:bg-(--hl)"
    >
      <Icon className="size-3.5 shrink-0 text-(--fg-faint)" />
      <span className="min-w-0 shrink truncate text-[12px] text-muted-foreground group-hover/work:text-foreground">
        {words}
      </span>
      <Lines added={added} removed={removed} className="font-sans text-[12px]" />
      <ChevronRight
        className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', group.open && 'rotate-90')}
      />
    </button>
  )
}

/** A run of calls, one line, as Claude's apps write it: what they did ("Ran 6 commands"), the lines they changed, how many failed; pressed, the calls under it. */
export function GroupLine({ agentId, items, group }: { agentId: string; items: Item[]; group: Group }) {
  const [summary, added, removed] = workSummary(items, group.start, group.end)
  return (
    <button
      type="button"
      data-find-skip=""
      onClick={() => setFold(agentId, group.id, !group.open)}
      aria-expanded={group.open}
      className="group/run -mx-2 flex min-h-[30px] max-w-[calc(100%+1rem)] items-center gap-2 self-start rounded-lg px-2 text-left select-none hover:bg-(--hl)"
    >
      <span className="min-w-0 shrink truncate text-[14px] text-muted-foreground group-hover/run:text-foreground">
        {describe(summary)}
      </span>
      <Lines added={added} removed={removed} className="font-sans text-[13px]" />
      {summary.failed > 0 && (
        <span className="flex shrink-0 items-center gap-0.5 text-(--danger)">
          <X className="size-3.5" />
          <span className="mt-px text-[12px]">{summary.failed}</span>
        </span>
      )}
      {summary.running > 0 && <StatusDot status="running" />}
      <ChevronRight
        className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', group.open && 'rotate-90')}
      />
    </button>
  )
}

/** Seconds the running turn (`items[start..end]`) has run, on the shared 1s clock (monotonic across deltas). */
function useRunning(agentId: string, items: Item[], start: number, end: number, on: boolean, runHint?: string): number {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [on])
  if (!on) return 0
  const now = Date.now()
  const started = resolveLiveTurnStart(
    agentId,
    liveTurnKey(items, start),
    turnHumanStartedAt(items, start),
    turnStartedAt(items, start, end),
    now,
    runHint,
  )
  return Math.max(0, Math.floor((now - started) / 1000))
}

/**
 * Pure thinking disclosure for thinking-only turns in quiet mode:
 * "Thinking…" while live, "Thought >" once done. Never carries a clock (Single Clock Owner).
 */
export function ThinkingLine({
  agentId,
  id,
  open,
  live = false,
}: {
  agentId: string
  id: string
  open: boolean
  live?: boolean
}) {
  return (
    <button
      type="button"
      data-find-skip=""
      data-testid="thinking-line"
      onClick={() => setFold(agentId, id, !open)}
      aria-expanded={open}
      className="group/thought -mx-2 flex min-h-[30px] max-w-[calc(100%+1rem)] items-center gap-1.5 self-start rounded-lg px-2 text-left select-none hover:bg-(--hl)"
    >
      <span
        className={cn(
          'text-[14px] text-muted-foreground group-hover/thought:text-foreground',
          live && 'light-sweep-text',
        )}
      >
        {live ? t('Thinking…') : t('Thought')}
      </span>
      <ChevronRight
        className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-90')}
      />
    </button>
  )
}

/** How many files a turn's card lists before "N more". */
const CHANGES_SHOWN = 5

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
      {added > 0 && <span className="text-(--ok)">+{added}</span>}
      {removed > 0 && <span className="text-(--danger)">-{removed}</span>}
    </span>
  )
}

/**
 * What a finished turn changed, under its reply: folded, one line saying how
 * many files and lines; opened, each file with the lines it gained and lost
 * (the first few), and the rest a press away in the changes panel.
 */
export function ChangesCard({ items, start, end }: { items: Item[]; start: number; end: number }) {
  const list = workChanges(items.slice(start, end))
  const [open, setOpen] = useState(false)
  const added = list.reduce((a, f) => a + f.added, 0)
  const removed = list.reduce((a, f) => a + f.removed, 0)
  const more = list.length - CHANGES_SHOWN
  return (
    <div
      data-find-skip=""
      className="mb-1 flex flex-col rounded-2xl bg-background p-1 shadow-sm ring-1 ring-black/[0.04] select-none dark:ring-white/5"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="group/changes flex h-10 w-full items-center gap-2.5 rounded-xl pr-3 pl-1.5 text-left transition-colors hover:bg-(--hl) active:scale-[0.995]"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.05] text-muted-foreground transition-colors group-hover/changes:text-foreground">
          <FileDiff className="size-3.5" />
        </span>
        <span className="text-[13px] font-medium text-foreground">
          {plural(list.length, 'Changed 1 file', 'Changed {} files')}
        </span>
        <Counts added={added} removed={removed} />
        <span className="flex-1" />
        <ChevronDown
          className={cn(
            'size-4 shrink-0 text-(--fg-faint) transition-transform duration-200 group-hover/changes:text-muted-foreground',
            open && 'rotate-180',
          )}
        />
      </button>
      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-200 ease-out',
          open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <div className="min-h-0 overflow-hidden" inert={!open}>
          <div className="mx-1.5 mt-1 mb-0.5 h-px bg-border/70" />
          <div className="flex flex-col gap-px pt-0.5">
            {list.slice(0, CHANGES_SHOWN).map((f) => {
              const pressable = f.path.startsWith('/') || f.path.startsWith('~/')
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => pressable && pressFile(f.path)}
                  className={cn(
                    'flex h-8 min-w-0 items-center gap-2.5 rounded-xl pr-3 pl-2.5 text-left transition-colors',
                    pressable && 'hover:bg-(--hl)',
                  )}
                >
                  <FileText className="size-3.5 shrink-0 text-(--fg-faint)" />
                  <span className="max-w-[60%] shrink truncate text-[12.5px] text-foreground">{nameOf(f.path)}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-(--fg-faint)">
                    {shortDir(f.path)}
                  </span>
                  <Counts added={f.added} removed={f.removed} />
                </button>
              )
            })}
            <button
              type="button"
              onClick={() => openPanel('changes', 'right')}
              className="group/view flex h-8 items-center gap-1 self-start rounded-xl px-2.5 text-[12px] font-medium text-primary transition-colors hover:bg-primary/[0.08]"
            >
              {more > 0 ? tf('View the other {} files', more) : t('View changes')}
              <ChevronRight className="size-[13px] transition-transform group-hover/view:translate-x-0.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** What a made file's menu offers: preview it here, open it, show it in the Finder, copy its path. */
function FileMenuItems({
  path,
  Item: MenuItem,
  Separator,
}: {
  path: string
  Item: typeof DropdownMenuItem
  Separator: typeof DropdownMenuSeparator
}) {
  return (
    <>
      <MenuItem onSelect={() => previewPath(path)}>
        <Eye />
        {t('Preview in Aries')}
      </MenuItem>
      <MenuItem onSelect={() => openPathFromConversation(path)}>
        <FilePen />
        {t('Open in the editor')}
      </MenuItem>
      <MenuItem onSelect={() => openPath(path)}>
        <ExternalLink />
        {t('Open')}
      </MenuItem>
      <MenuItem onSelect={() => openPath(path, true)}>
        <FolderOpen />
        {revealLabel()}
      </MenuItem>
      <Separator />
      <MenuItem
        onSelect={() => {
          void navigator.clipboard.writeText(path)
          notify(t('Copied'))
        }}
      >
        <Copy />
        {t('Copy path')}
      </MenuItem>
    </>
  )
}

function FileMenu({ path }: { path: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('More')}
          className="-mr-1.5 flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl)"
        >
          <MoreHorizontal className="size-[15px]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[200px]">
        <FileMenuItems path={path} Item={DropdownMenuItem} Separator={DropdownMenuSeparator} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A file a preview can show: a picture, a web page. */
const showsItself = (path: string) => {
  const name = nameOf(path)
  return fileKind(name).icon === 'image' || ['html', 'htm'].includes(extOf(name))
}

/** A made file as a small card (Claude's): its kind in a badge, its name, its size; a press opens it, its menu on a right click. */
function FileCard({ path }: { path: string }) {
  const name = nameOf(path)
  const ext = extOf(name).toUpperCase()
  const size = useTimelineUi((s) => (s.stats[path]?.exists && !s.stats[path]?.dir ? s.stats[path].size : undefined))
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          aria-label={name}
          onClick={() => previewPath(path)}
          className="flex h-10 max-w-[320px] items-center gap-2 rounded-lg border bg-background pr-3 pl-1.5 shadow-sm hover:bg-(--hl)"
        >
          {!ext || ext.length > 4 ? (
            <span className="flex h-[22px] w-8 items-center justify-center">
              <KindIcon name={name} />
            </span>
          ) : (
            <span className="flex h-[22px] min-w-8 items-center justify-center rounded-sm border px-[5px] text-[11px] font-medium text-muted-foreground">
              {ext}
            </span>
          )}
          <span className="min-w-0 shrink truncate text-[12px] text-foreground">{middleCut(name, 24)}</span>
          {size !== undefined && <span className="shrink-0 text-[11px] text-(--fg-faint)">{fileSize(size)}</span>}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-[200px]">
        <FileMenuItems
          path={path}
          Item={ContextMenuItem as unknown as typeof DropdownMenuItem}
          Separator={ContextMenuSeparator as unknown as typeof DropdownMenuSeparator}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** Anything naming a file (a reply's chip or link): its menu on a right click, as a made file's card has. */
export function FileContextMenu({ path, children }: { path: string; children: React.ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-[200px]">
        <FileMenuItems
          path={path}
          Item={ContextMenuItem as unknown as typeof DropdownMenuItem}
          Separator={ContextMenuSeparator as unknown as typeof DropdownMenuSeparator}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** How large a made file shows: a page or an icon fills this box on its card; a picture fits inside it, never larger than itself. */
const PREVIEW_W = 320
const PREVIEW_H = 160

/** A made picture, bare in the conversation: the whole of it within PREVIEW_W × PREVIEW_H (never cropped, stretched or
 *  blown up), no card and no name around it. Pressed, it shows large over everything; held over, Open and "⋯" show on
 *  its corner, and its name in a tip. */
function MadeImage({ path }: { path: string }) {
  const name = nameOf(path)
  const [shown, setShown] = useState(false)
  return (
    <div className="group/pic relative max-w-full">
      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <button type="button" aria-label={name} onClick={() => setShown(true)} className="block hover:opacity-90">
            <img
              src={fileUrl(path)}
              alt=""
              className="block h-auto w-auto rounded-lg object-contain"
              style={{
                maxWidth: `min(100%, ${PREVIEW_W}px)`,
                maxHeight: PREVIEW_H,
              }}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent>{name}</TooltipContent>
      </Tooltip>
      <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5 rounded-lg bg-background/90 p-0.5 opacity-0 shadow-sm transition-opacity group-hover/pic:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[12px]" onClick={() => openPath(path)}>
          {t('Open')}
        </Button>
        <FileMenu path={path} />
      </div>
      <ImageViewer url={shown ? fileUrl(path) : null} onClose={() => setShown(false)} />
    </div>
  )
}

/** One made file that shows itself: a picture bare; a page or other file large on a card over its name, kind and
 *  folder, Open and "⋯". */
function MadePreview({ path }: { path: string }) {
  const name = nameOf(path)
  const { word, icon } = fileKind(name)
  const dir = shortDir(path)
  const ext = extOf(name)
  if (icon === 'image') return <MadeImage path={path} />
  return (
    <div
      className="w-full overflow-hidden rounded-xl border bg-background"
      style={{ maxWidth: `min(100%, ${PREVIEW_W}px)` }}
    >
      <button
        type="button"
        aria-label={name}
        onClick={() => pressFile(path)}
        className="relative flex w-full items-center justify-center overflow-hidden bg-secondary hover:opacity-[0.72]"
        style={{ height: PREVIEW_H }}
      >
        {ext === 'html' || ext === 'htm' ? (
          // The page itself, still: no scripts, nothing to press in it.
          <iframe
            title={name}
            src={fileUrl(path)}
            sandbox=""
            tabIndex={-1}
            className="pointer-events-none absolute inset-y-0 left-0 h-full w-[calc(100%+16px)] border-0 bg-white"
          />
        ) : (
          <span className="flex size-16 items-center justify-center rounded-2xl border bg-background">
            <KindIcon name={name} size={30} />
          </span>
        )}
      </button>
      <div className="flex items-center gap-2 border-t px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[14px] font-medium text-foreground">{name}</span>
          <span className="truncate text-[11px] text-(--fg-faint)">{dir ? `${word} · ${dir}` : word}</span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => (isPagePath(path) ? showPathBeside(path) : openPath(path))}
        >
          {t('Open')}
        </Button>
        <FileMenu path={path} />
      </div>
    </div>
  )
}

/** How many made files show large before "All N files". */
const MADE_SHOWN = 4

/** The files a turn made, as Claude's: one that shows itself large on a card of its own, any other a small card in a wrapping row. */
export function MadeCards({ paths }: { paths: string[] }) {
  const [all, setAll] = useState(false)
  const pathsKey = paths.join('\0')
  useEffect(() => {
    const local = pathsKey ? pathsKey.split('\0').filter((p) => p.startsWith('/') || p.startsWith('~/')) : []
    if (local.length) statPaths(local)
  }, [pathsKey])
  const stats = useTimelineUi((s) => s.stats)
  // Which files a turn made is a guess from its calls and its reply (a name both say): only those on the computer are
  // cards, once looked at; a name the reply only mentions, or a file gone since, is none ("That file is not there").
  const there = paths.filter((p) => stats[p]?.exists === true && !stats[p].dir)
  const large = there.filter((p) => showsItself(p))
  const small = there.filter((p) => !large.includes(p))
  const shown = all ? large.length : MADE_SHOWN
  if (!there.length) return null
  return (
    <div data-find-skip="" className="my-1 mb-1 flex flex-col gap-2 select-none">
      {small.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {small.map((p) => (
            <FileCard key={p} path={p} />
          ))}
        </div>
      )}
      {/* Pictures side by side, wrapping; a page or other file on a card of its own. */}
      {(() => {
        const list = large.slice(0, shown)
        const pics = list.filter((p) => fileKind(nameOf(p)).icon === 'image')
        return (
          <>
            {pics.length > 0 && (
              <div className="flex flex-wrap items-start gap-x-3 gap-y-4">
                {pics.map((p) => (
                  <MadeImage key={p} path={p} />
                ))}
              </div>
            )}
            {list
              .filter((p) => !pics.includes(p))
              .map((p) => (
                <MadePreview key={p} path={p} />
              ))}
          </>
        )
      })()}
      {large.length > shown && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="flex h-7 items-center gap-1 self-start text-[12px] font-medium text-primary hover:opacity-70"
        >
          {tf('All {} files', large.length)}
          <ChevronDown className="size-[13px]" />
        </button>
      )}
    </div>
  )
}

/** User-facing artifacts (`ArtifactMetadata`) produced in a turn, with open and feedback-reply actions. */
export function ArtifactCards({ items }: { items: ArtifactItem[] }) {
  const ctx = useContext(TimelineActionsContext)
  if (!items.length) return null
  return (
    <div data-find-skip="" data-testid="artifact-cards" className="my-1.5 flex flex-col gap-2 select-none">
      {items.map((a) => {
        const name = nameOf(a.path)
        const dir = shortDir(a.path)
        return (
          <div
            key={a.path}
            className="flex flex-col gap-2 rounded-xl border border-primary/25 bg-primary/[0.03] px-3.5 py-2.5"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 shrink-0 text-primary" />
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-[13.5px] font-medium text-foreground">{name}</span>
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                    {t('Artifact')}
                  </span>
                  {a.requestFeedback && (
                    <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                      {t('Feedback requested')}
                    </span>
                  )}
                </div>
                {dir && <span className="truncate text-[11px] text-(--fg-faint)">{dir}</span>}
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => openPageFromConversation(a.path) || openPathFromConversation(a.path)}
              >
                {t('Open')}
              </Button>
              {a.requestFeedback && ctx && !ctx.readOnly && ctx.focusComposer && (
                <Button size="sm" onClick={() => ctx.focusComposer?.()}>
                  <MessageSquare className="size-3.5" />
                  {t('Reply')}
                </Button>
              )}
            </div>
            {a.summary && <p className="selectable text-[13px] leading-[19px] text-foreground/90">{a.summary}</p>}
          </div>
        )
      })}
    </div>
  )
}

/** The agent's task list, as Claude Code shows it: done ticked in a filled circle, the one under way turning while the agent works. */
export function TodoCard({ lines, running }: { lines: TodoLine[]; running: boolean }) {
  return (
    <div className="my-1 flex flex-col gap-0.5 rounded-xl border px-3 py-2">
      {lines.map((l, i) => (
        <div key={i} className="flex min-h-7 items-center gap-2">
          {l.done ? (
            <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted-foreground">
              <Check className="size-2.5 text-background" strokeWidth={3} />
            </span>
          ) : l.doing && running ? (
            <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
          ) : l.doing ? (
            <CircleDot className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <CircleDashed className="size-4 shrink-0 text-(--fg-faint)" />
          )}
          <span
            className={cn(
              'flex-1 text-[14px] leading-[22px]',
              l.done || l.doing ? 'text-foreground' : 'text-muted-foreground',
            )}
          >
            {l.text}
          </span>
        </div>
      ))}
    </div>
  )
}

/** How many steps the turn's trace lists before "N more". */
const TRACE_SHOWN = 60

/** The trace of a turn (`TurnMeta`): how long, its steps, each step in turn. */
function TurnTrace({ items, meta }: { items: Item[]; meta: TurnMeta }) {
  const began = turnStartedAt(items, meta.start, meta.end) ?? NaN
  const [tl] = workTally(items, meta.body, meta.end)
  let written = 0
  const kinds: [string, string, number][] = []
  const steps: { kind: string; verb: string; what: string; when: string }[] = []
  const first = (text: string) => gist(text, false, 90)
  for (let i = meta.body; i < meta.end; i++) {
    const item = items[i]
    if (!item) continue
    if (item.kind === 'reasoning') {
      written += tokensIn(item.text)
      steps.push({
        kind: 'thinking',
        verb: t('Thinking'),
        what: first(item.text),
        when: '',
      })
    } else if (item.kind === 'assistant') {
      written += tokensIn(item.text)
      const to = Date.parse(item.at ?? '')
      const s = Number.isFinite(began) && Number.isFinite(to) && to >= began ? Math.floor((to - began) / 1000) : -1
      steps.push({
        kind: 'said',
        verb: i === meta.reply ? t('Replied') : t('Said'),
        what: first(item.text),
        when: s >= 0 ? `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '',
      })
    } else if (item.kind === 'tool') {
      const verb = toolVerb(item.detailType, item.name)
      const had = kinds.find((k) => k[0] === item.detailType)
      if (had) had[2]++
      else kinds.push([item.detailType, verb, 1])
      steps.push({
        kind: item.detailType,
        verb,
        what: targetShown(item.detailType, item.summary),
        when: '',
      })
    } else if (item.kind === 'error') steps.push({ kind: 'failed', verb: t('Failed'), what: '', when: '' })
  }
  const timed = steps.some((s) => s.when)
  const summary = formatTurnMeta(meta, isZh())
  return (
    <div className="flex w-[380px] flex-col gap-2 p-1">
      <div className="flex items-center gap-2">
        <span className="text-[12px] font-semibold text-foreground">{t('This turn')}</span>
        <span className="flex-1" />
        {summary && <span className="text-[11px] text-muted-foreground tabular-nums">{summary}</span>}
        {written > 0 && <span className="font-mono text-[11px] text-(--fg-faint)">↓{shortCount(written)}</span>}
      </div>
      {(kinds.length > 0 || tl.failed > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {kinds.map(([kind, verb, n]) => (
            <span
              key={kind}
              className="flex h-[22px] items-center gap-1 rounded-full bg-secondary px-2 text-[11px] text-muted-foreground"
            >
              <ToolGlyph kind={kind} size={14} />
              {verb} ×{n}
            </span>
          ))}
          {tl.failed > 0 && (
            <span className="flex h-[22px] items-center text-[11px] text-(--fg-faint)">
              {tf('{} failed', tl.failed)}
            </span>
          )}
        </div>
      )}
      <div className="h-px bg-border" />
      <div className="scroll-thin flex max-h-80 flex-col gap-px overflow-y-auto">
        {steps.slice(0, TRACE_SHOWN).map((s, i) => (
          <div key={i} className="flex h-6 min-w-0 items-center gap-2">
            {timed && (
              <span className="w-10 shrink-0 font-mono text-[11px] text-(--fg-faint) tabular-nums">{s.when}</span>
            )}
            <ToolGlyph kind={s.kind} size={16} />
            <span className="shrink-0 text-[11px] text-muted-foreground">{s.verb}</span>
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[11px] text-(--fg-faint)',
                ['shell', 'read', 'edit', 'write'].includes(s.kind) && 'font-mono',
              )}
            >
              {s.what}
            </span>
          </div>
        ))}
        {steps.length > TRACE_SHOWN && (
          <span className="text-[11px] text-(--fg-faint)" style={{ paddingLeft: timed ? 48 : 0 }}>
            {tf('{} more', steps.length - TRACE_SHOWN)}
          </span>
        )}
      </div>
    </div>
  )
}

/** Clickable turn timing & trace trigger (`用时 14s · 3 步 ▾`); opens TurnTrace popover. */
export function TurnMetaButton({
  items,
  meta,
  align = 'start',
  flushLeft = false,
  flushRight = false,
  compact = false,
  traceOnly = false,
  hoverOnly = false,
}: {
  items: Item[]
  meta: TurnMeta
  align?: 'start' | 'end'
  flushLeft?: boolean
  flushRight?: boolean
  /** Brief duration only (e.g. `<1s`, `3s`), shown on hover for trivial plain-text replies. */
  compact?: boolean
  /** Shows `Trace ▾` without duration (used on hover when turnDuration === 'off'). */
  traceOnly?: boolean
  /** Visible only while hovering or focusing the parent `.group/reply` (or while popover is open). */
  hoverOnly?: boolean
}) {
  const label = traceOnly
    ? meta.hasWork
      ? t('Trace')
      : ''
    : compact
      ? meta.took !== undefined
        ? elapsed(meta.took)
        : ''
      : formatTurnMeta(meta, isZh())
  if (!label) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-find-skip=""
          data-testid="turn-meta-button"
          className={cn(
            'flex h-[24px] shrink-0 items-center gap-[3px] rounded-md px-1.5 text-[11.5px] text-(--fg-faint) tabular-nums transition-colors hover:bg-(--hl) hover:text-muted-foreground data-[state=open]:bg-(--hl) data-[state=open]:text-foreground',
            flushLeft && '-ml-1.5',
            flushRight && '-mr-1.5',
            hoverOnly &&
              'opacity-0 transition-opacity group-hover/reply:opacity-100 focus-within:opacity-100 data-[state=open]:opacity-100',
          )}
        >
          <span>{label}</span>
          {!compact && <ChevronDown className="size-[11px]" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-auto p-2">
        <TurnTrace items={items} meta={meta} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Standalone turn timing row: at top of turn (`top-left`/`top-right`, owning the live clock and
 * settling in place with zero jump) or at bottom of turn when there is no final assistant reply.
 */
export function TurnMetaRow({
  agentId,
  runHint,
  items,
  meta,
  placement,
  position,
}: {
  agentId: string
  runHint?: string
  items: Item[]
  meta: TurnMeta
  placement: TurnDurationPlacement
  position: 'top' | 'bottom'
}) {
  const running = useRunning(agentId, items, meta.start, meta.end, meta.live, runHint)
  const alignEnd = placement === 'top-right' || placement === 'bottom-right'
  if (meta.live) {
    return (
      <div
        data-find-skip=""
        data-testid="turn-meta-row"
        data-position={position}
        className={cn('flex min-h-[24px] items-center select-none', alignEnd ? 'justify-end' : 'justify-start')}
      >
        <span className="light-sweep-text text-[12px] text-muted-foreground tabular-nums">
          {workingLabel(running, isZh())}
        </span>
      </div>
    )
  }
  const summary = formatTurnMeta(meta, isZh())
  if (!summary) return null
  return (
    <div
      data-find-skip=""
      data-testid="turn-meta-row"
      data-position={position}
      className={cn('flex min-h-[24px] items-center select-none', alignEnd ? 'justify-end' : 'justify-start')}
    >
      <TurnMetaButton
        items={items}
        meta={meta}
        align={alignEnd ? 'end' : 'start'}
        flushLeft={!alignEnd}
        flushRight={alignEnd}
      />
    </div>
  )
}
