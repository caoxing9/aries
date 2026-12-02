// Reporting an issue to Aries's repository on GitHub: what kind, a title, what
// happened (and for a bug how, and what was expected), the versions it ran
// on. Submit files it through Aries's relay, no GitHub account needed;
// "Open in GitHub" opens GitHub's new-issue page filled with it.

import { ExternalLink } from 'lucide-react'
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Modal, Segmented } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { isZh, t } from '@/i18n'
import { useApp } from '@/store/app'

/** Where issues go: the repository releases come from. */
export const REPO = 'caoxing9/aries'

export type Kind = 'bug' | 'feature' | 'question'

export interface Report {
  title: string
  what: string
  /** Bugs: how to make it happen again; features: why. */
  steps: string
  expected: string
  /** The versions and the system, when the user leaves them in. */
  environment?: [string, string][]
}

const TAG: Record<Kind, [string, string]> = {
  bug: ['bug', 'bug'],
  feature: ['feat', 'enhancement'],
  question: ['question', 'question'],
}

/** The issue's title: `<kind>: <title>`, as the repository's commits read. */
export function issueTitle(kind: Kind, r: Report): string {
  const own = r.title.trim()
  const title = own || (r.what.split('\n')[0] ?? '').trim()
  return `${TAG[kind][0]}: ${[...title].slice(0, 100).join('')}`
}

/** The issue's body, in Markdown: the same sections every time. */
export function issueBody(kind: Kind, r: Report): string {
  const orNone = (s: string) => (s.trim() ? s.trim() : '_None given_')
  let out = ''
  if (kind === 'bug') {
    out += `## What happened\n\n${orNone(r.what)}\n\n`
    out += `## Steps to reproduce\n\n${orNone(r.steps)}\n\n`
    out += `## Expected\n\n${orNone(r.expected)}\n\n`
  } else if (kind === 'feature') {
    out += `## What it would do\n\n${orNone(r.what)}\n\n`
    out += `## Why\n\n${orNone(r.steps)}\n\n`
  } else {
    out += `## Question\n\n${orNone(r.what)}\n\n`
  }
  if (r.environment) {
    out += '## Environment\n\n'
    for (const [k, v] of r.environment) out += `- ${k}: ${v}\n`
    out += '\n'
  }
  return `${out}_Reported from Aries_\n`
}

/** GitHub's new-issue page filled with the issue. */
export function issueUrl(kind: Kind, r: Report): string {
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `https://github.com/${REPO}/issues/new?title=${enc(issueTitle(kind, r))}&body=${enc(issueBody(kind, r))}&labels=${enc(TAG[kind][1])}`
}

export const issueLabel = (kind: Kind): string => TAG[kind][1]

const useReport = create<{ open: boolean }>(() => ({ open: false }))

export const openReportIssue = (): void => useReport.setState({ open: true })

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
  const [filed, setFiled] = useState<{ ok: true; url: string } | { ok: false; reason: string } | null>(null)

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
  }, [open])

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
    const r = await report()
    const result = await window.aries.fileIssue({
      title: issueTitle(kind, r),
      body: issueBody(kind, r),
      label: issueLabel(kind),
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
      <div className="flex flex-col gap-3" data-testid="report-issue">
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
        <label className="flex items-center gap-3">
          <Switch checked={withEnv} onCheckedChange={setWithEnv} />
          <span className="flex-1 text-[12px] text-muted-foreground">
            {t("Include Aries's and the service's versions and the system (nothing of yours)")}
          </span>
        </label>
        {filed?.ok ? (
          <p className="text-[12px] text-success">{t('Submitted. Thank you! It is a public issue on GitHub now')}</p>
        ) : (
          <>
            {why && <p className="text-[12px] text-destructive">{why}</p>}
            <p className="text-[12px] text-muted-foreground/70">
              {t("Submitted as a public GitHub issue for Aries's developers: no account needed")}
            </p>
          </>
        )}
      </div>
    </Modal>
  )
}
