// Filing a report through Aries's relay, as the Mac app does
// (`desktop/src/main/frame.ts`): no GitHub account, no computer needed.

import * as Application from 'expo-application'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import { Platform } from 'react-native'
import { useActive } from '@/lib/app'
import { isZh } from '@/lib/i18n'

/** The relay's report filer (`relay/src/feedback.rs`). */
const FILER = 'ws://47.119.154.134:8443/feedback'

export type Filed = { ok: true; url: string } | { ok: false; reason: string }

/** Files the issue: its page on GitHub, or why not (`NotConfigured`, `BadRequest`, `RateLimited`, `Unreachable`). */
export function fileIssue(report: { title: string; body: string; label: string }): Promise<Filed> {
  return new Promise((resolve) => {
    let done = false
    let ws: WebSocket | null = null
    const finish = (result: Filed) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Unreachable' }), 25_000)
    try {
      ws = new WebSocket(FILER)
    } catch {
      finish({ ok: false, reason: 'Unreachable' })
      return
    }
    ws.onopen = () => ws?.send(JSON.stringify({ type: 'report', ...report }))
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      try {
        const v = JSON.parse(event.data) as { type?: string; ok?: boolean; url?: string; reason?: string }
        if (v.type !== 'filed') return
        if (v.ok && v.url) finish({ ok: true, url: v.url })
        else finish({ ok: false, reason: v.reason || 'Unreachable' })
      } catch {}
    }
    ws.onerror = () => finish({ ok: false, reason: 'Unreachable' })
    ws.onclose = () => finish({ ok: false, reason: 'Unreachable' })
  })
}

/** The versions it ran on: the app, the phone, the computer's service. Nothing of the person's. */
export function environment(): [string, string][] {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? 'unknown'
  const build = Application.nativeBuildVersion
  const env: [string, string][] = [
    ['Aries (phone)', build && build !== version ? `${version} (${build})` : version],
    ['System', `${Platform.OS} ${Device.osVersion ?? String(Platform.Version)}`],
  ]
  if (Device.modelName) env.push(['Device', Device.modelName])
  const conn = useActive.getState().session?.store.getState().conn
  if (conn?.status === 'open') env.push(['Service', conn.version])
  env.push(['Language', isZh() ? 'zh' : 'en'])
  return env
}
