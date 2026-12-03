// The phone's Live Activity (iOS 17.2+): the tokens a computer starts and
// updates it with, as Apple gives them, and ending it. Nothing on Android
// nor on an older iPhone.

import { type EventSubscription, requireOptionalNativeModule } from 'expo-modules-core'

export interface Showing {
  id: string
  /** The computer's id at the push gateway. */
  host: string
  /** Hex; empty: it ended. */
  token: string
}

/** An approval answered on the Live Activity (Allow, Deny). */
export interface LiveAnswer {
  id: string
  /** The computer's id at the push gateway. */
  host: string
  agent: string
  permission: string
  allow: boolean
  /** When (Unix seconds). */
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

/** A Live Activity's token, or its end (`token` empty). */
export function onActivity(listener: (a: Showing) => void): () => void {
  const sub = native?.addListener('onActivity', listener)
  return () => sub?.remove()
}

/** The approvals answered on the Live Activity and not yet sent. */
export const liveAnswers = (): LiveAnswer[] => native?.answers() ?? []
export const answeredLive = (id: string): void => native?.answered(id)

/** An approval was answered on the Live Activity: read them with `liveAnswers`. */
export function onLiveAnswer(listener: () => void): () => void {
  const sub = native?.addListener('onAnswer', listener)
  return () => sub?.remove()
}
