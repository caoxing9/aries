// Settings › Skills › Clean up: what is worth a look in the skills, each
// with its remedy. Versions of a name that differ (an agent may take another
// than the one thought), copies of one kept twice as folders, links to what
// is gone and skills an agent cannot read right, those not used for a while
// (from the agents' records of their conversations), and the backups of what
// was moved aside. Nothing is deleted but the backups, and those when asked.

import { FolderOpen, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Badge, Confirm, Modal, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { isZh, t, tf } from '@/i18n'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { client, failed, notify } from '@/store/app'
import { agoLong } from './dialogLib'
import { mainCopy, type Skill, type SkillUsage } from './SettingsSkills'

export interface BrokenLink {
  path: string
  target: string
}

interface Backups {
  backups: { path: string; at?: number | null; size: number }[]
  dir: string
  size: number
}

/** Versions of it that differ. */
export const conflicted = (s: Skill): boolean => s.versions > 1 && !s.magpie

/** One version, kept as more than one folder. */
export const duplicated = (s: Skill): boolean =>
  s.versions === 1 && !s.magpie && s.copies.filter((c) => !c.link).length > 1

/** Something an agent would not read right. */
export const troubled = (s: Skill): boolean => s.copies.some((c) => (c.problems ?? []).length > 0)

/** Not used since `days` ago, or not at all in what was read. */
export function unused(s: Skill, usage: Record<string, SkillUsage>, days: number, now = Date.now()): boolean {
  if (s.magpie) return false
  const last = usage[s.name]?.last
  return !last || now - last > days * 86_400_000
}

export const PROBLEMS: Record<string, string> = {
  'no-front-matter': 'SKILL.md has no front matter (--- … ---): agents may not load it',
  'no-description': 'No description: agents choose a skill by it',
  'name-differs': 'Its name in SKILL.md is not its folder’s: some agents take the one, some the other',
}

const size = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

export const lastUsed = (u: SkillUsage | undefined): string =>
  u?.last ? tf('Used {}', agoLong(new Date(u.last).toISOString())) : t('Not used')

function Section({
  title,
  count,
  about,
  action,
  children,
}: {
  title: string
  count: number
  about?: string
  action?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-1.5 border-b pb-3 last:border-b-0">
      <div className="flex items-center gap-2">
        <h3 className="text-[13px] font-medium">{title}</h3>
        <Badge tone={count ? 'warning' : 'muted'}>{count}</Badge>
        <span className="flex-1" />
        {action}
      </div>
      {about && <p className="text-[12px] text-muted-foreground">{about}</p>}
      {count > 0 && children}
    </section>
  )
}

function Names({ skills, onOpen }: { skills: Skill[]; onOpen: (s: Skill) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {skills.map((s) => (
        <button
          key={s.name}
          type="button"
          onClick={() => onOpen(s)}
          className="rounded-md border px-2 py-0.5 text-[12px] hover:bg-accent"
        >
          {s.name}
        </button>
      ))}
    </div>
  )
}

export function SkillsCleanup({
  open,
  onOpenChange,
  skills,
  broken,
  usage,
  since,
  onSkills,
  onOpenSkill,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  skills: Skill[]
  broken: BrokenLink[]
  /** Uses by name; null while they are being counted. */
  usage: Record<string, SkillUsage> | null
  /** Since when the conversations read go back. */
  since?: number | null
  onSkills: (payload: Record<string, unknown>) => void
  onOpenSkill: (s: Skill) => void
}) {
  const [busy, setBusy] = useState(false)
  const [days, setDays] = useState(60)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [backups, setBackups] = useState<Backups | null>(null)
  const [clearing, setClearing] = useState<number | null>(null)
  const [removing, setRemoving] = useState(false)
  useEffect(() => {
    if (!open) return
    setPicked(new Set())
    client
      .request('skills/backups', {}, 30_000)
      .then((p) => setBackups(p as unknown as Backups))
      .catch(() => setBackups(null))
  }, [open])
  const conflicts = useMemo(() => skills.filter(conflicted), [skills])
  const twice = useMemo(() => skills.filter(duplicated), [skills])
  const troubles = useMemo(() => skills.filter(troubled), [skills])
  const idle = useMemo(() => (usage ? skills.filter((s) => unused(s, usage, days)) : []), [skills, usage, days])
  const run = (
    kind: string,
    body: Record<string, unknown>,
    done: (p: Record<string, unknown>) => void,
  ): Promise<void> => {
    setBusy(true)
    return client
      .request(kind, body, 60_000)
      .then((p) => done(p as Record<string, unknown>))
      .catch(failed(t('Could not clean up')))
      .finally(() => setBusy(false))
  }
  const merge = async (many: Skill[]): Promise<void> => {
    for (const s of many) {
      const keep = mainCopy(s)
      if (keep) await run('skills/keep', { name: s.name, path: keep.path }, onSkills)
    }
    notify(many.length === 1 ? tf('{} is kept once now', many[0].name) : tf('{} skills are kept once now', many.length))
  }
  const sinceDay = since
    ? new Date(since).toLocaleDateString(isZh() ? 'zh-CN' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : ''
  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        width={640}
        title={t('Clean up skills')}
        footer={
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('Close')}
          </Button>
        }
      >
        <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pb-3">
          <Section
            title={t('Versions that differ')}
            count={conflicts.length}
            about={t(
              'Copies of one name with different files: each agent takes one of them, maybe not the one you think. Open one to see which agent takes which, and keep one.',
            )}
          >
            <Names skills={conflicts} onOpen={onOpenSkill} />
          </Section>
          <Section
            title={t('Kept more than once')}
            count={twice.length}
            about={t('The same files in more than one folder: kept once, with links where agents need them.')}
            action={
              twice.length > 0 && (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void merge(twice)}>
                  {t('Keep each once')}
                </Button>
              )
            }
          >
            <Names skills={twice} onOpen={onOpenSkill} />
          </Section>
          <Section
            title={t('Broken')}
            count={broken.length + troubles.length}
            about={t('Links to folders that are gone, and skills an agent may not read right.')}
            action={
              broken.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run('skills/clean-links', {}, (p) => {
                      onSkills(p)
                      notify(tf('Took out {} broken links', (p.cleaned as unknown[] | undefined)?.length ?? 0))
                    })
                  }
                >
                  {t('Take out broken links')}
                </Button>
              )
            }
          >
            {broken.length > 0 && (
              <div className="flex flex-col gap-0.5 font-mono text-[11px] text-muted-foreground">
                {broken.map((b) => (
                  <span key={b.path} className="truncate" title={`${b.path} → ${b.target}`}>
                    {b.path} → {b.target}
                  </span>
                ))}
              </div>
            )}
            {troubles.length > 0 && <Names skills={troubles} onOpen={onOpenSkill} />}
          </Section>
          <Section
            title={t('Not used for a while')}
            count={idle.length}
            about={
              usage
                ? sinceDay
                  ? tf(
                      'From the conversations of Claude Code, Codex and those Aries ran, since {}. Removed ones go to the backup folder.',
                      sinceDay,
                    )
                  : t('From the conversations of Claude Code, Codex and those Aries ran.')
                : t('Counting uses in the agents’ conversations…')
            }
            action={
              <span className="flex items-center gap-0.5">
                {!usage && <Spinner className="size-3.5" />}
                {[30, 60, 90].map((d) => (
                  <Button
                    key={d}
                    size="sm"
                    variant={days === d ? 'secondary' : 'ghost'}
                    className="h-7 px-2 tabular-nums"
                    onClick={() => setDays(d)}
                  >
                    {tf('{} days', d)}
                  </Button>
                ))}
              </span>
            }
          >
            <div className="flex flex-col">
              {idle.map((s) => (
                <label
                  key={s.name}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-[12.5px] hover:bg-accent/50"
                >
                  <Checkbox
                    checked={picked.has(s.name)}
                    onCheckedChange={() =>
                      setPicked((all) => {
                        const next = new Set(all)
                        if (next.has(s.name)) next.delete(s.name)
                        else next.add(s.name)
                        return next
                      })
                    }
                  />
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="text-[11px] text-muted-foreground">{lastUsed(usage?.[s.name])}</span>
                </label>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="link"
                className="h-7 px-1"
                onClick={() => setPicked(picked.size === idle.length ? new Set() : new Set(idle.map((s) => s.name)))}
              >
                {picked.size === idle.length ? t('Clear selection') : t('Select all')}
              </Button>
              <span className="flex-1" />
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-destructive hover:text-destructive"
                disabled={busy || picked.size === 0}
                onClick={() => setRemoving(true)}
              >
                <Trash2 />
                {tf('Remove {}', picked.size)}
              </Button>
            </div>
          </Section>
          <Section
            title={t('Backups')}
            count={backups?.backups.length ?? 0}
            about={
              backups
                ? tf('What was moved aside, {} in all.', size(backups.size))
                : t('What was moved aside, kept in the backup folder of Aries.')
            }
            action={
              backups && (
                <span className="flex items-center gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    title={revealLabel()}
                    aria-label={revealLabel()}
                    onClick={() => void window.aries.revealPath(backups.dir)}
                  >
                    <FolderOpen className="size-3.5" />
                  </Button>
                  {backups.backups.length > 0 && (
                    <>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setClearing(30)}>
                        {t('Delete older than 30 days')}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setClearing(0)}>
                        {t('Delete all')}
                      </Button>
                    </>
                  )}
                </span>
              )
            }
          />
        </div>
      </Modal>
      <Confirm
        open={removing}
        onOpenChange={setRemoving}
        title={tf('Remove {} skills?', picked.size)}
        about={t(
          'No agent will have them from its next message. Their folders are moved to the backup folder of Aries, not deleted.',
        )}
        confirm={t('Remove')}
        onConfirm={() =>
          void run('skills/remove', { names: [...picked] }, (p) => {
            onSkills(p)
            notify(tf('Removed {} skills', picked.size))
            setPicked(new Set())
          })
        }
      />
      <Confirm
        open={clearing !== null}
        onOpenChange={(o) => !o && setClearing(null)}
        title={clearing === 0 ? t('Delete every backup?') : t('Delete backups older than 30 days?')}
        about={t('They are deleted for good: what was moved aside cannot be put back after.')}
        confirm={t('Delete')}
        onConfirm={() =>
          clearing !== null &&
          void run('skills/backups/clear', { olderThanDays: clearing }, (p) => {
            setBackups(p as unknown as Backups)
            notify(tf('Deleted {} backups', (p.cleared as number | undefined) ?? 0))
          })
        }
      />
    </>
  )
}

/** Which copy each agent takes, said for a skill with versions that differ. */
export function TakenBy({ skill, labels }: { skill: Skill; labels: [string, string][] }) {
  return (
    <span className="flex flex-col gap-0.5">
      {labels
        .filter(([id]) => skill.uses?.[id]?.length)
        .map(([id, label]) => {
          const taken = (skill.uses?.[id] ?? []).map((at) => skill.copies[at]).filter(Boolean)
          const versions = [...new Set(taken.map((c) => c.version + 1))]
          const both = versions.length > 1
          return (
            <span key={id} className={cn(both && 'text-warning')}>
              {both
                ? tf('{} sees versions {} at once', label, versions.join(', '))
                : tf('{} takes version {} ({})', label, versions[0], taken[0]?.shown ?? '')}
            </span>
          )
        })}
    </span>
  )
}
