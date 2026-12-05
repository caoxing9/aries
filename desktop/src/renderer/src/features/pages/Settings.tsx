// Settings (⌘,): its sections in a list down the left (T3 Code's), the
// one chosen beside it under its title and a line about it.
// General: sending, notifications, the keyboard, links, power, updates.
// Appearance: the theme and its colours, the text, the layout, the
// settings file. Agents & models: the coding agents, the model new
// conversations start on, text generation (`SettingsAgents.tsx`).
// Connections: this host, this Mac's service and spaces, the devices
// (`SettingsConnections.tsx`). Service: how the host's agents behave.
// Maintenance: storage, diagnostics, logs.

import {
  Bot,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Eye,
  FolderOpen,
  Minus,
  Plus,
  RotateCw,
  Server,
  Settings2,
  Undo2,
  Wrench,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { APP_ICONS, type AppIconId } from '@aries/core/appIcons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { playTune } from '@/lib/chiptune'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, notify, showPage } from '@/store/app'
import {
  type AlertSound,
  type NotifyWhen,
  type OrchestrationDisplay,
  type SendBehavior,
  type Settings,
  type UpdateEvery,
  chiptuneHeard,
  menuBarIconOn,
  notchIslandOn,
  updateSettings,
  useSettings,
} from '@/store/settings'
import type { UpdateState } from '../../../../shared/bridge'
import { Spinner, Switch, Textarea } from '@/components/blocks'
import { fontFamilies, fontSizeOf } from '../shell/frame'
import { Actions, Sheet } from './dialogs'
import { setSidebarWidth, SIDEBAR_MAX, SIDEBAR_MIN, useLayout } from '@/store/layout'
import {
  ACCENTS,
  appearanceFor,
  BACKGROUNDS,
  hexOf,
  parseHex,
  presetOf,
  resetLook,
  THEME_PRESETS,
  themeCss,
  widePercentOf,
} from './look'
import { Markdown } from '../timeline/Markdown'
import { MultiProviderReadyCard } from '../orchestration'
import { useHasNotch } from '../island'
import { AgentsSection, DefaultModelCard, TextGenerationCard } from './SettingsAgents'
import { ConnectionsSections } from './SettingsConnections'
import { DictationEngineCard } from './SettingsDictation'
import { SBlock, SCard, Select, SelectTrigger, SRow, SSection, SSectionAbout, Seg } from './settingsKit'
import { configAt, loadConfig, setConfig, usePages } from './store'
import { chordLabel } from './keys'
import { setRecordingKey } from './shortcuts'

type Tab = 'general' | 'appearance' | 'agents' | 'connections' | 'service' | 'maintenance'

const TABS: { id: Tab; label: string; about: string; icon: ReactNode }[] = [
  {
    id: 'general',
    label: 'General',
    about: 'Sending, notifications, keyboard, power and updates.',
    icon: <Settings2 />,
  },
  { id: 'appearance', label: 'Appearance', about: 'Theme, colors, text and layout.', icon: <Eye /> },
  {
    id: 'agents',
    label: 'Agents & models',
    about: 'Coding agents, the model new conversations start on, and text generation.',
    icon: <Bot />,
  },
  {
    id: 'connections',
    label: 'Connections',
    about: "This host, this Mac's service and spaces, and the devices paired with it.",
    icon: <Server />,
  },
  { id: 'service', label: 'Service', about: "How the host's agents behave.", icon: <Cpu /> },
  { id: 'maintenance', label: 'Maintenance', about: 'Storage, diagnostics and logs.', icon: <Wrench /> },
]

/** The section shown, kept while the app runs: settings open where they were left. */
let shown: Tab = 'general'

function SettingsPage({ params }: { params?: Record<string, string> }) {
  useZh()
  const [tab, setTabState] = useState<Tab>((params?.tab as Tab) || shown)
  const setTab = (next: Tab) => {
    shown = next
    setTabState(next)
  }
  useEffect(() => {
    if (params?.tab && TABS.some((x) => x.id === params.tab)) setTab(params.tab as Tab)
  }, [params?.tab])
  // The service's settings, read again each time the page opens.
  useEffect(() => {
    void loadConfig()
  }, [])
  const current = TABS.find((x) => x.id === tab) ?? TABS[0]
  return (
    <div className="flex h-full flex-col">
      {/* The page's name sits in the title bar row itself, beside the traffic
          lights' toggle when the sidebar is away, so no empty band tops it. */}
      <div className="drag flex h-10 shrink-0 items-center pl-[calc(var(--titlebar-inset,0px)+1rem)] text-[14px] font-semibold">
        {t('Settings')}
      </div>
      <div className="flex min-h-0 flex-1">
        <nav className="flex w-[220px] shrink-0 flex-col gap-0.5 px-2 pt-1" aria-label={t('Settings')}>
          {TABS.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => setTab(x.id)}
              aria-label={t(x.label)}
              aria-current={x.id === tab ? 'page' : undefined}
              className={cn(
                'flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-[12px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-[15px]',
                x.id === tab ? 'bg-accent text-foreground' : 'text-muted-foreground',
              )}
            >
              {x.icon}
              {t(x.label)}
            </button>
          ))}
        </nav>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto" key={tab}>
          <div className="mx-auto flex w-full max-w-[820px] flex-col gap-8 px-6 pt-1 pb-8">
            <header className="flex flex-col gap-1.5">
              <h1 className="text-[22px] leading-tight font-semibold">{t(current.label)}</h1>
              <p className="text-[12px] text-muted-foreground">{t(current.about)}</p>
            </header>
            <div className="flex flex-col gap-8">
              {tab === 'general' && <General />}
              {tab === 'appearance' && <Appearance />}
              {tab === 'agents' && (
                <>
                  <MultiProviderReadyCard />
                  <SSection title={t('Coding agents')}>
                    <AgentsSection />
                  </SSection>
                  <SSection title={t('New conversations')}>
                    <DefaultModelCard />
                  </SSection>
                  <SSection title={t('Agent orchestration')}>
                    <OrchestrationSettingsCard />
                  </SSection>
                  <SSection title={t('Text generation')}>
                    <TextGenerationCard />
                  </SSection>
                </>
              )}
              {tab === 'connections' && <ConnectionsSections pair={params?.pair} />}
              {tab === 'service' && (
                <SSection title={t('Host behavior')}>
                  <Behavior />
                </SSection>
              )}
              {tab === 'maintenance' && <Maintenance />}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// General

/**
 * Awake with the lid closed: off, only while plugged in, or always; and, once on, while agents run or the
 * whole time. Turned on, the system asks for the admin password once (what lets the app hold off lid
 * sleep); refused, it stays off.
 */
function LidRow() {
  const mode = useSettings((s) => s.lidAwake ?? 'off')
  const when = useSettings((s) => s.lidWhen ?? 'always')
  const [asking, setAsking] = useState(false)
  const choose = async (lidAwake: Settings['lidAwake']) => {
    if (lidAwake === 'off' || !window.aries?.lidSetup) return updateSettings({ lidAwake })
    setAsking(true)
    const ok = await window.aries.lidSetup().catch(() => false)
    setAsking(false)
    if (ok) updateSettings({ lidAwake })
    else notify(t('Not turned on: the Mac did not allow it'), 'error')
  }
  return (
    <>
      <SRow
        title={t('Lid closed')}
        hint={t(
          'The Mac does not sleep with its lid closed. The first time, macOS asks for your password; on battery a closed Mac can get hot in a bag',
        )}
      >
        <div className="flex items-center gap-2">
          {asking && <Spinner />}
          <Seg<Settings['lidAwake']>
            label={t('Lid closed')}
            value={mode}
            onChange={(v) => void choose(v)}
            options={[
              { id: 'off', label: t('Off') },
              { id: 'power', label: t('Plugged in') },
              { id: 'always', label: t('Always') },
            ]}
          />
        </div>
      </SRow>
      {mode !== 'off' && (
        <SRow
          title={t('Awake with the lid closed')}
          hint={t('Only while agents run, or the whole time so the phone can reach this Mac')}
        >
          <Seg<Settings['lidWhen']>
            label={t('Awake with the lid closed')}
            value={when}
            onChange={(lidWhen) => updateSettings({ lidWhen })}
            options={[
              { id: 'running', label: t('While agents run') },
              { id: 'always', label: t('The whole time') },
            ]}
          />
        </SRow>
      )}
    </>
  )
}

function OrchestrationSettingsCard() {
  const display = useSettings((s) => s.orchestrationDisplay)
  const config = usePages((s) => s.config)
  const rawTimeout = config ? configAt(config, '/orchestration/workerTimeoutSecs') : undefined
  const timeoutSecs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) ? rawTimeout : 1800
  const timeoutChoice = timeoutSecs === 0 ? '0' : timeoutSecs <= 900 ? '900' : timeoutSecs <= 1800 ? '1800' : '3600'
  return (
    <SCard>
      <SRow title={t('Subtasks display')} hint={t('Where delegated workers, reviews, and side chats appear')}>
        <Seg<OrchestrationDisplay>
          label={t('Subtasks display')}
          value={display}
          onChange={(orchestrationDisplay) => updateSettings({ orchestrationDisplay })}
          options={[
            { id: 'inline', label: t('In conversation') },
            { id: 'sidebar-tree', label: t('Sidebar tree') },
          ]}
        />
      </SRow>
      <SRow
        title={t('Worker timeout')}
        hint={t('Stop stalled delegated workers after this long so the main thread never hangs')}
      >
        <Seg<'900' | '1800' | '3600' | '0'>
          label={t('Worker timeout')}
          value={timeoutChoice}
          onChange={(v) => void setConfig('/orchestration/workerTimeoutSecs', Number(v))}
          options={[
            { id: '900', label: t('15 min') },
            { id: '1800', label: t('30 min') },
            { id: '3600', label: t('60 min') },
            { id: '0', label: t('Off') },
          ]}
        />
      </SRow>
    </SCard>
  )
}

function General() {
  const s = useSettings()
  const hasNotch = useHasNotch((n) => n.notch)
  const notchOn = notchIslandOn(s.notchIsland, hasNotch)
  const menuBarOn = menuBarIconOn(s.menuBarIcon, hasNotch)
  return (
    <>
      <SSection title={t('Sending')}>
        <SCard>
          <SRow
            title={t('Tool calls')}
            hint={t('Quiet: what the agent says in full, each run of steps one line. Full: each step as it happens')}
          >
            <Seg
              label={t('Tool calls')}
              value={s.toolCalls}
              onChange={(toolCalls) => updateSettings({ toolCalls })}
              options={[
                { id: 'quiet', label: t('Quiet') },
                { id: 'stream', label: t('Full') },
              ]}
            />
          </SRow>
          <SRow title={t('While an agent is running')} hint={t('What Return does with your message')}>
            <Seg<SendBehavior>
              label={t('While an agent is running')}
              value={s.sendBehavior}
              onChange={(sendBehavior) => updateSettings({ sendBehavior })}
              options={[
                { id: 'steer', label: t('Steer') },
                { id: 'interrupt', label: t('Interrupt') },
                { id: 'queue', label: t('Queue') },
              ]}
            />
          </SRow>
        </SCard>
      </SSection>
      <SSection title={t('Notifications')}>
        <Notifications />
      </SSection>
      {window.aries?.platform === 'darwin' && (
        <SSection title={t('Notch and menu bar')}>
          <SCard>
            <SRow
              title={t('Show agents at the notch')}
              hint={
                hasNotch
                  ? t('Hover the notch for the conversations that run or wait for you')
                  : t('This Mac has no notch: while agents run, a pill under the menu bar')
              }
            >
              <Switch
                checked={notchOn}
                // Turned back to what this Mac does by itself, it follows the notch again (a lid closed or opened).
                onCheckedChange={(on) => updateSettings({ notchIsland: on === hasNotch ? 'auto' : on ? 'on' : 'off' })}
                aria-label={t('Show agents at the notch')}
              />
            </SRow>
            <SRow
              title={t('Show agents in the menu bar')}
              hint={t('Aries in the menu bar: click it for the conversations that run or wait for you')}
            >
              <Switch
                checked={menuBarOn}
                onCheckedChange={(on) => updateSettings({ menuBarIcon: on === !hasNotch ? 'auto' : on ? 'on' : 'off' })}
                aria-label={t('Show agents in the menu bar')}
              />
            </SRow>
          </SCard>
        </SSection>
      )}
      <SSection title={t('Keyboard')}>
        <SCard>
          <SRow title={t('Number shortcuts')} hint={t('Use ⌘1–9 to switch conversations')}>
            <Switch
              checked={s.numberShortcuts}
              onCheckedChange={(numberShortcuts) => updateSettings({ numberShortcuts })}
              aria-label={t('Number shortcuts')}
            />
          </SRow>
        </SCard>
      </SSection>
      <SSection title={t('Links')}>
        <SCard>
          <SRow
            title={t('Open links')}
            hint={t('Where links in replies open. ⌘-click always uses your default browser')}
          >
            <Seg
              label={t('Open links')}
              value={s.linkOpen}
              onChange={(linkOpen) => updateSettings({ linkOpen })}
              options={[
                { id: 'ask', label: t('Ask') },
                { id: 'aries', label: t('In Aries') },
                { id: 'system', label: t('Default browser') },
              ]}
            />
          </SRow>
        </SCard>
      </SSection>
      {window.aries?.platform === 'darwin' && (
        <SSection title={t('Dictation')}>
          <DictationEngineCard />
          <DictationCard />
        </SSection>
      )}
      <SSection title={t('Power')}>
        <SCard>
          <SRow title={t('Prevent sleep')} hint={t('Keeps this Mac awake while its agents run')}>
            <Seg<Settings['keepAwake']>
              label={t('Prevent sleep')}
              value={s.keepAwake}
              onChange={(keepAwake) => updateSettings({ keepAwake })}
              options={[
                { id: 'off', label: t('Off') },
                { id: 'on', label: t('On') },
                { id: 'display', label: t('Screen on too') },
              ]}
            />
          </SRow>
          {window.aries?.platform === 'darwin' && <LidRow />}
        </SCard>
      </SSection>
      <Updates />
    </>
  )
}

/**
 * Dictation's shortcut, recorded as Raycast's are: a press on the field,
 * then the combination. Fn (the default) is macOS's own dictation key; any
 * other starts the composer's dictation, and stops it pressed again.
 */
function DictationCard() {
  const key = useSettings((s) => s.dictationKey)
  const [recording, setRecording] = useState(false)
  useEffect(() => {
    if (!recording) return
    setRecordingKey(true)
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') return setRecording(false)
      if (e.key === 'Backspace' || e.key === 'Delete') {
        updateSettings({ dictationKey: null })
        return setRecording(false)
      }
      if (e.key === 'Fn') {
        updateSettings({ dictationKey: 'Fn' })
        return setRecording(false)
      }
      const label = chordLabel(e)
      if (!label) return
      updateSettings({ dictationKey: label })
      setRecording(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      setRecordingKey(false)
    }
  }, [recording])
  return (
    <SCard>
      <SRow
        title={t('Dictation key')}
        hint={
          recording
            ? t('Press the combination, or Fn alone. Esc cancels, Delete leaves dictation without a key')
            : t(
                "Press it to record another. Fn: macOS's own dictation (its shortcut in System Settings → Keyboard → Dictation). Any other: press to start, again to stop",
              )
        }
      >
        <div className="flex items-center gap-2">
          {!recording && key !== 'Fn' && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('Back to Fn')}
              title={t('Back to Fn')}
              onClick={() => updateSettings({ dictationKey: 'Fn' })}
            >
              <RotateCw />
            </Button>
          )}
          <button
            type="button"
            aria-label={t('Dictation key')}
            onClick={() => setRecording((r) => !r)}
            className={cn(
              'flex h-7 min-w-[120px] items-center justify-center rounded-lg border bg-muted px-3 text-[14px] font-medium hover:bg-accent',
              recording ? 'border-primary text-muted-foreground' : 'text-foreground',
            )}
          >
            {recording ? t('Press keys…') : (key ?? t('None'))}
          </button>
        </div>
      </SRow>
    </SCard>
  )
}

type Permission = NotificationPermission | 'unavailable'

function Notifications() {
  const s = useSettings()
  const [permission, setPermission] = useState<Permission>(() =>
    typeof Notification === 'undefined' ? 'unavailable' : Notification.permission,
  )
  const soundName = (a: AlertSound) =>
    a === 'chiptune' ? t('8-bit sound') : a === 'system' ? t('System sound') : t('No sound')
  const whenName = (w: NotifyWhen) => (w === 'never' ? t('Never') : w === 'away' ? t('Unless on screen') : t('Always'))
  return (
    <SCard>
      <SRow
        title={t('Allowed by the system')}
        hint={
          permission === 'granted'
            ? t('Notifications show')
            : permission === 'denied'
              ? t('Turned off for Aries in System Settings: nothing shows')
              : permission === 'unavailable'
                ? t('This build cannot show notifications')
                : t('Not asked yet')
        }
      >
        {permission === 'default' && (
          <Button size="sm" variant="outline" onClick={() => void Notification.requestPermission().then(setPermission)}>
            {t('Allow')}
          </Button>
        )}
        {permission === 'denied' && (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void window.aries.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension')
            }
          >
            {t('Open System Settings')}
          </Button>
        )}
      </SRow>
      <SRow title={t('Turn finished')} hint={t('When an agent finishing its turn is told')}>
        <Select
          ariaLabel={t('Turn finished')}
          label={whenName(s.notifyFinished)}
          groups={[
            {
              items: (['never', 'away', 'always'] as NotifyWhen[]).map((w) => ({
                id: w,
                label: whenName(w),
                checked: s.notifyFinished === w,
                onSelect: () => updateSettings({ notifyFinished: w }),
              })),
            },
          ]}
        />
      </SRow>
      <SRow title={t('Approvals')} hint={t('When an agent waits for your approval')}>
        <Switch
          checked={s.notifyApproval}
          onCheckedChange={(notifyApproval) => updateSettings({ notifyApproval })}
          aria-label={t('Approvals')}
        />
      </SRow>
      <SRow title={t('Questions and errors')} hint={t('When an agent asks you something or stops on an error')}>
        <Switch
          checked={s.notifyOnAttention}
          onCheckedChange={(notifyOnAttention) => updateSettings({ notifyOnAttention })}
          aria-label={t('Questions and errors')}
        />
      </SRow>
      <SRow title={t('Sound')} hint={t('What is heard when an agent waits for you, finishes or fails')}>
        <Select
          ariaLabel={t('Sound')}
          label={soundName(s.alertSound)}
          groups={[
            {
              items: (['chiptune', 'system', 'none'] as AlertSound[]).map((a) => ({
                id: a,
                label: soundName(a),
                checked: s.alertSound === a,
                onSelect: () => {
                  updateSettings({ alertSound: a })
                  // Chosen: what it sounds like.
                  if (chiptuneHeard(a)) playTune('done')
                },
              })),
            },
          ]}
        />
      </SRow>
    </SCard>
  )
}

/** The running version, a check for a newer one now, and how often Aries looks by itself. */
function Updates() {
  const every = useSettings((s) => s.updateEvery)
  const [state, setState] = useState<UpdateState | null>(null)
  const [version, setVersion] = useState('')
  const [checked, setChecked] = useState<string | null>(null)
  useEffect(() => {
    const u = window.aries?.updates
    if (!u) return
    void u.state().then(setState)
    void window.aries.appInfo().then((i) => setVersion(i.version))
    return u.onState((next) => {
      setState((before) => {
        if (before?.status === 'checking' && next.status === 'idle') setChecked('ok')
        if (before?.status === 'checking' && next.status === 'error') setChecked(next.message)
        return next
      })
    })
  }, [])
  // Only where the app can update itself (signed, not run from the disk image).
  if (!state || state.status === 'unsupported') return null
  const checking = state.status === 'checking'
  const hint = checking
    ? t('Checking…')
    : state.status === 'downloading'
      ? tf('Downloading {}…', state.version)
      : state.status === 'ready'
        ? tf('Version {} is available: the sidebar offers it', state.version)
        : state.status === 'error'
          ? tf('The update failed: {}', state.message)
          : checked === 'ok'
            ? t('This is the newest version')
            : checked
              ? tf('Could not check: {}', checked)
              : every === 'manual'
                ? t('Aries looks for a newer version only when you check')
                : every === 'day'
                  ? t('Aries looks for a newer version once a day')
                  : every === 'hour'
                    ? t('Aries looks for a newer version every hour')
                    : t('Aries looks for a newer version every 5 minutes')
  return (
    <SSection title={t('Updates')}>
      <SCard>
        <SRow title={tf('Aries {}', version)} hint={hint}>
          <Button
            size="sm"
            variant="outline"
            disabled={checking || state.status !== 'idle'}
            onClick={() => void window.aries.updates.check()}
          >
            <RotateCw />
            {t('Check for updates')}
          </Button>
        </SRow>
        <SRow title={t('Check automatically')} hint={t('How often Aries looks for a newer version by itself')}>
          <Seg<UpdateEvery>
            label={t('Check automatically')}
            value={every}
            onChange={(updateEvery) => updateSettings({ updateEvery })}
            options={[
              { id: '5m', label: t('Every 5 min') },
              { id: 'hour', label: t('Hourly') },
              { id: 'day', label: t('Daily') },
              { id: 'manual', label: t('Manually') },
            ]}
          />
        </SRow>
      </SCard>
    </SSection>
  )
}

// ---------------------------------------------------------------------------
// Appearance

function Appearance() {
  const s = useSettings()
  const [fonts, setFonts] = useState<'ui' | 'mono' | null>(null)
  const [customizing, setCustomizing] = useState(false)
  const theme = s.colorTheme
  const editTheme = (patch: Partial<Settings['colorTheme']>) => updateSettings({ colorTheme: { ...theme, ...patch } })
  return (
    <>
      <SSectionAbout title={t('Theme')} about={t("Light or dark, the interface's colours, its accent and background.")}>
        <SCard>
          <SRow title={t('Theme')} hint={t("System follows this device's appearance")}>
            <Seg<Settings['appearance']>
              label={t('Theme')}
              value={appearanceFor(s)}
              onChange={(appearance) => {
                // A background of one's own decides light or dark, so one that says otherwise goes.
                const scheme = themeCss(theme).scheme
                updateSettings(
                  scheme && scheme !== appearance
                    ? { appearance, colorTheme: { ...theme, background: null } }
                    : { appearance },
                )
              }}
              options={[
                { id: 'system', label: t('System') },
                { id: 'light', label: t('Light') },
                { id: 'dark', label: t('Dark') },
              ]}
            />
          </SRow>
          <SRow title={t('Color theme')} hint={t('Each theme has a light and a dark palette')}>
            <ThemePicker current={theme.preset} onPick={(preset) => editTheme({ preset })} />
          </SRow>
          <SRow title={t('Accent color')} hint={t('Buttons, links and the caret')}>
            <ColorControl choices={ACCENTS} value={theme.accent} onChange={(accent) => editTheme({ accent })} />
          </SRow>
          <SRow title={t('Background')} hint={t('A solid color of your own; light or dark follows it')}>
            <ColorControl
              choices={BACKGROUNDS}
              value={theme.background}
              onChange={(background) => {
                // ...and the Theme switch shows the side it chose.
                const scheme = themeCss({ ...theme, background }).scheme
                updateSettings({ colorTheme: { ...theme, background }, ...(scheme ? { appearance: scheme } : {}) })
              }}
            />
          </SRow>
          {window.aries?.platform === 'darwin' && (
            <SBlock>
              <div className="flex flex-col gap-0.5">
                <div className="text-[14px] text-foreground">{t('App icon')}</div>
                <div className="text-[12px] leading-snug text-muted-foreground">
                  {t('The magic circle in another colour in the Dock, while Aries is open')}
                </div>
              </div>
              <AppIconPicker current={s.appIcon} onPick={(appIcon) => updateSettings({ appIcon })} />
            </SBlock>
          )}
        </SCard>
      </SSectionAbout>
      <SSectionAbout title={t('Text')} about={t("The interface's language, fonts and size.")}>
        <SCard>
          <SRow title={t('Language')} hint={t("The language of Aries's interface")}>
            <Seg
              label={t('Language')}
              value={s.language}
              onChange={(language) => updateSettings({ language })}
              options={[
                { id: 'auto', label: t('System') },
                { id: 'en', label: 'English' },
                { id: 'zh', label: '中文' },
              ]}
            />
          </SRow>
          <SRow title={t('Interface font')} hint={t('Any font installed on this device')}>
            <SelectTrigger
              className="h-7 min-w-[180px] justify-between"
              label={s.fontFamily || t('System font')}
              onClick={() => setFonts('ui')}
            />
          </SRow>
          <SRow title={t('Code font')} hint={t('For code, terminals and numbers')}>
            <SelectTrigger
              className="h-7 min-w-[180px] justify-between"
              label={s.monoFontFamily || 'Menlo'}
              onClick={() => setFonts('mono')}
            />
          </SRow>
          <SRow title={t('Text size')} hint={t("The size of the interface's text, in points")}>
            <TextSizeControl />
          </SRow>
        </SCard>
      </SSectionAbout>
      <SSectionAbout title={t('Layout')} about={t('How wide the conversation goes and how close its rows sit.')}>
        <SCard>
          <SRow title={t('Content width')} hint={t('How wide the conversation and the composer go')}>
            <Seg<Settings['contentWidth']>
              label={t('Content width')}
              value={s.contentWidth}
              onChange={(contentWidth) => updateSettings({ contentWidth })}
              options={[
                { id: 'standard', label: t('Standard') },
                { id: 'wide', label: t('Wide') },
                { id: 'full', label: t('Full width') },
              ]}
            />
          </SRow>
          {s.contentWidth === 'wide' && (
            <SRow
              title={t('Wide width')}
              hint={t('A share of the room beside the sidebar, never narrower than Standard')}
            >
              <WidePercentControl />
            </SRow>
          )}
          <SRow title={t('Compact')} hint={t('Tighter rows and gaps: more on screen')}>
            <Switch
              checked={s.compact}
              onCheckedChange={(compact) => updateSettings({ compact })}
              aria-label={t('Compact')}
            />
          </SRow>
        </SCard>
      </SSectionAbout>
      <SSectionAbout
        title={t('Customize')}
        about={t('Every look setting, the colour of your messages and table lines included, with a live preview.')}
      >
        <SCard>
          <SRow title={t('Customize the look')} hint={t('Pick, and see it at once')}>
            <Button size="sm" variant="outline" onClick={() => setCustomizing(true)}>
              <Settings2 />
              {t('Customize…')}
            </Button>
          </SRow>
        </SCard>
      </SSectionAbout>
      <SSectionAbout
        title={t('Settings file')}
        about={t('All of the look is kept there: change it by hand and it shows as soon as you save')}
      >
        <SCard>
          <SRow title={t('settings.json')} hint={t("In Aries's folder")}>
            <Button size="sm" variant="outline" onClick={() => void window.aries.settings.openFile()}>
              {t('Open settings.json')}
            </Button>
          </SRow>
        </SCard>
      </SSectionAbout>
      {fonts && <FontsDialog mono={fonts === 'mono'} onClose={() => setFonts(null)} />}
      {customizing && <CustomizeDialog onClose={() => setCustomizing(false)} />}
    </>
  )
}

/** The text size, a point at a time; the number itself back to 14. */
function TextSizeControl() {
  const size = useSettings((s) => s.fontSize)
  return (
    <div className="flex items-center gap-1.5">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t('Smaller')}
        onClick={() => updateSettings({ fontSize: fontSizeOf(size - 1) })}
      >
        <Minus />
      </Button>
      <button
        type="button"
        className="flex h-7 w-10 items-center justify-center rounded-md font-mono text-[14px] hover:bg-accent"
        aria-label={t('Back to the default size')}
        onClick={() => updateSettings({ fontSize: 14 })}
      >
        {size}
      </button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t('Larger')}
        onClick={() => updateSettings({ fontSize: fontSizeOf(size + 1) })}
      >
        <Plus />
      </Button>
    </div>
  )
}

/** Wide's share of the room, 50–100% by fives. */
function WidePercentControl() {
  const percent = widePercentOf(useSettings((s) => s.contentWidthPercent))
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        min={50}
        max={100}
        step={5}
        value={percent}
        onChange={(e) =>
          updateSettings({
            contentWidthPercent: widePercentOf(Number(e.target.value)),
          })
        }
        aria-label={t('Wide width')}
        className="w-40 accent-primary"
      />
      <span className="w-10 text-right text-[13px] tabular-nums text-muted-foreground">{percent}%</span>
    </div>
  )
}

/** Colours for one's own messages, light and dark. */
const BUBBLES = [0xf2f2f2, 0xf0eee6, 0xe8eef8, 0xe6f2ea, 0xefe9fb, 0x2f2f2f, 0x1f3a5f]

/** What the preview shows: a message of one's own, and a reply with a list, a table and code. */
const PREVIEW_ASK = 'How does the new width setting work?'
const PREVIEW_REPLY = [
  'Wide takes a **share of the room** beside the sidebar, and never goes narrower than Standard.',
  '',
  '| Setting | Width |',
  '| --- | --- |',
  '| Standard | 868px |',
  '| Wide | 80% of the room |',
  '| Full width | All of it |',
  '',
  '- Changes show at once',
  '- They are written to [settings.json](https://github.com/caoxing9/aries)',
  '',
  '```ts',
  '// Lines between the columns, none after the last',
  'const td = ({ children }) => <td className="border-r last:border-r-0">{children}</td>',
  '```',
].join('\n')

type CustomizeTab = 'colors' | 'text' | 'messages' | 'layout' | 'effects'

/**
 * Customize: every look setting, in five tabs on the left, and on the right
 * a piece of a conversation drawn as the page draws it, so each pick shows
 * as it is made. The settings apply at once (and go to the settings file);
 * Reset puts them all back.
 */
function CustomizeDialog({ onClose }: { onClose: () => void }) {
  const s = useSettings()
  const sidebarWidth = useLayout((l) => l.sidebarWidth)
  const [tab, setTab] = useState<CustomizeTab>('colors')
  const [fonts, setFonts] = useState<'ui' | 'mono' | 'read' | null>(null)
  const theme = s.colorTheme
  const editTheme = (patch: Partial<Settings['colorTheme']>) => updateSettings({ colorTheme: { ...theme, ...patch } })
  const group = (title: string, children: ReactNode) => (
    <div className="flex flex-col gap-1">
      <div className="px-1 pb-1 text-[12px] font-medium text-muted-foreground">{title}</div>
      <div className="flex flex-col divide-y rounded-xl border bg-card">{children}</div>
    </div>
  )
  const row = (title: string, control: ReactNode, hint?: string) => (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2">
      <span className="flex flex-col">
        <span className="text-[13px]">{title}</span>
        {hint && <span className="text-[11.5px] text-muted-foreground">{hint}</span>}
      </span>
      {control}
    </div>
  )
  /** A choice among a few, as a segmented control. */
  const seg = <K extends keyof Settings>(key: K, options: [Settings[K] & string, string][]) => (
    <Seg<Settings[K] & string>
      label={key}
      value={s[key] as Settings[K] & string}
      onChange={(v) => updateSettings({ [key]: v } as Partial<Settings>)}
      options={options.map(([id, label]) => ({ id, label: t(label) }))}
    />
  )
  const slider = (
    key: 'messageSize' | 'codeSize' | 'bubbleRadius' | 'radius',
    min: number,
    max: number,
    step: number,
  ) => (
    <Slider
      value={s[key]}
      min={min}
      max={max}
      step={step}
      unit="px"
      label={key}
      onChange={(v) => updateSettings({ [key]: v })}
    />
  )
  const toggle = (key: 'compact' | 'tableZebra' | 'timestamps' | 'vibrancy' | 'usageSummary', label: string) => (
    <Switch checked={s[key]} onCheckedChange={(on) => updateSettings({ [key]: on })} aria-label={t(label)} />
  )
  const tabs: [CustomizeTab, string][] = [
    ['colors', 'Colours'],
    ['text', 'Text'],
    ['messages', 'Messages'],
    ['layout', 'Layout'],
    ['effects', 'Effects'],
  ]
  return (
    <Sheet title={t('Customize the look')} width={1040} onOpenChange={(o) => !o && onClose()}>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,440px)_minmax(0,1fr)] gap-5">
        <div className="flex min-h-0 flex-col gap-3">
          <Seg<CustomizeTab>
            label={t('Customize the look')}
            value={tab}
            onChange={setTab}
            className="w-full *:flex-1"
            options={tabs.map(([id, label]) => ({ id, label: t(label) }))}
          />
          <div
            className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1"
            data-testid="customize-controls"
          >
            {tab === 'colors' && (
              <>
                {group(
                  t('Theme'),
                  <>
                    {row(
                      t('Theme'),
                      seg('appearance', [
                        ['system', 'System'],
                        ['light', 'Light'],
                        ['dark', 'Dark'],
                      ]),
                    )}
                    {row(
                      t('Color theme'),
                      <ThemePicker current={theme.preset} onPick={(preset) => editTheme({ preset })} />,
                    )}
                    {row(
                      t('Accent color'),
                      <ColorControl
                        choices={ACCENTS}
                        value={theme.accent}
                        onChange={(accent) => editTheme({ accent })}
                      />,
                      t('Buttons, links and the caret'),
                    )}
                    {row(
                      t('Background'),
                      <ColorControl
                        choices={BACKGROUNDS}
                        value={theme.background}
                        onChange={(background) => {
                          // ...and the Theme switch shows the side it chose.
                          const scheme = themeCss({ ...theme, background }).scheme
                          updateSettings({
                            colorTheme: { ...theme, background },
                            ...(scheme ? { appearance: scheme } : {}),
                          })
                        }}
                      />,
                      t('A solid color of your own; light or dark follows it'),
                    )}
                  </>,
                )}
                {group(
                  t('Parts'),
                  <>
                    {row(
                      t('Sidebar'),
                      seg('sidebarTone', [
                        ['same', 'Same as the page'],
                        ['soft', 'A shade off'],
                        ['strong', 'Darker'],
                      ]),
                    )}
                    {row(
                      t('Links'),
                      seg('linkColor', [
                        ['accent', 'Accent'],
                        ['blue', 'Blue'],
                        ['text', 'Text, underlined'],
                      ]),
                    )}
                    {row(
                      t('Code block colours'),
                      seg('codeTheme', [
                        ['github', 'GitHub'],
                        ['dracula', 'Dracula'],
                        ['solarized', 'Solarized'],
                        ['nord', 'Nord'],
                      ]),
                    )}
                  </>,
                )}
              </>
            )}
            {tab === 'text' && (
              <>
                {group(
                  t('Fonts'),
                  <>
                    {row(
                      t('Interface font'),
                      <SelectTrigger
                        className="h-7 min-w-[180px] justify-between"
                        label={s.fontFamily || t('System font')}
                        onClick={() => setFonts('ui')}
                      />,
                    )}
                    {row(
                      t('Reply font'),
                      <SelectTrigger
                        className="h-7 min-w-[180px] justify-between"
                        label={s.readFont || t('The interface font')}
                        onClick={() => setFonts('read')}
                      />,
                      t('A serif for the replies, say'),
                    )}
                    {row(
                      t('Code font'),
                      <SelectTrigger
                        className="h-7 min-w-[180px] justify-between"
                        label={s.monoFontFamily || 'Menlo'}
                        onClick={() => setFonts('mono')}
                      />,
                    )}
                  </>,
                )}
                {group(
                  t('Sizes and spacing'),
                  <>
                    {row(t('Interface size'), <TextSizeControl />, t('All of the interface, larger or smaller'))}
                    {row(t('Message text'), slider('messageSize', 13, 19, 1), t('The conversation alone'))}
                    {row(t('Code text'), slider('codeSize', 11, 16, 0.5))}
                    {row(
                      t('Line height'),
                      seg('lineHeight', [
                        ['tight', 'Tight'],
                        ['normal', 'Normal'],
                        ['loose', 'Loose'],
                      ]),
                    )}
                    {row(
                      t('Paragraph spacing'),
                      seg('paragraph', [
                        ['small', 'Small'],
                        ['normal', 'Normal'],
                        ['large', 'Large'],
                      ]),
                    )}
                  </>,
                )}
              </>
            )}
            {tab === 'messages' && (
              <>
                {group(
                  t('Your messages'),
                  <>
                    {row(
                      t('Colour'),
                      <ColorControl
                        choices={BUBBLES}
                        value={s.bubbleColor}
                        onChange={(bubbleColor) => updateSettings({ bubbleColor })}
                      />,
                    )}
                    {row(
                      t('Style'),
                      seg('bubbleStyle', [
                        ['bubble', 'Bubble'],
                        ['line', 'Line at the left'],
                        ['plain', 'Bold, no background'],
                      ]),
                    )}
                    {row(
                      t('Side'),
                      seg('bubbleSide', [
                        ['right', 'Right'],
                        ['left', 'Left'],
                      ]),
                    )}
                    {s.bubbleStyle === 'bubble' && row(t('Bubble corners'), slider('bubbleRadius', 4, 24, 1))}
                  </>,
                )}
                {group(
                  t('Replies'),
                  <>
                    {row(
                      t('Table lines'),
                      seg('tableLines', [
                        ['grid', 'Rows and columns'],
                        ['rows', 'Rows only'],
                      ]),
                    )}
                    {row(t('Striped tables'), toggle('tableZebra', 'Striped tables'))}
                    {row(
                      t('Tool calls'),
                      seg('toolCalls', [
                        ['quiet', 'One line'],
                        ['stream', 'Each one'],
                      ]),
                    )}
                    {row(t('Show times'), toggle('timestamps', 'Show times'), t('Under each message, always'))}
                  </>,
                )}
              </>
            )}
            {tab === 'layout' && (
              <>
                {group(
                  t('Conversation'),
                  <>
                    {row(
                      t('Content width'),
                      seg('contentWidth', [
                        ['standard', 'Standard'],
                        ['wide', 'Wide'],
                        ['full', 'Full width'],
                      ]),
                    )}
                    {s.contentWidth === 'wide' &&
                      row(t('Wide width'), <WidePercentControl />, t('Never narrower than Standard'))}
                    {row(t('Compact'), toggle('compact', 'Compact'), t('Tighter rows and gaps: more on screen'))}
                    {row(t('Usage left this week'), toggle('usageSummary', 'Usage left this week'))}
                  </>,
                )}
                {group(
                  t('Shapes'),
                  <>
                    {row(t('Corners'), slider('radius', 0, 16, 1), t('Cards, tables and code blocks'))}
                    {row(
                      t('Composer'),
                      seg('composerShape', [
                        ['round', 'Round'],
                        ['soft', 'Slightly round'],
                        ['square', 'Square'],
                      ]),
                    )}
                    {row(
                      t('Sidebar width'),
                      <Slider
                        value={sidebarWidth}
                        min={SIDEBAR_MIN}
                        max={SIDEBAR_MAX}
                        step={4}
                        unit="px"
                        label={t('Sidebar width')}
                        onChange={setSidebarWidth}
                      />,
                    )}
                  </>,
                )}
              </>
            )}
            {tab === 'effects' &&
              group(
                t('Window'),
                <>
                  {window.aries?.platform === 'darwin' &&
                    row(
                      t('Translucent sidebar'),
                      toggle('vibrancy', 'Translucent sidebar'),
                      t('The desktop shows through'),
                    )}
                  {row(
                    t('Animation'),
                    seg('motion', [
                      ['on', 'On'],
                      ['reduced', 'Reduced'],
                    ]),
                  )}
                </>,
              )}
          </div>
        </div>
        <div className="flex min-h-0 flex-col gap-2">
          <div className="px-1 text-[12px] font-medium text-muted-foreground">{t('Preview')}</div>
          <div
            className="scroll-thin min-h-0 flex-1 overflow-y-auto rounded-xl border bg-background p-5"
            data-testid="customize-preview"
          >
            <div className="flex flex-col gap-4">
              <div className="flex flex-col items-end" data-testid="user-message">
                <div className="flex max-w-[82%] flex-col items-end">
                  <div className="user-bubble rounded-(--bubble-radius) bg-(--bubble) px-[14px] py-[9px] text-(length:--message-size) leading-[calc(var(--message-leading)-0.13)] text-(--bubble-fg)">
                    {t(PREVIEW_ASK)}
                  </div>
                  <span className="msg-time pt-0.5 text-[11px] text-(--fg-faint) tabular-nums">11:02</span>
                </div>
              </div>
              <div className="font-(family-name:--read-font)">
                <Markdown text={t(PREVIEW_REPLY)} />
                <span className="msg-time pt-0.5 text-[11px] text-(--fg-faint) tabular-nums">11:03</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={resetLook}>
            <Undo2 />
            {t('Reset to defaults')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void window.aries.settings.openFile()}>
            {t('Edit in settings.json')}
          </Button>
        </div>
        <Button size="sm" onClick={onClose}>
          {t('Done')}
        </Button>
      </div>
      {fonts && <FontsDialog mono={fonts === 'mono'} read={fonts === 'read'} onClose={() => setFonts(null)} />}
    </Sheet>
  )
}

/** A number on a slider, its value beside it. */
function Slider({
  value,
  min,
  max,
  step,
  unit,
  label,
  onChange,
}: {
  value: number
  min: number
  max: number
  step: number
  unit: string
  label: string
  onChange: (v: number) => void
}) {
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={label}
        className="w-36 accent-primary"
      />
      <span className="w-12 text-right text-[13px] tabular-nums text-muted-foreground">
        {value}
        {unit}
      </span>
    </div>
  )
}

/** A theme's look in small: its light background and its dark one side by side, its accent over both. */
function ThemeChip({ preset, size = 18 }: { preset: string; size?: number }) {
  const p = presetOf(preset)
  return (
    <span
      className="relative flex shrink-0 overflow-hidden border border-input"
      style={{ width: size, height: size, borderRadius: size * 0.3 }}
    >
      <span className="flex-1" style={{ background: hexOf(p[3].bg) }} />
      <span className="flex-1" style={{ background: hexOf(p[4].bg) }} />
      <span className="absolute inset-0 flex items-center justify-center">
        <span
          className="rounded-full"
          style={{
            width: size * 0.42,
            height: size * 0.42,
            background: `linear-gradient(90deg, ${hexOf(p[3].accent)} 50%, ${hexOf(p[4].accent)} 50%)`,
          }}
        />
      </span>
    </span>
  )
}

// The Dock's icons, 512 across (`assets/app-icon/build.sh`), by their id.
const APP_ICON_IMAGES = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../../../../resources/app-icons/*.png', {
      eager: true,
      import: 'default',
    }),
  ).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -'.png'.length), url]),
) as Record<AppIconId, string>

/** The magic circle in each of its colours, the one in the Dock ringed. */
function AppIconPicker({ current, onPick }: { current: AppIconId; onPick: (id: AppIconId) => void }) {
  return (
    <div role="radiogroup" aria-label={t('App icon')} className="flex flex-wrap gap-3">
      {APP_ICONS.map((icon) => {
        const on = icon.id === current
        return (
          <button
            key={icon.id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onPick(icon.id)}
            className="group flex w-[64px] flex-col items-center gap-1 outline-none"
          >
            <span
              className={cn(
                'rounded-[14px] p-0.5 ring-2 transition-shadow group-focus-visible:ring-ring/60',
                on ? 'ring-primary' : 'ring-transparent group-hover:ring-border',
              )}
            >
              <img src={APP_ICON_IMAGES[icon.id]} alt="" draggable={false} className="block size-14" />
            </span>
            <span className={cn('text-[11px]', on ? 'font-medium text-foreground' : 'text-muted-foreground')}>
              {t(icon.name)}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function ThemePicker({ current, onPick }: { current: string; onPick: (preset: string) => void }) {
  const now = presetOf(current)
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Color theme')}
          className="flex h-7 min-w-[180px] items-center gap-2 rounded-md border bg-background pr-2 pl-1.5 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ThemeChip preset={now[0]} />
          <span className="flex-1 text-left text-[12px]">{t(now[1])}</span>
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[200px]">
        {THEME_PRESETS.map(([key, name]) => (
          <DropdownMenuItem key={key || 'ivory'} onSelect={() => onPick(key)} className="gap-2 text-[12px]">
            <ThemeChip preset={key} />
            <span className="flex-1">{t(name)}</span>
            {key === current && <Check className="size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * A colour to pick: swatches, and a last one for a colour of one's own
 * that opens a hex field (applied on Return); one's own in use shows its
 * field, and a reset.
 */
function ColorControl({
  choices,
  value,
  onChange,
}: {
  choices: number[]
  value: string | null
  onChange: (hex: string | null) => void
}) {
  const now = value ? parseHex(value) : null
  const own = now !== null && !choices.includes(now)
  const [editing, setEditing] = useState(own)
  const [typed, setTyped] = useState(now !== null ? hexOf(now) : '')
  const ring = (on: boolean) =>
    cn(
      'flex size-[26px] items-center justify-center rounded-full border p-0.5 hover:opacity-70',
      on ? 'border-primary' : 'border-transparent',
    )
  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-0.5">
        {choices.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={hexOf(c)}
            className={ring(now === c)}
            onClick={() => onChange(hexOf(c))}
          >
            <span className="size-full rounded-full border border-input" style={{ background: hexOf(c) }} />
          </button>
        ))}
        <button
          type="button"
          aria-label={t('Custom color')}
          className={ring(own)}
          onClick={() => setEditing((e) => !e)}
        >
          <span
            className="flex size-full items-center justify-center rounded-full border-2 border-input bg-background"
            style={own && now !== null ? { background: hexOf(now) } : undefined}
          >
            {!own && <Plus className="size-3 text-muted-foreground" />}
          </span>
        </button>
      </div>
      {editing && (
        <Input
          className="h-7 w-[92px] text-[12px]"
          placeholder="#rrggbb"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return
            const v = typed.trim()
            if (!v) onChange(null)
            else {
              const c = parseHex(v)
              if (c !== null) onChange(hexOf(c))
            }
          }}
        />
      )}
      {now !== null && (
        <Button size="icon-sm" variant="ghost" aria-label={t('Reset')} onClick={() => onChange(null)}>
          <Undo2 />
        </Button>
      )}
    </div>
  )
}

/** The installed fonts to pick from (the code font: the fixed-width ones), a search, and one typed as is. */
function FontsDialog({ mono, read = false, onClose }: { mono: boolean; read?: boolean; onClose: () => void }) {
  const s = useSettings()
  const current = read ? s.readFont : mono ? s.monoFontFamily : s.fontFamily
  const [query, setQuery] = useState('')
  const [all, setAll] = useState<string[] | null>(null)
  useEffect(() => {
    let gone = false
    void installedFonts(mono).then((list) => !gone && setAll(list))
    return () => {
      gone = true
    }
  }, [mono])
  const pick = (name: string | null) => {
    updateSettings(read ? { readFont: name ?? '' } : mono ? { monoFontFamily: name ?? '' } : { fontFamily: name ?? '' })
    onClose()
  }
  const needle = query.trim().toLowerCase()
  const shownFonts = (all ?? []).filter((n) => !needle || n.toLowerCase().includes(needle))
  const typed = query.trim()
  const row = (key: string, label: string, family: string | null, chosen: boolean, value: string | null) => (
    <button
      key={key}
      type="button"
      onClick={() => pick(value)}
      className="flex h-[34px] w-full shrink-0 items-center gap-2 rounded-lg px-3 text-left hover:bg-accent"
    >
      <span className="min-w-0 flex-1 truncate text-[14px]" style={family ? { fontFamily: `"${family}"` } : undefined}>
        {label}
      </span>
      <span className="w-4 text-primary">{chosen && <Check className="size-3.5" />}</span>
    </button>
  )
  return (
    <Sheet
      title={read ? t('Reply font') : mono ? t('Code font') : t('Interface font')}
      width={460}
      onOpenChange={(o) => !o && onClose()}
    >
      <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Search fonts')} />
      <div className="scroll-thin flex h-[360px] flex-col gap-px overflow-y-auto">
        {!needle &&
          row(
            'default',
            read ? t('The interface font') : mono ? tf('Default ({})', 'Menlo') : t("Default (the system's font)"),
            null,
            !current,
            null,
          )}
        {all === null && (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        )}
        {shownFonts.map((n) => row(n, n, n, current === n, n))}
        {typed &&
          !(all ?? []).some((n) => n.toLowerCase() === needle) &&
          row('typed', tf('Use “{}”', typed), null, false, typed)}
      </div>
      <Actions onCancel={onClose} />
    </Sheet>
  )
}

/** The font families installed here, the fixed-width ones for code. */
async function installedFonts(mono: boolean): Promise<string[]> {
  let all = await (window.aries.settings?.fonts() ?? Promise.resolve([])).catch(() => [])
  if (!all.length) all = await fontFamilies().catch(() => [])
  return all.filter((f) => !mono || f.fixed || isFixedWidth(f.name)).map((f) => f.name)
}

let measure: CanvasRenderingContext2D | null = null

/** Whether a family draws `i` and `W` the same width. */
function isFixedWidth(family: string): boolean {
  measure ??= document.createElement('canvas').getContext('2d')
  if (!measure) return false
  measure.font = `16px "${family}", serif`
  return Math.abs(measure.measureText('iiiii').width - measure.measureText('WWWWW').width) < 0.5
}

// ---------------------------------------------------------------------------
// Service: how the host's agents behave

const FLAGS: [string, string, string, boolean][] = [
  ['Inject Aries tools', 'Agents can open terminals, start agents and more through MCP', '/mcp/injectIntoAgents', true],
  ['Archive after merge', 'Archive a workspace once its branch is merged', '/autoArchiveAfterMerge', false],
  ['Free idle agents', 'Stop idle agent runtimes to save memory; they resume on demand', '/idleRuntimeCleanup', false],
  ['Resume on startup', 'Pick up running agents when the service restarts', '/resumeOnStartup', false],
  ['Usage reports', 'Collect token and cost usage per provider', '/usage/enabled', false],
  ['Remote relay', 'Reach this host from your phone through the encrypted relay', '/relay/enabled', true],
]

function Behavior() {
  const config = usePages((s) => s.config)
  const [prompt, setPrompt] = useState('')
  const [restarting, setRestarting] = useState(false)
  const saved = typeof config?.appendSystemPrompt === 'string' ? config.appendSystemPrompt : ''
  useEffect(() => setPrompt(saved), [saved])
  if (!config)
    return (
      <div className="flex">
        <Spinner />
      </div>
    )
  return (
    <SCard>
      {FLAGS.map(([title, hint, pointer, fallback]) => {
        const value = configAt(config, pointer)
        const supported = value !== undefined
        return (
          <SRow
            key={pointer}
            title={t(title)}
            hint={supported ? t(hint) : tf('{} · Needs a newer service on this host', t(hint))}
          >
            <Switch
              disabled={!supported}
              className={cn(!supported && 'opacity-40')}
              checked={supported ? (typeof value === 'boolean' ? value : fallback) : false}
              onCheckedChange={(on) => void setConfig(pointer, on)}
              aria-label={t(title)}
            />
          </SRow>
        )
      })}
      <SBlock className="border-t">
        <div className="flex flex-col gap-0.5">
          <div className="text-[14px]">{t('Extra system prompt')}</div>
          <div className="text-[12px] text-muted-foreground">{t("Appended to every agent's instructions")}</div>
        </div>
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={t('e.g. Answer in Chinese. Run the tests before you finish')}
          className="h-[88px] min-h-0 resize-none"
        />
        <div className="flex justify-end">
          <Button size="sm" variant="secondary" onClick={() => void setConfig('/appendSystemPrompt', prompt)}>
            {t('Save prompt')}
          </Button>
        </div>
      </SBlock>
      <SRow
        title={t('Restart service')}
        hint={t('Restarts the service. Aries reconnects on its own')}
        className="border-t"
      >
        <Button size="sm" variant="outline" onClick={() => setRestarting(true)}>
          <RotateCw />
          {t('Restart')}
        </Button>
      </SRow>
      {restarting && <RestartDialog onClose={() => setRestarting(false)} />}
    </SCard>
  )
}

/** Restarts the service: running agents stop, and resume if resume on startup is on. */
export function RestartDialog({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title={t('Restart service')} onOpenChange={(o) => !o && onClose()}>
      <p className="text-[14px] leading-5 text-muted-foreground">
        {t(
          'Running agents stop and resume when the service is back, if resume on startup is on. Terminals keep running',
        )}
      </p>
      <Actions onCancel={onClose}>
        <Button
          variant="destructive"
          onClick={() => {
            client
              .request('restart_server_request', {
                reason: 'Restarted from Aries',
              })
              .catch(() => {})
            notify(t('Restarting the service…'))
            onClose()
          }}
        >
          <RotateCw />
          {t('Restart')}
        </Button>
      </Actions>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// Maintenance

const size = (bytes: number): string =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`

function Maintenance() {
  const [pictures, setPictures] = useState<{
    count: number
    bytes: number
  } | null>(null)
  const read = () => void window.aries.settings?.storage().then(setPictures)
  useEffect(read, [])
  return (
    <>
      <SSection title={t('Storage')}>
        <SCard>
          <SRow
            title={t('Sent pictures')}
            hint={
              !pictures || pictures.count === 0
                ? t('Nothing kept yet')
                : tf('{} messages · {} on this device', pictures.count, size(pictures.bytes))
            }
          >
            <Button size="sm" variant="outline" onClick={() => void window.aries.settings.clearPictures().then(read)}>
              {t('Clear')}
            </Button>
          </SRow>
        </SCard>
      </SSection>
      <SSection title={t('Diagnostics')}>
        <SCard>
          <SRow
            title={t('Copy diagnostics')}
            hint={t(
              "Versions, when the service started and stopped and why, and the end of Aries's logs, to paste into a report. Nothing is sent",
            )}
          >
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void window.aries
                  .copyDiagnostics()
                  .then(() => notify(t('Diagnostics copied: paste them where you report the problem')))
                  .catch(() => {})
              }
            >
              <Copy />
              {t('Copy')}
            </Button>
          </SRow>
          <SRow title={t('Logs')} hint={t("The service's log, service.log, in its folder")}>
            <Button size="sm" variant="outline" onClick={() => void window.aries.settings.openLogs()}>
              <FolderOpen />
              {t('Show in Finder')}
            </Button>
          </SRow>
        </SCard>
      </SSection>
    </>
  )
}

// ---------------------------------------------------------------------------

export const openSettings = (tab?: Tab): void => showPage('settings', tab ? { tab } : undefined)

registerPage({
  id: 'settings',
  label: 'Settings',
  icon: <Settings2 />,
  component: SettingsPage,
})
registerCommands([
  {
    id: 'settings.open',
    label: 'Settings',
    group: 'Go to',
    shortcut: '⌘,',
    keywords: ['preferences', 'options'],
    run: () => openSettings(),
  },
  {
    id: 'settings.agents',
    label: 'Agents & models',
    group: 'Settings',
    keywords: ['providers', 'claude', 'codex', 'sign in', 'login', 'models'],
    run: () => openSettings('agents'),
  },
  {
    id: 'settings.connections',
    label: 'Connections',
    group: 'Settings',
    keywords: ['pair', 'phone', 'devices', 'spaces', 'relay', 'host'],
    run: () => openSettings('connections'),
  },
  {
    id: 'settings.service',
    label: 'Service',
    group: 'Settings',
    keywords: ['daemon', 'restart', 'system prompt', 'host behavior'],
    run: () => openSettings('service'),
  },
  {
    id: 'settings.appearance',
    label: 'Appearance',
    group: 'Settings',
    keywords: ['theme', 'dark', 'light', 'font', 'language', '中文'],
    run: () => openSettings('appearance'),
  },
  {
    id: 'settings.maintenance',
    label: 'Maintenance',
    group: 'Settings',
    keywords: ['diagnostics', 'logs', 'storage'],
    run: () => openSettings('maintenance'),
  },
  {
    id: 'settings.keyboard',
    label: 'Keyboard',
    group: 'Settings',
    keywords: ['keys', 'hotkeys', 'number shortcuts'],
    run: () => openSettings('general'),
  },
])
