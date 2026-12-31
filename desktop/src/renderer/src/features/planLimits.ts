import { create } from 'zustand'
import { isMainWindow } from '@/lib/window'
import { client, onConnected, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { share } from '@/store/share'
import type { HostsState } from '../../../shared/hosts'
import { useHosts } from './hosts/store'
import { type ProviderUsage, usageOf } from './pages/records'
import { automaticReadDue, resetPassedBetween } from './planLimitsSchedule'

export interface PlanReading {
  list: ProviderUsage[]
  at: number
}

interface PlanLimits {
  readings: Record<string, PlanReading>
  loading: boolean
  error?: string
  renewedAt: number
}

const KEPT = 'aries.planLimits'
const CHECK_MS = 30_000
const NOTHING_READ: ProviderUsage[] = []

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function keptReadings(): Record<string, PlanReading> {
  try {
    const kept = JSON.parse(localStorage.getItem(KEPT) ?? '{}') as unknown
    if (!isRecord(kept)) return {}
    return Object.fromEntries(
      Object.entries(kept).filter(
        (entry): entry is [string, PlanReading] =>
          isRecord(entry[1]) &&
          typeof entry[1].at === 'number' &&
          Array.isArray(entry[1].list) &&
          entry[1].list.every((p) => isRecord(p) && typeof p.id === 'string' && Array.isArray(p.windows)),
      ),
    )
  } catch {
    return {}
  }
}

export const usePlanLimits = create<PlanLimits>(() => ({
  readings: keptReadings(),
  loading: false,
  renewedAt: 0,
}))

share('planLimits', usePlanLimits, { keys: ['readings'] })

usePlanLimits.subscribe((s, before) => {
  if (s.readings === before.readings) return
  try {
    localStorage.setItem(KEPT, JSON.stringify(s.readings))
  } catch {}
})

const keyOf = (state: HostsState | null): string => state?.current ?? ''

export const connectedComputer = (): string => keyOf(useHosts.getState().state)

export const planReading = (): PlanReading | undefined => usePlanLimits.getState().readings[connectedComputer()]

export const planLimitsRead = (): ProviderUsage[] => planReading()?.list ?? NOTHING_READ

export function usePlanReading(): PlanReading | undefined {
  usePlanLimits((s) => s.renewedAt)
  const computer = useHosts((s) => keyOf(s.state))
  return usePlanLimits((s) => s.readings[computer])
}

const triedAt = new Map<string, number>()
let latest = 0

export async function readPlanLimits(): Promise<ProviderUsage[] | null> {
  const computer = connectedComputer()
  const turn = ++latest
  triedAt.set(computer, Date.now())
  usePlanLimits.setState({ loading: true })
  try {
    const list = usageOf(await client.request('provider.usage.list.request', {}, 90_000))
    if (connectedComputer() !== computer) return null
    usePlanLimits.setState((s) => ({
      readings: { ...s.readings, [computer]: { list, at: Date.now() } },
      error: undefined,
    }))
    return list
  } catch (error) {
    if (turn === latest) usePlanLimits.setState({ error: (error as Error).message })
    return null
  } finally {
    if (turn === latest) usePlanLimits.setState({ loading: false })
  }
}

function readIfDue(): void {
  if (useApp.getState().conn.status !== 'open') return
  const due = automaticReadDue({
    every: useSettings.getState().usageRefreshEvery,
    reading: planReading(),
    triedAt: triedAt.get(connectedComputer()) ?? 0,
    now: Date.now(),
  })
  if (due) void readPlanLimits()
}

let checkedAt = Date.now()

function showPassedResets(): void {
  const now = Date.now()
  if (resetPassedBetween(planLimitsRead(), checkedAt, now)) usePlanLimits.setState({ renewedAt: now })
  checkedAt = now
}

export function followPlanLimits(): void {
  setInterval(showPassedResets, CHECK_MS)
  if (!isMainWindow) return
  setInterval(readIfDue, CHECK_MS)
  onConnected(readIfDue)
  useSettings.subscribe((s, before) => {
    if (s.usageRefreshEvery !== before.usageRefreshEvery) readIfDue()
  })
}
