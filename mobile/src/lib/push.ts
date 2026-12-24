// Push notifications (docs/push.md): Apple's token goes to the computer in
// use (`aries_push_register`), which says where its gateway is
// (`aries_push_info`). An approval is answered from the notification and
// any of them replied to, or its conversation muted; with the app connected to that computer the
// answer goes straight to it, else sealed to its bridge key through the
// gateway. A press opens the conversation; the one on screen is not shown
// a banner about itself. A computer forgotten here is told so (`forget`),
// again at each launch until it hears it.
//
// The Live Activity (iOS 17.2+, `modules/aries-live-activity`): the token
// that starts one goes with the registration, so the computer can start it
// when its agents begin; the one it started is told back as its token comes
// (over the session, or sealed through the gateway when the app was woken
// in the background for it), so the computer can update and end it.

import * as Application from 'expo-application'
import * as Notifications from 'expo-notifications'
import { router } from 'expo-router'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import { b64, unb64, utf8 } from '@aries/bridge/bytes'
import { parsePairingLink } from '@aries/bridge/links'
import { seal } from '@aries/bridge/seal'
import { isSupervisedWorker } from '@aries/core/model'
import { uuid } from '@aries/core/session'
import { session, useActive } from './app'
import { useAppIcon } from './appIcon'
import { type Host, useHosts } from './hosts'
import { isZh, t } from './i18n'
import { movedEarlier } from './earlier'
import {
  answeredLive,
  endActivities,
  liveActivitySupported,
  liveAnswers,
  onActivity,
  onLiveAnswer,
  onStartToken,
  type Showing,
  showing,
  startToken,
} from '../../modules/aries-live-activity'

type Json = Record<string, unknown>

/** What the person chose in Settings › Notifications. */
export interface PushPrefs {
  on: boolean
  hide: boolean
  live: boolean
  events: { finished: boolean; permission: boolean; attention: boolean; usage: boolean; workers: boolean }
}

let prefs: () => PushPrefs = () => ({
  on: true,
  hide: false,
  live: true,
  events: { finished: true, permission: true, attention: true, usage: true, workers: false },
})
/** Where the preferences come from (the settings store); registration is sent again when they change. */
export function setPushPrefs(get: () => PushPrefs): void {
  prefs = get
}

/** Each paired computer's gateway, as its `aries_push_info` said: by host id. */
interface Gateway {
  gateway: string
  tls: boolean
  id: string
}

const GATEWAYS = 'aries.pushGateways'
const DEVICE = 'aries.pushDevice'
const FORGOTTEN = 'aries.pushForgotten'

let gateways: Record<string, Gateway> = {}
let device = ''
/** Computers forgotten here that have not heard it yet: their gateway, bridge key and pairing token. */
let forgotten: { gateway: Gateway; key: string; token: string; device: string }[] = []

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    await movedEarlier()
    const s = await SecureStore.getItemAsync(key)
    return s ? (JSON.parse(s) as T) : fallback
  } catch {
    return fallback
  }
}
const writeJson = (key: string, value: unknown) => SecureStore.setItemAsync(key, JSON.stringify(value)).catch(() => {})

/** The categories a notification's actions come from (the service names them). */
async function categories(): Promise<void> {
  await Notifications.setNotificationCategoryAsync('PERMISSION', [
    {
      identifier: 'allow',
      buttonTitle: t('Allow'),
      options: { isAuthenticationRequired: true, opensAppToForeground: false },
    },
    { identifier: 'deny', buttonTitle: t('Deny'), options: { isDestructive: true, opensAppToForeground: false } },
  ])
  const reply = {
    identifier: 'reply',
    buttonTitle: t('Reply'),
    textInput: { submitButtonTitle: t('Send'), placeholder: t('Message') },
    options: { opensAppToForeground: false },
  }
  const mute = {
    identifier: 'mute',
    buttonTitle: t('Mute this conversation'),
    options: { opensAppToForeground: false },
  }
  await Notifications.setNotificationCategoryAsync('FINISHED', [reply, mute])
  await Notifications.setNotificationCategoryAsync('ATTENTION', [reply, mute])
  await Notifications.setNotificationCategoryAsync('USAGE', [])
}

/** The `aries` fields a notification carries: the computer's id at the gateway, the agent, the permission. */
function fieldsOf(request: Notifications.NotificationRequest): { host?: string; agent?: string; permission?: string } {
  const trigger = request.trigger as { payload?: Json } | null
  const raw = (trigger?.payload?.aries ?? (request.content.data as Json | undefined)?.aries ?? request.content.data) as
    | Json
    | undefined
  const s = (k: string) => (typeof raw?.[k] === 'string' ? (raw[k] as string) : undefined)
  return { host: s('host'), agent: s('agent'), permission: s('permission') }
}

const hostOfGateway = (id: string | undefined): Host | undefined => {
  if (!id) return undefined
  const hostId = Object.entries(gateways).find(([, g]) => g.id === id)?.[0]
  return useHosts.getState().hosts.find((h) => h.id === hostId)
}

/** The computer a Live Activity is of (its id at the gateway), read from the Keychain on a cold start by its link. */
export async function hostForGateway(id: string): Promise<Host | undefined> {
  if (!Object.keys(gateways).length) gateways = await readJson(GATEWAYS, {})
  return hostOfGateway(id)
}

/** Sends a sealed action to computer `g` through its gateway; whether it said ok. */
function act(g: Gateway, key: Uint8Array, action: Json): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${g.tls ? 'wss' : 'ws'}://${g.gateway}/push?to=${encodeURIComponent(g.id)}`)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), 15_000)
    ws.onmessage = (e) => {
      let frame: Json
      try {
        frame = JSON.parse(String(e.data)) as Json
      } catch {
        return
      }
      if (frame.type === 'hello')
        ws.send(JSON.stringify({ type: 'act', ref: 1, sealed: seal(key, utf8(JSON.stringify(action))) }))
      else if (frame.type === 'acted') done(frame.ok === true)
    }
    ws.onerror = () => done(false)
  })
}

/** The bridge key and pairing token a host's link holds, for sealing an action to it. */
function credentialsOf(host: Host): { key: Uint8Array; token: string } | null {
  const lan = parsePairingLink(host.url)?.lan
  return lan ? { key: lan.key, token: lan.token } : null
}

/** An action from a notification: through the session when the app is connected to that computer, else the gateway. */
async function answer(
  host: Host,
  fields: { agent?: string; permission?: string },
  kind: 'allow' | 'deny' | 'reply' | 'mute',
  text?: string,
): Promise<void> {
  const s = session()
  const live = s && useHosts.getState().current === host.id && s.store.getState().conn.status === 'open'
  if (live && fields.agent) {
    if (kind === 'mute') s.muteAgent(fields.agent, true)
    else if (kind === 'reply' && text?.trim()) void s.sendMessage(fields.agent, text.trim())
    else if (fields.permission) s.answerPermission(fields.agent, fields.permission, kind === 'allow')
    return
  }
  const g = gateways[host.id]
  const cred = credentialsOf(host)
  if (!g?.gateway || !cred || !fields.agent) return
  const at = Math.floor(Date.now() / 1000)
  const action: Json =
    kind === 'reply'
      ? { token: cred.token, at, kind: 'reply', agent: fields.agent, text: text ?? '' }
      : kind === 'mute'
        ? { token: cred.token, at, kind: 'mute', agent: fields.agent }
        : {
            token: cred.token,
            at,
            kind: 'permission',
            agent: fields.agent,
            permission: fields.permission,
            allow: kind === 'allow',
          }
  await act(g, cred.key, action)
}

async function onResponse(response: Notifications.NotificationResponse): Promise<void> {
  const fields = fieldsOf(response.notification.request)
  const host = hostOfGateway(fields.host)
  const id = response.actionIdentifier
  if (id === 'allow' || id === 'deny' || id === 'reply' || id === 'mute') {
    if (host) await answer(host, fields, id, response.userText)
    return
  }
  // The notification pressed: its worker screen (when supervised) or conversation, on its computer.
  if (host && useHosts.getState().current !== host.id) useHosts.setState({ current: host.id })
  if (fields.agent) {
    const known = session()?.store.getState().agents[fields.agent]
    if (known && isSupervisedWorker(known) && known.parentId) {
      router.push({ pathname: '/worker', params: { parentId: known.parentId, workerId: known.id } })
    } else {
      router.push({ pathname: '/chat/[agentId]', params: { agentId: fields.agent } })
    }
  }
}

/** Last APNs device token observed on this phone, carried in background Live Activity reports. */
let lastApnsToken = ''

/** Tells the computer in use what this phone wants to hear (or that it wants nothing). */
export async function register(): Promise<void> {
  if (Platform.OS !== 'ios') return
  const s = session()
  const host = useHosts.getState().hosts.find((h) => h.id === useHosts.getState().current)
  if (!s || !host) return
  const p = prefs()
  let token = ''
  if (p.on) {
    const { status } = await Notifications.getPermissionsAsync()
    const granted =
      status === 'granted' ||
      (await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true, allowBadge: true } }))
        .status === 'granted'
    if (granted) token = (await Notifications.getDevicePushTokenAsync().catch(() => null))?.data ?? ''
  }
  if (token) lastApnsToken = token
  const env =
    (await Application.getIosPushNotificationServiceEnvironmentAsync().catch(() => null)) === 'development'
      ? 'development'
      : 'production'
  // The Live Activity: what starts one, and the one of this computer showing now.
  const live = token !== '' && p.live && liveActivitySupported()
  if (!p.live) void endActivities()
  const gatewayId = gateways[host.id]?.id
  const activity = live
    ? { start: startToken(), live: showing().find((a) => a.host === gatewayId)?.token ?? '' }
    : { start: '', live: '' }
  const reply = await s.client
    .ask(
      {
        type: 'aries_push_register',
        device,
        token,
        env,
        // The bundle id, the topic its pushes go to: the app moved from dev.sophon.app to dev.aries.app.
        app: Application.applicationId ?? '',
        lang: isZh() ? 'zh' : 'en',
        // The Home Screen icon: the Live Activity's mark is drawn in its colours.
        icon: useAppIcon.getState().id,
        hide: p.hide,
        events: p.events,
        activity,
      },
      'aries_push_info',
      () => true,
      15_000,
    )
    .catch(() => null)
  if (reply && typeof reply.id === 'string') {
    gateways = {
      ...gateways,
      [host.id]: { gateway: String(reply.gateway ?? ''), tls: reply.tls === true, id: reply.id },
    }
    void writeJson(GATEWAYS, gateways)
  }
}

/**
 * A Live Activity's token (or its end) for its computer: told by registering
 * again when the app is connected to it, else sealed through its gateway
 * (the app woken in the background by a start the computer pushed).
 */
async function tellActivity(a: Showing): Promise<void> {
  const host = hostOfGateway(a.host)
  if (!host) return
  const s = session()
  if (s && useHosts.getState().current === host.id && s.store.getState().conn.status === 'open') {
    await register()
    return
  }
  const g = gateways[host.id]
  const cred = credentialsOf(host)
  if (!g?.gateway || !cred) return
  const apns = lastApnsToken || ((await Notifications.getDevicePushTokenAsync().catch(() => null))?.data ?? '')
  if (apns) lastApnsToken = apns
  await act(g, cred.key, {
    token: cred.token,
    at: Math.floor(Date.now() / 1000),
    kind: 'activity',
    live: a.token,
    ...(apns ? { device: apns } : {}),
  })
}

/** Approvals answered on the Live Activity: each sent as a notification's Allow or Deny, then off the list; one older than ten minutes (the computer refuses it) dropped. */
let sendingLive = false
async function sendLiveAnswers(): Promise<void> {
  if (sendingLive) return
  sendingLive = true
  try {
    for (const a of liveAnswers()) {
      const host = hostOfGateway(a.host)
      if (host && Date.now() / 1000 - a.at < 600)
        await answer(host, { agent: a.agent, permission: a.permission }, a.allow ? 'allow' : 'deny')
      answeredLive(a.id)
    }
  } finally {
    sendingLive = false
  }
}

/** A computer forgotten here: it is told to stop pushing to this phone, now and at each launch until it hears. */
export function forgetPushes(host: Host): void {
  const g = gateways[host.id]
  const cred = credentialsOf(host)
  if (!g?.gateway || !cred) return
  forgotten = [...forgotten, { gateway: g, key: b64(cred.key), token: cred.token, device }]
  void writeJson(FORGOTTEN, forgotten)
  void retryForgotten()
}

async function retryForgotten(): Promise<void> {
  const left: typeof forgotten = []
  for (const f of forgotten) {
    const ok = await act(f.gateway, unb64(f.key), {
      token: f.token,
      at: Math.floor(Date.now() / 1000),
      kind: 'forget',
      device: f.device,
    })
    if (!ok) left.push(f)
  }
  forgotten = left
  void writeJson(FORGOTTEN, forgotten)
}

/** Sets push up at launch: its categories, the press and action handling, the agent on screen kept quiet; and at each (re)connect, this phone's wish told to the computer. */
export async function startPush(): Promise<void> {
  if (Platform.OS !== 'ios') return
  let off: (() => void) | undefined
  const watch = () => {
    off?.()
    off = useActive.getState().session?.store.subscribe((state, before) => {
      if (state.conn.status === 'open' && before.conn.status !== 'open') void register()
    })
    // Another computer in use, connected to already (its conversations were listed beside this one's).
    if (session()?.store.getState().conn.status === 'open') void register()
  }
  watch()
  useActive.subscribe((a, before) => {
    if (a.session !== before.session) watch()
  })
  // Another icon picked: the computer draws the Live Activity in its colours.
  useAppIcon.subscribe((s, before) => {
    if (s.id !== before.id) void register()
  })
  gateways = await readJson(GATEWAYS, {})
  forgotten = await readJson(FORGOTTEN, [])
  device = (await SecureStore.getItemAsync(DEVICE).catch(() => null)) ?? ''
  if (!device) {
    device = uuid().replaceAll('-', '')
    void SecureStore.setItemAsync(DEVICE, device)
  }
  Notifications.setNotificationHandler({
    handleNotification: async (n) => {
      const { agent } = fieldsOf(n.request)
      const quiet = !!agent && agent === useActive.getState().onScreen
      return { shouldShowBanner: !quiet, shouldShowList: true, shouldPlaySound: !quiet, shouldSetBadge: false }
    },
  })
  await categories()
  // The Live Activity's tokens, as Apple gives them.
  onStartToken(() => void register())
  onActivity((a) => void tellActivity(a))
  onLiveAnswer(() => void sendLiveAnswers())
  Notifications.addNotificationResponseReceivedListener((r) => void onResponse(r))
  const last = await Notifications.getLastNotificationResponseAsync()
  if (last) void onResponse(last)
  void retryForgotten()
  // Answered on the Live Activity before this started (the app woken for it).
  void sendLiveAnswers()
}
