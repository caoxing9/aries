import { type EventSubscription, requireOptionalNativeModule } from 'expo-modules-core'

export interface Showing {
  id: string
  host: string
  token: string
}

export interface LiveAnswer {
  id: string
  host: string
  agent: string
  permission: string
  allow: boolean
  at: number
}

interface Native {
  supported(): boolean
  startToken(): string
  activities(): Showing[]
  end(host: string | null): Promise<void>
  answers(): LiveAnswer[]
  answered(id: string): void
  addListener(event: 'onStartToken', listener: (e: { token: string }) => void): EventSubscription
  addListener(event: 'onActivity', listener: (e: Showing) => void): EventSubscription
  addListener(event: 'onAnswer', listener: () => void): EventSubscription
}

const native = requireOptionalNativeModule<Native>('AriesLiveActivity')

export const liveActivitySupported = (): boolean => native?.supported() ?? false
export const startToken = (): string => native?.startToken() ?? ''
export const showing = (): Showing[] => native?.activities() ?? []
export const endActivities = (host: string | null = null): Promise<void> => native?.end(host) ?? Promise.resolve()

export function onStartToken(listener: (token: string) => void): () => void {
  const sub = native?.addListener('onStartToken', (e) => listener(e.token))
  return () => sub?.remove()
}

export function onActivity(listener: (a: Showing) => void): () => void {
  const sub = native?.addListener('onActivity', listener)
  return () => sub?.remove()
}

export const liveAnswers = (): LiveAnswer[] => native?.answers() ?? []
export const answeredLive = (id: string): void => native?.answered(id)

export function onLiveAnswer(listener: () => void): () => void {
  const sub = native?.addListener('onAnswer', listener)
  return () => sub?.remove()
}
