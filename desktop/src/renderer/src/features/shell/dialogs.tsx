// The dialogs the frame opens (those the sidebar's rows and the host menu
// ask for): renaming a conversation,
// a workspace, a project or a host; archiving a workspace; its labels; a new
// space; adding a host. One at a time, mounted once (`FrameDialogs`).

import { Plus } from 'lucide-react'
import { useState } from 'react'
import { create } from 'zustand'
import { Modal } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { t, tf } from '@/i18n'
import { LABEL_COLORS } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { archiveWorkspace, notify, renameAgent, renameWorkspace, setLabel, useApp } from '@/store/app'
import { AddHostDialog } from '../hosts/dialogs'
import { renameProject } from '../pages/Projects'
import { addGroup, expand, renameGroup, setOrganize } from '@/store/layout'

export type FrameDialog =
  | { kind: 'rename-agent'; id: string; name: string }
  | { kind: 'rename-workspace'; id: string; name: string }
  | { kind: 'rename-project'; id: string; name: string }
  | { kind: 'rename-host'; id: string; name: string }
  /** A group of the user's (a customer, a matter). */
  | { kind: 'rename-group'; id: string; name: string }
  /** A new group; with `agentId`, that conversation put in it. */
  | { kind: 'new-group'; agentId?: string }
  /** A space on this Mac; `id` null: the first one, this Mac's own service. */
  | { kind: 'rename-space'; id: string | null; name: string }
  | { kind: 'archive-workspace'; id: string; name: string }
  | { kind: 'labels'; workspaceId: string }
  | { kind: 'new-space' }
  | { kind: 'add-host' }

const useDialog = create<{ dialog: FrameDialog | null }>(() => ({ dialog: null }))

export const openFrameDialog = (dialog: FrameDialog): void => useDialog.setState({ dialog })
const close = () => useDialog.setState({ dialog: null })

/** A label's colour. */
export function labelTone(name: string): string {
  switch (name) {
    case 'sky':
      return '#0ea5e9'
    case 'emerald':
      return '#10b981'
    case 'orange':
      return '#f97316'
    case 'pink':
      return '#ec4899'
    case 'indigo':
      return '#6366f1'
    case 'teal':
      return '#14b8a6'
    case 'red':
      return '#ef4444'
    case 'amber':
      return '#f59e0b'
    case 'blue':
      return '#3b82f6'
    default:
      return '#8b5cf6'
  }
}

export function FrameDialogs() {
  const dialog = useDialog((s) => s.dialog)
  const onOpenChange = (open: boolean) => !open && close()
  if (!dialog) return null
  switch (dialog.kind) {
    case 'rename-agent':
    case 'rename-workspace':
    case 'rename-project':
    case 'rename-host':
    case 'rename-group':
    case 'rename-space': {
      const title = {
        'rename-agent': 'Rename agent',
        'rename-workspace': 'Rename workspace',
        'rename-project': 'Rename project',
        'rename-host': 'Rename host',
        'rename-group': 'Rename group',
        'rename-space': 'Rename space',
      }[dialog.kind]
      const apply = (value: string) => {
        if (dialog.kind === 'rename-agent') renameAgent(dialog.id, value)
        else if (dialog.kind === 'rename-workspace') renameWorkspace(dialog.id, value)
        else if (dialog.kind === 'rename-project') renameProject(dialog.id, value)
        else if (dialog.kind === 'rename-group') renameGroup(dialog.id, value)
        else if (dialog.kind === 'rename-space' && dialog.id === null) void window.aries.hosts.renameMySpace(value)
        else void window.aries.hosts.rename(dialog.id!, value)
      }
      return (
        <PromptDialog
          open
          title={t(title)}
          initial={dialog.name}
          confirm={t('Save')}
          onSubmit={apply}
          onOpenChange={onOpenChange}
        />
      )
    }
    case 'new-group':
      return (
        <PromptDialog
          open
          title={t('New group')}
          initial=""
          confirm={t('Create')}
          onSubmit={(name) => {
            const id = addGroup(name, dialog.agentId)
            expand(`group:${id}`)
            setOrganize({ mode: 'group' })
          }}
          onOpenChange={onOpenChange}
        />
      )
    case 'archive-workspace':
      return (
        <Modal
          open
          onOpenChange={onOpenChange}
          title={t('Archive workspace')}
          about={tf(
            "“{}” and its agents move to the archive. A worktree's files are removed from disk; commit or push anything you want to keep",
            dialog.name,
          )}
          footer={
            <>
              <Button variant="secondary" onClick={close}>
                {t('Cancel')}
              </Button>
              <Button
                variant="destructive"
                autoFocus
                onClick={() => {
                  archiveWorkspace(dialog.id)
                  close()
                }}
              >
                {t('Archive')}
              </Button>
            </>
          }
        />
      )
    case 'labels':
      return <LabelsDialog workspaceId={dialog.workspaceId} />
    case 'new-space':
      return <NewSpaceDialog />
    case 'add-host':
      return <AddHostDialog open onOpenChange={onOpenChange} />
  }
}

/** A workspace's labels: the ones made so far, each pressed on or off, and a new one with its colour. */
function LabelsDialog({ workspaceId }: { workspaceId: string }) {
  const assigned = useApp((s) => s.workspaces[workspaceId]?.labels) ?? []
  const catalog = useApp((s) => s.labelColors)
  const [name, setName] = useState('')
  const [color, setColor] = useState<string>('violet')
  const names = Object.keys(catalog).sort()
  const add = () => {
    if (!name.trim()) return
    setLabel(workspaceId, name.trim(), color, true)
    setName('')
  }
  return (
    <Modal
      open
      onOpenChange={(open) => !open && close()}
      title={t('Labels')}
      width={420}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            {t('Cancel')}
          </Button>
          <Button disabled={!name.trim()} onClick={add}>
            <Plus />
            {t('Add label')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {names.length === 0 ? (
          <p className="text-[12px] text-muted-foreground">{t('No labels yet; create one below')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {names.map((n) => {
              const on = assigned.includes(n)
              return (
                <button
                  key={n}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setLabel(workspaceId, n, catalog[n], !on)}
                  className={cn(
                    'flex h-7 items-center gap-1.5 rounded-full border px-3 text-[12px]',
                    on ? 'border-primary/40 bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-accent',
                  )}
                >
                  {n}
                  <span className="size-2 rounded-full" style={{ background: labelTone(catalog[n]) }} />
                </button>
              )
            })}
          </div>
        )}
        <div className="text-[12px] font-medium text-muted-foreground">{t('New label')}</div>
        <Input
          value={name}
          placeholder={t('Label name')}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <div className="flex gap-1.5">
          {LABEL_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={c}
              onClick={() => setColor(c)}
              className="size-5 rounded-full border-2"
              style={{ background: labelTone(c), borderColor: color === c ? 'var(--foreground)' : labelTone(c) }}
            />
          ))}
        </div>
      </div>
    </Modal>
  )
}

/** Names a new space: its own projects and conversations on this Mac. */
function NewSpaceDialog() {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const create = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    const result = await window.aries.hosts.createSpace(name.trim())
    setBusy(false)
    if (result.ok) close()
    else notify(result.error, 'error')
  }
  return (
    <Modal
      open
      onOpenChange={(open) => !open && close()}
      title={t('New space')}
      about={t(
        'A space has its own projects, conversations and schedules on this Mac, for another person or another kind of work. Its agents can still open any folder here',
      )}
      width={420}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            {t('Cancel')}
          </Button>
          <Button disabled={!name.trim() || busy} onClick={() => void create()}>
            {t('Create')}
          </Button>
        </>
      }
    >
      <Input
        autoFocus
        value={name}
        placeholder={t('Name, e.g. Lin')}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && void create()}
      />
    </Modal>
  )
}
