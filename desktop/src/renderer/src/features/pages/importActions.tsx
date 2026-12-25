import { Download } from 'lucide-react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { agentOf } from '@aries/core/model'
import { t, tf } from '@/i18n'
import { client, failed, notify, openAgent, upsertAgent, useApp } from '@/store/app'
import { importChoice } from '../agent/pickers'
import { openImportProjects } from './dialogStore'
import type { RecentSession } from './records'

interface ImportState {
  busy: Set<string>
  done: Set<string>
  progress?: { done: number; total: number }
}

export const useImporting = create<ImportState>(() => ({ busy: new Set(), done: new Set() }))

async function importOne(s: RecentSession): Promise<string | null> {
  useImporting.setState((st) => ({ busy: new Set(st.busy).add(s.handle) }))
  try {
    const choice = importChoice(useApp.getState().providers.find((p) => p.id === s.provider))
    const payload = await client.request(
      'import_agent_request',
      {
        providerId: s.provider,
        providerHandleId: s.handle,
        cwd: s.cwd,
        ...(s.title ? { title: s.title } : {}),
        ...(choice.model ? { modelId: choice.model } : {}),
        ...(choice.thinkingId ? { thinkingOptionId: choice.thinkingId } : {}),
        ...(choice.modeId ? { modeId: choice.modeId } : {}),
      },
      120_000,
    )
    const agent = agentOf(payload.agent)
    if (agent) upsertAgent(agent)
    useImporting.setState((st) => ({ done: new Set(st.done).add(s.handle) }))
    return agent?.id ?? null
  } finally {
    useImporting.setState((st) => {
      const busy = new Set(st.busy)
      busy.delete(s.handle)
      return { busy }
    })
  }
}

export async function importSession(s: RecentSession): Promise<void> {
  try {
    const id = await importOne(s)
    if (id) openAgent(id)
  } catch (error) {
    failed(t('Could not import the session'))(error)
  }
}

export async function importSessions(sessions: RecentSession[]): Promise<void> {
  if (!sessions.length || useImporting.getState().progress) return
  let failures = 0
  notify(tf('Importing {} sessions…', sessions.length))
  useImporting.setState({ progress: { done: 0, total: sessions.length } })
  for (const [i, s] of sessions.entries()) {
    try {
      await importOne(s)
    } catch {
      failures += 1
    }
    useImporting.setState({ progress: { done: i + 1, total: sessions.length } })
  }
  useImporting.setState({ progress: undefined })
  const imported = sessions.length - failures
  notify(
    failures
      ? tf('Imported {} sessions; {} could not be imported', imported, failures)
      : tf('Imported {} sessions', imported),
    failures ? 'error' : 'info',
  )
}

export function ImportLink() {
  return (
    <Button variant="ghost" size="sm" onClick={openImportProjects}>
      <Download />
      {t('Import projects')}
    </Button>
  )
}
