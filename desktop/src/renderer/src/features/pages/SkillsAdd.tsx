// Settings › Skills: adding skills. From a GitHub repository (or any git
// address) or a folder of this Mac: the service looks for folders with a
// `SKILL.md` there, those picked are copied into `~/.agents/skills`. Or a new
// one, started there with its name and description and opened to write.

import { FolderOpen, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ErrorLine, Modal, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { t, tf } from '@/i18n'
import { client, failed, notify } from '@/store/app'
import type { Skill } from './SettingsSkills'

interface Found {
  name: string
  description: string
  path: string
  /** A skill of that name is there already: installing replaces the global one. */
  there: boolean
}

/** A name for a new skill: lower case letters, digits and hyphens. */
export const skillName = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64)

export function InstallSkills({
  open,
  onOpenChange,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: (skills: Skill[]) => void
}) {
  const [source, setSource] = useState('')
  const [found, setFound] = useState<Found[] | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!open) return
    setSource('')
    setFound(null)
    setError(undefined)
  }, [open])
  const look = (from = source): void => {
    if (!from.trim()) return
    setBusy(t('Looking for skills…'))
    setError(undefined)
    setFound(null)
    client
      .request('skills/scan', { source: from.trim() }, 150_000)
      .then((p) => {
        const skills = (p.skills as unknown as Found[]) ?? []
        setFound(skills)
        setTicked(new Set(skills.map((s) => s.path)))
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(null))
  }
  const install = (): void => {
    setBusy(t('Adding…'))
    client
      .request('skills/install', { paths: [...ticked] }, 60_000)
      .then((p) => {
        onDone((p.skills as unknown as Skill[]) ?? [])
        const added = (p.added as unknown as string[]) ?? []
        notify(added.length === 1 ? tf('Every agent has {} now', added[0]) : tf('Added {} skills', added.length))
        onOpenChange(false)
      })
      .catch(failed(t('Could not add the skills')))
      .finally(() => setBusy(null))
  }
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      width={580}
      title={t('Add skills')}
      about={t(
        'From a GitHub repository or a folder of this Mac. They are copied to ~/.agents/skills, for every agent.',
      )}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          {found && found.length > 0 && (
            <Button onClick={install} disabled={!!busy || ticked.size === 0}>
              {busy && <Spinner className="size-3.5" />}
              {ticked.size === 1 ? t('Add 1 skill') : tf('Add {} skills', ticked.size)}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-3">
        <div className="flex gap-2">
          <Input
            autoFocus
            value={source}
            onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') look()
            }}
            placeholder={t('owner/repo, a GitHub link, or ~/a/folder')}
            className="font-mono text-[12.5px]"
            spellCheck={false}
            aria-label={t('Where from')}
          />
          <Button variant="secondary" className="h-9" disabled={!!busy || !source.trim()} onClick={() => look()}>
            <Search />
            {t('Look')}
          </Button>
          <Button
            variant="ghost"
            className="h-9"
            disabled={!!busy}
            onClick={() =>
              void window.aries.pickFolder().then((folder) => {
                if (!folder) return
                setSource(folder)
                look(folder)
              })
            }
          >
            <FolderOpen />
            {t('Folder…')}
          </Button>
        </div>
        {busy && !found ? (
          <div className="flex items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Spinner className="size-4" />
            {busy}
          </div>
        ) : error ? (
          <ErrorLine message={error} onRetry={() => look()} />
        ) : found ? (
          <div className="flex max-h-[45vh] flex-col overflow-y-auto rounded-lg border">
            {found.map((s) => {
              const on = ticked.has(s.path)
              return (
                <label
                  key={s.path}
                  className="flex cursor-pointer items-start gap-3 border-b border-border/50 px-3 py-2.5 last:border-b-0 hover:bg-accent/50"
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={on}
                    onCheckedChange={(v) =>
                      setTicked((all) => {
                        const next = new Set(all)
                        if (v === true) next.add(s.path)
                        else next.delete(s.path)
                        return next
                      })
                    }
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-2 text-[13px] font-medium">
                      {s.name}
                      {s.there && (
                        <span className="text-[11px] font-normal text-warning">{t('There already: replaced')}</span>
                      )}
                    </span>
                    <span className="line-clamp-2 text-[12px] text-muted-foreground">
                      {s.description || t('No description')}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        ) : (
          <p className="text-[12px] leading-relaxed text-muted-foreground">
            {t(
              'A skill is a folder with a SKILL.md. A repository may hold several, in skills/ or .claude/skills/; all found are listed to pick from.',
            )}
          </p>
        )}
      </div>
    </Modal>
  )
}

export function NewSkill({
  open,
  onOpenChange,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: (skills: Skill[]) => void
}) {
  const [name, setName] = useState('')
  const [about, setAbout] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!open) return
    setName('')
    setAbout('')
  }, [open])
  const create = (): void => {
    setSaving(true)
    client
      .request('skills/create', { name, description: about }, 30_000)
      .then((p) => {
        onDone((p.skills as unknown as Skill[]) ?? [])
        onOpenChange(false)
        const file = typeof p.file === 'string' ? p.file : null
        notify(
          tf('Made {}: write what to do in its SKILL.md', name),
          'info',
          file ? { label: t('Open SKILL.md'), run: () => void window.aries.openInEditor?.(file, 'finder') } : undefined,
        )
      })
      .catch(failed(t('Could not make the skill')))
      .finally(() => setSaving(false))
  }
  const ready = name.length > 0 && !name.endsWith('-') && about.trim().length > 0
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      width={520}
      title={t('New skill')}
      about={t('It starts in ~/.agents/skills, for every agent, with a SKILL.md for you to write what to do.')}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          <Button onClick={create} disabled={saving || !ready}>
            {saving && <Spinner className="size-3.5" />}
            {t('Create')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-3">
        <label className="flex flex-col gap-1.5 text-[12px] text-muted-foreground">
          {t('Name')}
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(skillName(e.target.value))}
            placeholder="release-notes"
            className="font-mono"
            spellCheck={false}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-[12px] text-muted-foreground">
          {t('What it is for')}
          <Textarea
            value={about}
            onChange={(e) => setAbout(e.target.value)}
            rows={3}
            placeholder={t('Writes release notes from merged PRs. Use when asked for release notes or a changelog.')}
            className="text-[13px]"
          />
          <span className="text-[11.5px]">
            {t('Agents pick a skill by this, so say what it does and when to use it.')}
          </span>
        </label>
      </div>
    </Modal>
  )
}
