// Settings › Connections: this host (its name and address, the service's
// version, pairing a device, the relay, updating a service that is not this
// Mac's own), whether this Mac runs agents of its own, the spaces on this Mac
// (switch, rename, a monthly limit, remove; a new one), and the devices that
// reach it (connected and paired, each renamed, kept to a folder or not;
// unpairing all).

import { Activity, Copy, FolderPlus, Link2, Pencil, Trash2, ArrowDown } from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, failed, notify, useApp } from '@/store/app'
import type { HostView, PairingView, PairUse } from '../../../../shared/hosts'
import { Spinner, Switch } from '@/components/blocks'
import { capWords, SpaceCapDialog, useSpaceLimitsLive } from '../hosts/spaceLimits'
import { useBorrow } from '../hosts/borrow'
import { AddHostDialog } from '../hosts/dialogs'
import { NO_SPACES, refreshDevices, refreshHosts, useHosts } from '../hosts/store'
import { Actions, HostFolders, RenameSheet, Sheet } from './dialogs'
import { SBlock, SCard, Seg, SRow, SSection } from './settingsKit'

const api = () => window.aries.hosts

type Dialog =
  | { kind: 'pair' }
  | { kind: 'renameMine'; name: string }
  | { kind: 'rename'; id: string; name: string }
  | { kind: 'cap'; home: string; name: string }
  | { kind: 'remove'; id: string; name: string; folder: string }
  | { kind: 'create' }
  | { kind: 'renameDevice'; id: string; name: string }
  | { kind: 'folder'; id: string; name: string; folder: string | null }
  | { kind: 'revoke' }
  | { kind: 'addLender' }

/** `~/…` for a folder under the home folder. */
function short(path: string, home: string): string {
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** The main process's `port 6767`, in the page's language. */
const portWords = (detail: string): string => detail.replace(/\bport (\d+)/, (_m, n: string) => tf('port {}', n))

/** `pair`: opened to pair a device (the host menu's "Pair a device…"), a new value each time. */
export function ConnectionsSections({ pair }: { pair?: string }) {
  const state = useHosts((s) => s.state)
  const [local, setLocal] = useState<boolean | null>(null)
  const [prefer, setPrefer] = useState<'p2p' | 'relay' | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(pair ? { kind: 'pair' } : null)
  useEffect(() => {
    if (pair) setDialog({ kind: 'pair' })
  }, [pair])
  useEffect(() => {
    void refreshHosts()
    void refreshDevices()
    void api()
      .localService()
      .then(setLocal)
      .catch(() => setLocal(true))
    void api()
      .connectPrefer()
      .then(setPrefer)
      .catch(() => setPrefer('p2p'))
  }, [])
  const close = () => setDialog(null)
  return (
    <>
      <SSection title={t('Host')}>
        <HostCard onPair={() => setDialog({ kind: 'pair' })} />
      </SSection>
      <SSection title={t('This Mac')}>
        <SCard>
          <SRow
            title={t('Run agents on this Mac')}
            hint={t('Off: this Mac only connects to other computers, and starts no service of its own')}
          >
            <Switch
              checked={local !== false}
              disabled={local === null}
              aria-label={t('Run agents on this Mac')}
              onCheckedChange={(on) => {
                setLocal(on)
                void api().setLocalService(on)
              }}
            />
          </SRow>
          <SRow
            title={t('Away from its network, try first')}
            hint={t(
              'Reaching another computer: peer to peer goes directly when the two can punch through; the relay goes through its relay server. The other is tried after',
            )}
          >
            <Seg<'p2p' | 'relay'>
              label={t('Away from its network, try first')}
              value={prefer ?? 'p2p'}
              onChange={(value) => {
                setPrefer(value)
                void api()
                  .setConnectPrefer(value)
                  .catch(failed(t('Could not save the setting')))
              }}
              options={[
                { id: 'p2p', label: t('Peer to peer') },
                { id: 'relay', label: t('Relay') },
              ]}
            />
          </SRow>
        </SCard>
      </SSection>
      {local !== false && state && (
        <SSection title={t('Spaces')}>
          <Spaces onDialog={setDialog} />
        </SSection>
      )}
      <SSection title={t('Devices')}>
        <Devices onDialog={setDialog} />
      </SSection>
      <Lenders onDialog={setDialog} />
      {dialog?.kind === 'pair' && <PairDialog onClose={close} />}
      {dialog?.kind === 'addLender' && <AddHostDialog open initial="agents" onOpenChange={(o) => !o && close()} />}
      {dialog?.kind === 'renameMine' && (
        <RenameSheet
          title={t('Rename space')}
          current={dialog.name}
          onClose={close}
          onSave={(v) => void api().renameMySpace(v)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameSheet
          title={t('Rename host')}
          current={dialog.name}
          onClose={close}
          onSave={(v) => void api().rename(dialog.id, v)}
        />
      )}
      {dialog?.kind === 'cap' && <SpaceCapDialog home={dialog.home} name={dialog.name} onClose={close} />}
      {dialog?.kind === 'remove' && (
        <Sheet title={t('Remove space')} onOpenChange={(o) => !o && close()}>
          <p className="text-[14px] leading-5 text-muted-foreground">
            {tf(
              '“{}” leaves Aries and its service stops. Its projects and conversations stay in {}, to delete by hand or to bring back',
              dialog.name,
              dialog.folder,
            )}
          </p>
          <Actions onCancel={close}>
            <Button
              variant="destructive"
              onClick={() => {
                void api().remove(dialog.id)
                close()
              }}
            >
              <Trash2 />
              {t('Remove')}
            </Button>
          </Actions>
        </Sheet>
      )}
      {dialog?.kind === 'create' && <CreateSpaceDialog onClose={close} />}
      {dialog?.kind === 'renameDevice' && (
        <RenameSheet
          title={t('Rename device')}
          current={dialog.name}
          onClose={close}
          onSave={(v) =>
            void api()
              .renameDevice(dialog.id, v)
              .catch(failed(t('Could not save the setting')))
          }
        />
      )}
      {dialog?.kind === 'folder' && (
        <Sheet title={tf('Folder of “{}”', dialog.name)} width={560} onOpenChange={(o) => !o && close()}>
          <p className="text-[12px] leading-[19px] text-muted-foreground">
            {t(
              "The device sees and uses only this folder: its projects, conversations and files. Requests for anything outside it are refused. It keeps the device's view to the folder; an agent's own commands still run as you on this Mac.",
            )}
          </p>
          {dialog.folder && <p className="text-[12px]">{tf('Now: {}', dialog.folder)}</p>}
          <HostFolders
            confirm="Keep it to “{}”"
            onPick={(path) => {
              void api().setFolder(dialog.id, path)
              close()
            }}
          />
          {dialog.folder && (
            <div className="flex justify-end">
              <Button
                variant="secondary"
                onClick={() => {
                  void api().setFolder(dialog.id, null)
                  close()
                }}
              >
                {t('Allow all folders')}
              </Button>
            </div>
          )}
        </Sheet>
      )}
      {dialog?.kind === 'revoke' && (
        <Sheet title={t('Unpair every device')} onOpenChange={(o) => !o && close()}>
          <p className="text-[14px] leading-5 text-muted-foreground">
            {t(
              'Every phone and computer paired with this Mac, by QR code or on the LAN, must pair again. Connected ones are cut off now',
            )}
          </p>
          <Actions onCancel={close}>
            <Button
              variant="destructive"
              onClick={() => {
                void api().revokeAll()
                close()
              }}
            >
              <Trash2 />
              {t('Unpair all')}
            </Button>
          </Actions>
        </Sheet>
      )}
    </>
  )
}

/** The host connected to: its name and address, its service's version, pairing, the relay and an update. */
function HostCard({ onPair }: { onPair: () => void }) {
  const conn = useApp((s) => s.conn)
  const state = useHosts((s) => s.state)
  const current = state ? [...state.spaces, ...state.hosts].find((h) => h.current) : undefined
  const onThisMac = !state || !state.current || state.spaces.some((s) => s.id === state.current)
  const named = current && current.kind !== 'mac' ? current.name : null
  const title =
    conn.status === 'open' ? (named ?? conn.hostname) : conn.status === 'closed' ? t('Offline') : t('Connecting…')
  const hint = conn.status === 'open' ? client.url : conn.status === 'closed' ? conn.error : ''
  const [updating, setUpdating] = useState(false)
  const update = async () => {
    setUpdating(true)
    try {
      await client.request('daemon.update.request', {}, 120_000)
      notify(t('Updating the service…'))
    } catch (error) {
      failed(t('Update failed'))(error)
    } finally {
      setUpdating(false)
    }
  }
  return (
    <SCard>
      <SRow title={title} hint={hint}>
        <span
          className={cn(
            'mr-1 size-2 rounded-full',
            conn.status === 'open'
              ? 'bg-success'
              : conn.status === 'closed'
                ? 'bg-destructive'
                : 'bg-muted-foreground/50',
          )}
        />
      </SRow>
      <SRow title={t('Service version')} hint={t('The Aries service this app talks to')}>
        <span className="selectable font-mono text-[14px] text-muted-foreground">
          {conn.status === 'open' && conn.version ? conn.version : '—'}
        </span>
      </SRow>
      <SRow title={t('Pair a device')} hint={t('Reach this host from your phone through the encrypted relay')}>
        <Button size="sm" variant="outline" onClick={onPair}>
          <Link2 />
          {t('Pair…')}
        </Button>
      </SRow>
      {onThisMac && <RelayRow />}
      {/* This Mac's service comes with Aries and updates with it; another computer's updates itself. */}
      {!onThisMac && (
        <SRow title={t('Update service')} hint={t('Installs the latest service release; Aries reconnects on its own')}>
          <Button
            size="sm"
            variant="outline"
            disabled={conn.status !== 'open' || updating}
            onClick={() => void update()}
          >
            {updating ? <Spinner className="size-3.5" /> : <ArrowDown />}
            {t('Update')}
          </Button>
        </SRow>
      )}
    </SCard>
  )
}

/** The relay this Mac registers with for phones away from home: the default one, or the user's own. */
function RelayRow() {
  const [value, setValue] = useState('')
  const [saved, setSaved] = useState('')
  useEffect(() => {
    void api()
      .relay()
      .then((r) => {
        setValue(r)
        setSaved(r)
      })
  }, [])
  return (
    <SBlock>
      <div className="flex flex-col gap-0.5">
        <div className="text-[14px]">{t('Relay server')}</div>
        <div className="text-[12px] text-muted-foreground">
          {t('Enter your relay address for access away from home. Leave empty for LAN only.')}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Input
          className="h-7 min-w-0 flex-1 font-mono text-[12px]"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="relay.example.com:443"
        />
        <Button
          size="sm"
          variant="outline"
          disabled={value === saved}
          onClick={() =>
            void api()
              .setRelay(value.trim())
              .then(() => {
                setSaved(value)
                notify(t('Saved'))
              })
              .catch(failed(t('Could not save the setting')))
          }
        >
          {t('Save')}
        </Button>
      </div>
    </SBlock>
  )
}

/** The spaces on this Mac: each one's name, folder, port and whether its service runs; switch to, rename, cap, remove; a new one. */
function Spaces({ onDialog }: { onDialog: (d: Dialog) => void }) {
  const spaces = useHosts((s) => s.state?.spaces ?? NO_SPACES)
  const limits = useSpaceLimitsLive()
  const [home, setHome] = useState('')
  useEffect(() => {
    void window.aries.settings?.home().then(setHome)
  }, [])
  const detail = (h: HostView) =>
    [
      portWords(h.home ? h.detail.replace(h.home, short(h.home, home)) : h.detail),
      h.running === false ? t('Stopped') : t('Running'),
    ].join(' · ')
  const switchButton = (h: HostView) =>
    h.current ? (
      <span className="text-[12px] text-muted-foreground">{t('In use')}</span>
    ) : (
      <Button size="sm" variant="outline" onClick={() => void api().switchTo(h.id)}>
        {t('Switch')}
      </Button>
    )
  return (
    <SCard>
      {spaces.map((h) =>
        h.id === null ? (
          <SRow key="mine" title={h.named ? h.name : t('My space')} hint={detail(h)}>
            <div className="flex items-center gap-1">
              {switchButton(h)}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('Rename')}
                title={t('Rename')}
                onClick={() => onDialog({ kind: 'renameMine', name: h.name })}
              >
                <Pencil />
              </Button>
            </div>
          </SRow>
        ) : (
          <SRow key={h.id} title={h.name} hint={[detail(h), ...capWords(limits, h.home)].join(' · ')}>
            <div className="flex items-center gap-1">
              {switchButton(h)}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('Rename')}
                title={t('Rename')}
                onClick={() => onDialog({ kind: 'rename', id: h.id!, name: h.name })}
              >
                <Pencil />
              </Button>
              {h.home && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('Monthly limit')}
                  title={t('Monthly limit')}
                  onClick={() => onDialog({ kind: 'cap', home: h.home!, name: h.name })}
                >
                  <Activity />
                </Button>
              )}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('Remove space')}
                title={t('Remove space')}
                onClick={() =>
                  onDialog({ kind: 'remove', id: h.id!, name: h.name, folder: h.home ? short(h.home, home) : h.detail })
                }
              >
                <Trash2 />
              </Button>
            </div>
          </SRow>
        ),
      )}
      <SRow
        title={t('New space')}
        hint={t('Its own projects, conversations and schedules, for another person or another kind of work')}
      >
        <Button size="sm" variant="outline" onClick={() => onDialog({ kind: 'create' })}>
          <FolderPlus />
          {t('New space…')}
        </Button>
      </SRow>
    </SCard>
  )
}

/** The devices that reach this Mac through its bridge: connected now (each can be cut off), and paired (each can be forgotten). */
function Devices({ onDialog }: { onDialog: (d: Dialog) => void }) {
  const devices = useHosts((s) => s.devices)
  const connected = devices?.connections ?? []
  const paired = devices?.paired ?? []
  const renameButton = (id: string, name: string) => (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={t('Rename')}
      title={t('Rename')}
      onClick={() => onDialog({ kind: 'renameDevice', id, name })}
    >
      <Pencil />
    </Button>
  )
  const folderButton = (id: string, name: string, folder: string | null) => (
    <Button size="sm" variant="outline" onClick={() => onDialog({ kind: 'folder', id, name, folder })}>
      {folder ? t('Folder…') : t('Limit to a folder…')}
    </Button>
  )
  return (
    <SCard>
      {connected.map((c) => {
        const own = c.deviceId ? paired.find((p) => p.id === c.deviceId) : undefined
        let hint = c.relayed
          ? t('Connected now, through the relay')
          : c.p2p
            ? t('Connected now, peer to peer')
            : t('Connected now, over the LAN')
        if (c.space) hint += ` · ${c.space}`
        if (own?.folder) hint += ` · ${tf('only {}', own.folder)}`
        if (own?.use === 'agents') hint += ` · ${t('only Claude Code here')}`
        return (
          <SRow key={`c${c.conn}`} title={c.device} hint={hint}>
            <div className="flex items-center gap-1">
              {own && renameButton(own.id, own.name)}
              {own?.use === 'all' && folderButton(own.id, own.name, own.folder)}
              {own?.use === 'agents' && (
                <Button size="sm" variant="outline" onClick={() => void api().revoke(own.id)}>
                  {t('Remove')}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => void api().disconnect(c.conn)}>
                {t('Disconnect')}
              </Button>
            </div>
          </SRow>
        )
      })}
      {paired
        .filter((p) => !connected.some((c) => c.deviceId === p.id))
        .map((p) => {
          let hint = p.space ? `${t('Paired')} · ${p.space}` : t('Paired')
          if (p.folder) hint += ` · ${tf('only {}', p.folder)}`
          if (p.use === 'agents') hint += ` · ${t('only Claude Code here')}`
          return (
            <SRow
              key={`p${p.id}`}
              title={p.name || t('A pairing link not used yet')}
              hint={p.name ? hint : t('Whoever has it can use Claude Code here')}
            >
              <div className="flex items-center gap-1">
                {p.name && renameButton(p.id, p.name)}
                {p.use === 'all' && folderButton(p.id, p.name, p.folder)}
                <Button size="sm" variant="outline" onClick={() => void api().revoke(p.id)}>
                  {t('Remove')}
                </Button>
              </div>
            </SRow>
          )
        })}
      {connected.length === 0 && paired.length === 0 && (
        <SRow
          title={t('No device connected')}
          hint={t('Phones on this network find this Mac and ask to pair; you allow each one here')}
        />
      )}
      <SRow title={t('Unpair every device')} hint={t('Devices paired by QR code or on the LAN must pair again')}>
        <Button size="sm" variant="outline" onClick={() => onDialog({ kind: 'revoke' })}>
          {t('Unpair all…')}
        </Button>
      </SRow>
    </SCard>
  )
}

const NO_LENDERS: HostView[] = []

/** The computers whose Claude Code works on folders here, and those folders, each to take back. */
function Lenders({ onDialog }: { onDialog: (d: Dialog) => void }) {
  const lenders = useHosts((s) => s.state?.lenders ?? NO_LENDERS)
  const folders = useBorrow((s) => s.folders)
  return (
    <SSection title={t("Other computers' Claude, used here")}>
      <SCard>
        {lenders.map((h) => (
          <Fragment key={h.id}>
            <SRow title={h.name} hint={t('Its Claude Code works on the folders you choose here')}>
              <div className="flex items-center gap-1">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('Rename')}
                  title={t('Rename')}
                  onClick={() => onDialog({ kind: 'rename', id: h.id!, name: h.name })}
                >
                  <Pencil />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  title={t('Its conversations here leave the list too')}
                  onClick={() => void api().remove(h.id!)}
                >
                  {t('Remove')}
                </Button>
              </div>
            </SRow>
            <SRow
              title={tf('Trust “{}” fully', h.name)}
              hint={t(
                'New conversations with it start in Bypass: its commands run as you, with all your files and sign-ins, without asking. In another mode you are asked each time. Turn it off for a computer that is not yours',
              )}
            >
              <Switch
                checked={h.trusted === true}
                aria-label={tf('Trust “{}” fully', h.name)}
                onCheckedChange={(on) => void api().trust(h.id!, on)}
              />
            </SRow>
          </Fragment>
        ))}
        {folders.map((f) => (
          <SRow
            key={f.id}
            title={f.folder}
            hint={`${f.computer} · ${f.connected ? t('Connected') : t('Not connected')} · ${tf('last used {}', new Date(f.used).toLocaleString())}`}
          >
            <Button
              size="sm"
              variant="outline"
              title={t('Its conversation leaves the list too')}
              onClick={() => void window.aries.borrow.close(f.id)}
            >
              {t('Stop access')}
            </Button>
          </SRow>
        ))}
        <SRow
          title={t("Use another computer's Claude here")}
          hint={t('For a computer with no sign-in of its own: the other one thinks, the files stay here')}
        >
          <Button size="sm" variant="outline" onClick={() => onDialog({ kind: 'addLender' })}>
            <Link2 />
            {t('Pair…')}
          </Button>
        </SRow>
      </SCard>
    </SSection>
  )
}

/** The QR code a phone scans, the ways it reaches this Mac, and the link to copy. */
export function PairDialog({ onClose }: { onClose: () => void }) {
  const spaces = useHosts((s) => s.state?.spaces ?? NO_SPACES)
  const current = useHosts((s) => s.state?.current ?? null)
  const linkTick = useHosts((s) => s.linkTick)
  const space = spaces.some((s) => s.id === current) ? current : null
  const [use, setUse] = useState<PairUse>('all')
  // Making a link for the agents changes the devices, which is no reason to make it again.
  const again = use === 'all' ? linkTick : 0
  const [pairing, setPairing] = useState<PairingView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setPairing(null)
    void api()
      .pairing(space, use)
      .then((p) => live && setPairing(p))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [space, use, again])
  return (
    <Sheet title={t('Pair a device')} width={480} onOpenChange={(o) => !o && onClose()}>
      <Seg<PairUse>
        label={t('What it may use')}
        value={use}
        onChange={setUse}
        options={[
          { id: 'all', label: t('Everything on this Mac') },
          { id: 'agents', label: t('Only Claude on this Mac') },
        ]}
      />
      <p className="text-[12px] leading-[18px] text-muted-foreground">
        {use === 'agents'
          ? t(
              "Paste the link in Aries on the other computer (Add host → Borrow Claude). Claude Code then runs on this Mac, with the sign-in and the usage here, and works on that computer's folders. It cannot see the files, projects or conversations on this Mac, and its own conversations are not listed here. For one computer",
            )
          : t(
              "Scan with your phone's camera and open it in Aries. On the same Wi-Fi it connects directly; anywhere else through the encrypted relay. Both are end to end encrypted",
            )}
      </p>
      {!pairing && !error && (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      )}
      {error && <p className="text-[12px] text-destructive">{error}</p>}
      {pairing && !pairing.link && (
        <p className="text-[12px] text-warning">
          {t('Neither the LAN bridge nor the relay is available: turn on Remote relay in Settings')}
        </p>
      )}
      {pairing?.link && (
        <div className="flex flex-col items-center gap-3">
          {pairing.qrSvg && (
            <div className="rounded-xl bg-white p-2">
              <div
                className="size-[240px] [&>svg]:size-full"
                data-testid="pairing-qr"
                dangerouslySetInnerHTML={{ __html: pairing.qrSvg }}
              />
            </div>
          )}
          <div className="flex flex-wrap justify-center gap-2">
            {pairing.lanAddr && (
              <span className="rounded-full bg-success/15 px-2.5 text-[11.5px] leading-5 text-success">
                {tf('Same Wi-Fi · {}', pairing.lanAddr)}
              </span>
            )}
            {pairing.relay && (
              <span className="rounded-full bg-primary/12 px-2.5 text-[11.5px] leading-5 text-primary">
                {t('Anywhere · relay')}
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onClick={() =>
                void navigator.clipboard.writeText(pairing.link!).then(() => notify(t('Pairing link copied')))
              }
            >
              <Copy />
              {t('Copy link')}
            </Button>
          </div>
        </div>
      )}
      <Actions onCancel={onClose} />
    </Sheet>
  )
}

/** Names a new space on this Mac. */
function CreateSpaceDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('')
  const create = () => {
    if (!name.trim()) return
    void api()
      .createSpace(name.trim())
      .then((r) => (r.ok ? undefined : notify(r.error, 'error')))
    onClose()
  }
  return (
    <Sheet title={t('New space')} onOpenChange={(o) => !o && onClose()}>
      <p className="text-[12px] leading-[18px] text-muted-foreground">
        {t(
          'A space has its own projects, conversations and schedules on this Mac, for another person or another kind of work. Its agents can still open any folder here',
        )}
      </p>
      <Input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && create()}
        placeholder={t('Name, e.g. Lin')}
      />
      <Actions onCancel={onClose}>
        <Button disabled={!name.trim()} onClick={create}>
          <FolderPlus />
          {t('Create')}
        </Button>
      </Actions>
    </Sheet>
  )
}
