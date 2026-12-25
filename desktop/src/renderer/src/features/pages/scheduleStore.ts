import { create } from 'zustand'
import { client, showPage } from '@/store/app'
import { type Schedule, scheduleOf } from './records'

type Json = Record<string, unknown>

export type PendingSchedulePane = { kind: 'gallery' } | { kind: 'edit'; id: string }

interface ScheduleListState {
  list: Schedule[] | null
  error?: string
  pendingPane: PendingSchedulePane | null
}

export const useScheduleListStore = create<ScheduleListState>(() => ({
  list: null,
  pendingPane: null,
}))

export async function loadSchedules(): Promise<void> {
  try {
    const payload = await client.request('schedule/list')
    const list = (Array.isArray(payload.schedules) ? payload.schedules : [])
      .map(scheduleOf)
      .filter((s): s is Schedule => !!s)
    useScheduleListStore.setState({ list, error: undefined })
  } catch (error) {
    useScheduleListStore.setState({ error: (error as Error).message })
  }
}

export const useScheduleList = (): Schedule[] | null => useScheduleListStore((s) => s.list)

export function openAutomation(id: string): void {
  useScheduleListStore.setState({ pendingPane: { kind: 'edit', id } })
  showPage('schedules')
}

export function openNewAutomation(): void {
  useScheduleListStore.setState({ pendingPane: { kind: 'gallery' } })
  showPage('schedules')
}

export function takePendingSchedulePane(): PendingSchedulePane | null {
  const pane = useScheduleListStore.getState().pendingPane
  if (pane) useScheduleListStore.setState({ pendingPane: null })
  return pane
}

export const useHandedAutomation = create<{ automation: Json | null }>(() => ({ automation: null }))

export const takeHandedAutomation = (): Json | null => {
  const a = useHandedAutomation.getState().automation
  useHandedAutomation.setState({ automation: null })
  return a
}
