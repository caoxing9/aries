// Reporting an issue to Aries's repository on GitHub: what kind, a title, what
// happened (and for a bug how, and what was expected), the versions it ran
// on, and files: screenshots, recordings, logs (picked, pasted or dropped).
// Submit files it through Aries's relay, no GitHub account needed, the files
// kept by the relay and linked; "Open in GitHub" opens GitHub's new-issue
// page filled with it, where files have to be dropped again.

import { ExternalLink, FileText, Film, Paperclip, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { Modal, Segmented } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { isZh, t, tf } from '@/i18n'
import {
  ATTACHMENT_MAX,
  ATTACHMENTS_MAX,
  ATTACHMENTS_TOTAL,
  attachmentKind,
  attachmentRefusal,
  issueBody,
  issueLabel,
  issueTitle,
  issueUrl,
  type Kind,
  type Report,
} from '@aries/core/feedback'
import { fileSize } from '@aries/core/text'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'

export { REPO, issueBody, issueLabel, issueTitle, issueUrl } from '@aries/core/feedback'
export type { Kind, Report } from '@aries/core/feedback'

const useReport = create<{ open: boolean }>(() => ({ open: false }))

export const openReportIssue = (): void => useReport.setState({ open: true })

/** A file attached to the report: its bytes, and a picture of it when it is an image. */
interface Attached {
  id: number
  name: string
  size: number
  kind: 'image' | 'video' | 'text'
  bytes: Uint8Array
  preview?: string
}

let lastId = 0

/** The file types the picker offers (the relay checks the bytes). */
const ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,video/mp4,video/quicktime,text/*,.log,.txt,.json,.md,.yaml,.yml,.toml'

async function environment(): Promise<[string, string][]> {
  const info = await window.aries?.appInfo?.().catch(() => null)
  const { conn, view, agents } = useApp.getState()
  const env: [string, string][] = [
    ['Aries', info?.version ?? 'unknown'],
    ['System', window.aries?.platform === 'darwin' ? 'macos' : (window.aries?.platform ?? navigator.platform)],
  ]
  if (conn.status === 'open') {
    env.push(['Service', conn.version])
  }
  const agent = view.kind === 'workspace' && view.agentId ? agents[view.agentId] : undefined
  if (agent) env.push(['Agent', `${agent.provider}${agent.model ? ` · ${agent.model}` : ''}`])
  env.push(['Language', isZh() ? 'zh' : 'en'])
  return env
}

export function ReportIssueDialog() {
  const open = useReport((s) => s.open)
  const [kind, setKind] = useState<Kind>('bug')
  const [title, setTitle] = useState('')
  const [what, setWhat] = useState('')
  const [steps, setSteps] = useState('')
  const [expected, setExpected] = useState('')
  const [withEnv, setWithEnv] = useState(true)
  const [sending, setSending] = useState(false)
  const [filed, setFiled] = useState<
    { ok: true; url: string; withoutAttachments?: boolean } | { ok: false; reason: string } | null
  >(null)
  const [files, setFiles] = useState<Attached[]>([])
  const [refused, setRefused] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  // The latest, for adding files read one after another.
  const kept = useRef<Attached[]>([])
  kept.current = files

  useEffect(() => {
    if (!open) return
    setKind('bug')
    setTitle('')
    setWhat('')
    setSteps('')
    setExpected('')
    setWithEnv(true)
    setSending(false)
    setFiled(null)
    setRefused(null)
    setDragging(false)
    setFiles((old) => {
      for (const f of old) if (f.preview) URL.revokeObjectURL(f.preview)
      return []
    })
  }, [open])

  const attach = async (list: FileList | File[]) => {
    let refusal: string | null = null
    for (const file of Array.from(list)) {
      const why = attachmentRefusal(kept.current, { name: file.name, type: file.type, size: file.size })
      const kind = attachmentKind(file.name, file.type)
      if (why || !kind) {
        refusal =
          why === 'size'
            ? tf('{} is larger than {}', file.name, fileSize(ATTACHMENT_MAX))
            : why === 'count'
              ? tf('At most {} files', ATTACHMENTS_MAX)
              : why === 'total'
                ? tf('At most {} of files together', fileSize(ATTACHMENTS_TOTAL))
                : tf('{} cannot be attached: only images, videos and text', file.name)
        continue
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const name = file.name || (kind === 'image' ? 'image.png' : 'file')
      const next: Attached = {
        id: ++lastId,
        name,
        size: bytes.byteLength,
        kind,
        bytes,
        preview: kind === 'image' ? URL.createObjectURL(file) : undefined,
      }
      kept.current = [...kept.current, next]
      setFiles(kept.current)
    }
    setRefused(refusal)
  }
  const detach = (id: number) => {
    const gone = files.find((f) => f.id === id)
    if (gone?.preview) URL.revokeObjectURL(gone.preview)
    setFiles(files.filter((f) => f.id !== id))
    setRefused(null)
  }

  const close = () => useReport.setState({ open: false })
  const empty = !title.trim() && !what.trim()
  const report = async (): Promise<Report> => ({
    title,
    what,
    steps,
    expected,
    environment: withEnv ? await environment() : undefined,
  })
  const submit = async () => {
    if (sending || empty) return
    setSending(true)
    setFiled(null)
    setRefused(null)
    const r = await report()
    const result = await window.aries.fileIssue({
      title: issueTitle(kind, r),
      body: issueBody(kind, r),
      label: issueLabel(kind),
      attachments: files.map((f) => ({ name: f.name, bytes: f.bytes })),
    })
    setSending(false)
    setFiled(result)
  }
  const onGitHub = async () => {
    void window.aries.openExternal(issueUrl(kind, await report()))
    close()
  }
  const why =
    filed && !filed.ok
      ? filed.reason === 'RateLimited'
        ? t('Too many reports from here just now: try again in a while, or open it in GitHub')
        : filed.reason === 'BadRequest'
          ? t('The report needs a title and what happened, and must not be too long')
          : filed.reason === 'NotConfigured'
            ? t('Submitting from Aries is not set up yet: open it in GitHub')
            : t('It could not be sent now: try again, or open it in GitHub')
      : null
  const area = (value: string, set: (v: string) => void, placeholder: string, height: number) => (
    <Textarea
      value={value}
      onChange={(e) => set(e.target.value)}
      placeholder={placeholder}
      style={{ height }}
      className="resize-none text-[13px]"
    />
  )

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && close()}
      title={t('Report an issue')}
      width={520}
      footer={
        filed?.ok ? (
          <>
            <Button variant="secondary" onClick={() => void window.aries.openExternal(filed.url)}>
              <ExternalLink />
              {t('View the issue')}
            </Button>
            <Button onClick={close}>{t('Done')}</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={close}>
              {t('Cancel')}
            </Button>
            <Button variant="secondary" disabled={empty} onClick={() => void onGitHub()}>
              <ExternalLink />
              {t('Open in GitHub')}
            </Button>
            <Button disabled={empty || sending} onClick={() => void submit()}>
              {t('Submit')}
            </Button>
          </>
        )
      }
    >
      <div
        className={cn('-m-1 flex flex-col gap-3 rounded-xl p-1', dragging && 'bg-primary/5 ring-2 ring-primary/40')}
        data-testid="report-issue"
        onPaste={(e) => {
          if (!e.clipboardData.files.length || filed?.ok) return
          e.preventDefault()
          void attach(e.clipboardData.files)
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files') || filed?.ok) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDragging(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={(e) => {
          setDragging(false)
          if (!e.dataTransfer.files.length || filed?.ok) return
          e.preventDefault()
          void attach(e.dataTransfer.files)
        }}
      >
        <Segmented<Kind>
          value={kind}
          onChange={setKind}
          options={[
            { id: 'bug', label: t('Bug') },
            { id: 'feature', label: t('Feature') },
            { id: 'question', label: t('Question') },
          ]}
          className="self-start"
        />
        <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('Title, in a line')} />
        {kind === 'bug' && (
          <>
            {area(what, setWhat, t('What happened'), 84)}
            {area(steps, setSteps, t('Steps to make it happen again'), 64)}
            {area(expected, setExpected, t('What you expected'), 48)}
          </>
        )}
        {kind === 'feature' && (
          <>
            {area(what, setWhat, t('What it would do'), 84)}
            {area(steps, setSteps, t('Why you want it'), 64)}
          </>
        )}
        {kind === 'question' && area(what, setWhat, t('Your question'), 120)}
        {files.length > 0 && (
          <div className="flex flex-wrap gap-2" data-testid="report-attachments">
            {files.map((f) => (
              <div
                key={f.id}
                title={`${f.name} · ${fileSize(f.size)}`}
                className="group relative flex h-14 items-center overflow-hidden rounded-lg border bg-muted/40"
              >
                {f.preview ? (
                  <img src={f.preview} alt={f.name} className="h-full w-20 object-cover" />
                ) : (
                  <div className="flex max-w-44 items-center gap-2 px-3">
                    {f.kind === 'video' ? (
                      <Film className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-[12px]">{f.name}</div>
                      <div className="text-[11px] text-muted-foreground">{fileSize(f.size)}</div>
                    </div>
                  </div>
                )}
                {!filed?.ok && (
                  <button
                    type="button"
                    aria-label={tf('Remove {}', f.name)}
                    onClick={() => detach(f.id)}
                    className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {!filed?.ok && (
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              disabled={files.length >= ATTACHMENTS_MAX}
              onClick={() => picker.current?.click()}
            >
              <Paperclip />
              {t('Attach screenshots or files')}
            </Button>
            <span className="text-[12px] text-muted-foreground/70">{t('or paste or drop them here')}</span>
            <input
              ref={picker}
              type="file"
              multiple
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) void attach(e.target.files)
                e.target.value = ''
              }}
            />
          </div>
        )}
        {refused && <p className="text-[12px] text-destructive">{refused}</p>}
        <label className="flex items-center gap-3">
          <Switch checked={withEnv} onCheckedChange={setWithEnv} />
          <span className="flex-1 text-[12px] text-muted-foreground">
            {t("Include Aries's and the service's versions and the system (nothing of yours)")}
          </span>
        </label>
        {filed?.ok ? (
          <>
            <p className="text-[12px] text-success">{t('Submitted. Thank you! It is a public issue on GitHub now')}</p>
            {filed.withoutAttachments && (
              <p className="text-[12px] text-muted-foreground">
                {t('The files did not go with it: add them on the issue’s page')}
              </p>
            )}
          </>
        ) : (
          <>
            {why && <p className="text-[12px] text-destructive">{why}</p>}
            {files.length > 0 && (
              <p className="text-[12px] text-muted-foreground/70">
                {t('Open in GitHub leaves the files behind: drop them on its page again')}
              </p>
            )}
            <p className="text-[12px] text-muted-foreground/70">
              {t("Submitted as a public GitHub issue for Aries's developers: no account needed")}
            </p>
          </>
        )}
      </div>
    </Modal>
  )
}
