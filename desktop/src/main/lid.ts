// The Mac awake with its lid closed (the `lidAwake` setting): `off`,
// `power` (only while it is plugged in) or `always`; and, as `lidWhen`
// says, only while its agents run or the whole time (reachable from the
// phone). The window decides the second: `running` is sent true then.
//
// A Mac sleeps when its lid closes whatever an app asks; only
// `pmset disablesleep` keeps it going, and that is root's to set. So,
// once, with the user's admin password, a sudoers rule lets this user run
// exactly `pmset -a disablesleep 1` and `… 0`, nothing else.
//
// Sleep is given back as soon as it is not wanted: the agents done (when
// only then), the Mac on battery under `power`, the app quitting; a closed
// Mac then sleeps at once. A mark kept while sleep is held off gives it
// back at the next launch after a crash.

import { execFile } from 'node:child_process'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { app, ipcMain, powerMonitor } from 'electron'
import { dataDir } from './bridge/files'
import { t } from './i18n'

export type LidMode = 'off' | 'power' | 'always'

const PMSET = '/usr/bin/pmset'
const RULE = '/etc/sudoers.d/aries-lid'

/** Whether sleep should be held off now: the window wanting it (agents at work, or always), and power as the mode asks. */
export function lidWanted(mode: LidMode, busy: boolean, onBattery: boolean): boolean {
  if (!busy || mode === 'off') return false
  return mode === 'always' || !onBattery
}

/** The sudoers rule: `user` may run the two commands, as root, without a password; nothing more. */
export function sudoersRule(user: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(user)) throw new Error('Unexpected user name')
  return `# Aries: keep the Mac awake with its lid closed (Settings → General → Power).\n${user} ALL=(root) NOPASSWD: ${PMSET} -a disablesleep 1, ${PMSET} -a disablesleep 0\n`
}

/** The shell an admin prompt runs to put the rule (staged at `staged`) in place: checked by visudo first, owned by root, 0440. */
export function installScript(staged: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return [
    `/usr/sbin/visudo -cf ${q(staged)}`,
    `/usr/bin/install -m 0440 -o root -g wheel ${q(staged)} ${RULE}`,
    `/bin/rm -f ${q(staged)}`,
  ].join(' && ')
}

const run = (file: string, args: string[]): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) =>
    execFile(file, args, { timeout: 15_000 }, (error, stdout) => resolve({ ok: !error, out: String(stdout) })),
  )

/** In the e2e tests nothing is run: what would be, kept for them to read. */
const e2e = !!process.env.ARIES_E2E
const tested = { held: false, ready: false }

/** Whether the rule is in place: `sudo -n -l` lists the command for this user without asking. */
async function ready(): Promise<boolean> {
  if (e2e) return tested.ready
  if (!existsSync(RULE)) return false
  return (await run('/usr/bin/sudo', ['-n', '-l', PMSET, '-a', 'disablesleep', '1'])).ok
}

/** Asks for the admin password once (the system's own prompt) and puts the rule in place. */
async function install(): Promise<boolean> {
  if (e2e) return (tested.ready = true)
  if (await ready()) return true
  const staged = join(app.getPath('temp'), `aries-lid-${process.pid}`)
  writeFileSync(staged, sudoersRule(userInfo().username), { mode: 0o600 })
  const prompt = t('Aries wants to keep this Mac awake with its lid closed.')
  const apple = `do shell script ${JSON.stringify(installScript(staged))} with administrator privileges with prompt ${JSON.stringify(prompt)}`
  const done = await run('/usr/bin/osascript', ['-e', apple])
  rmSync(staged, { force: true })
  return done.ok && (await ready())
}

const mark = (): string => join(dataDir(), 'lid-awake')

async function setSleepDisabled(disabled: boolean): Promise<boolean> {
  if (e2e) {
    tested.held = disabled
    return true
  }
  const done = await run('/usr/bin/sudo', ['-n', PMSET, '-a', 'disablesleep', disabled ? '1' : '0'])
  return done.ok
}

/** Whether the lid is closed now. */
async function closed(): Promise<boolean> {
  if (e2e) return false
  const { out } = await run('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '4'])
  return /"AppleClamshellState" = Yes/.test(out)
}

let held = false
let mode: LidMode = 'off'
let busy = false
let changing: Promise<void> = Promise.resolve()

/** Holds sleep off or gives it back, as the setting, the agents and the power now ask. */
function apply(): void {
  changing = changing.then(async () => {
    const want = lidWanted(mode, busy, powerMonitor.isOnBatteryPower())
    if (want === held) return
    if (want && !(await ready())) return
    if (!(await setSleepDisabled(want))) return
    held = want
    if (want) writeFileSync(mark(), String(process.pid))
    else {
      rmSync(mark(), { force: true })
      // Closed, it sleeps now, as it would have when it was closed.
      if (await closed()) await run(PMSET, ['sleepnow'])
    }
  })
}

export function setUpLid(): void {
  // Held off when the app last went away without giving it back: given back.
  if (existsSync(mark()) && !e2e) {
    void setSleepDisabled(false).then((ok) => ok && rmSync(mark(), { force: true }))
  }
  ipcMain.on('app:lidAwake', (_event, value: unknown, running: unknown) => {
    mode = value === 'power' || value === 'always' ? value : 'off'
    busy = running === true
    apply()
  })
  // Turned on: the rule put in place first (the admin prompt), else it stays off.
  ipcMain.handle('app:lidSetup', () => install())
  ipcMain.handle('app:lidReady', () => ready())
  powerMonitor.on('on-battery', apply)
  powerMonitor.on('on-ac', apply)
  app.on('will-quit', () => {
    if (!held) return
    held = false
    rmSync(mark(), { force: true })
    if (!e2e) execFile('/usr/bin/sudo', ['-n', PMSET, '-a', 'disablesleep', '0'], () => {})
  })
  // For the e2e tests: whether sleep is held off now, and whether the rule is in place.
  if (e2e) (globalThis as Record<string, unknown>).ariesLid = () => ({ ...tested })
}
