// Devices & hosts: pairing a phone with this Mac (its QR code), the devices
// that reach it, the spaces on it, and the computers this app connects to.

import {
  Activity,
  Cable,
  Check,
  Copy,
  Folder,
  FolderPlus,
  Globe,
  Laptop,
  Link2,
  MoreHorizontal,
  Pencil,
  Plus,
  Server,
  Smartphone,
  Trash2,
  Wifi,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn, tildify } from '@/lib/utils'
import { notify } from '@/store/app'
import type { ConnectionView, DeviceView, HostView, PairingView } from '../../../../shared/hosts'
import { AddHostDialog, ConfirmDialog, Segmented } from './dialogs'
import { NO_SPACES, refreshDevices, refreshHosts, useHosts } from './store'
import { Input } from '@/components/ui/input'
import { t } from '@/i18n'
import { capWords, SpaceCapDialog, useSpaceLimitsLive } from './spaceLimits'

const api = () => window.sophon.hosts

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-9">
      <div className="mb-2.5 flex items-end justify-between px-1">
        <h2 className="text-[13px] font-semibold text-foreground/85">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

const Card = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn('overflow-hidden rounded-xl border bg-card', className)}>{children}</div>
)

function Row({ icon, title, detail, children, dot }: { icon: ReactNode; title: ReactNode; detail?: ReactNode; children?: ReactNode; dot?: boolean }) {
  return (
    <div className="flex min-h-[60px] items-center gap-3.5 border-b px-4 py-2.5 last:border-b-0">
      <div className="relative flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground [&_svg]:size-[17px]">
        {icon}
        {dot && <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card bg-success" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px]">{title}</div>
        {detail && <div className="mt-0.5 truncate text-[12px] text-muted-foreground">{detail}</div>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-1.5">{children}</div>}
    </div>
  )
}

function Badge({ icon, children, tone = 'muted' }: { icon: ReactNode; children: ReactNode; tone?: 'muted' | 'success' | 'accent' }) {
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium [&_svg]:size-3.5',
        tone === 'success' && 'bg-success/12 text-success',
        tone === 'accent' && 'bg-primary/10 text-primary',
        tone === 'muted' && 'bg-secondary text-muted-foreground',
      )}
    >
      {icon}
      {children}
    </span>
  )
}

// ------------------------------------------------------------ pair a phone

function PairPhone() {
  const spaces = useHosts((s) => s.state?.spaces ?? NO_SPACES)
  const linkTick = useHosts((s) => s.linkTick)
  const [space, setSpace] = useState<string | null>(null)
  const [pairing, setPairing] = useState<PairingView | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    let live = true
    void api()
      .pairing(space)
      .then((p) => live && setPairing(p))
    return () => {
      live = false
    }
  }, [space, linkTick])
  const copy = () => {
    if (!pairing?.link) return
    void navigator.clipboard.writeText(pairing.link)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }
  return (
    <Card className="flex gap-7 p-6">
      <div className="flex size-[188px] shrink-0 items-center justify-center rounded-2xl border bg-white p-2.5 shadow-xs">
        {pairing?.qrSvg ? (
          <div className="size-full [&>svg]:size-full" data-testid="pairing-qr" dangerouslySetInnerHTML={{ __html: pairing.qrSvg }} />
        ) : (
          <span className="text-center text-[12px] text-neutral-500">{pairing ? 'Not available' : ''}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <h3 className="font-serif text-[19px] leading-6 tracking-[-0.01em]">Pair your phone</h3>
        <p className="mt-2 text-[13px] leading-[19px] text-muted-foreground">
          Scan with your iPhone's camera and open it in Sophon. On the same Wi‑Fi it connects directly; anywhere else through the encrypted relay. Both
          are end to end encrypted.
        </p>
        <div className="mt-3.5 flex flex-wrap gap-1.5">
          {pairing?.lanAddr && (
            <Badge icon={<Wifi />} tone="success">
              Same Wi‑Fi · {pairing.lanAddr}
            </Badge>
          )}
          {pairing?.relay ? (
            <Badge icon={<Globe />} tone="accent">
              Anywhere · {pairing.relay}
            </Badge>
          ) : (
            pairing && <Badge icon={<Globe />}>LAN only: no relay set</Badge>
          )}
        </div>
        {spaces.length > 1 && (
          <div className="mt-4 flex items-center gap-2.5">
            <span className="text-[12px] text-muted-foreground">Into</span>
            <Segmented value={space} options={spaces.map((s) => ({ value: s.id, label: s.name }))} onChange={setSpace} />
          </div>
        )}
        <div className="mt-auto flex gap-2 pt-4">
          <Button variant="outline" size="sm" onClick={copy} disabled={!pairing?.link}>
            {copied ? <Check /> : <Copy />}
            {copied ? 'Copied' : 'Copy pairing link'}
          </Button>
        </div>
      </div>
    </Card>
  )
}

// ----------------------------------------------------------------- devices

function connectionDetail(c: ConnectionView, folder: string | null): string {
  const how = c.relayed ? 'Connected now, through the relay' : 'Connected now, over the LAN'
  return [how, c.space, folder && `only ${tildify(folder)}`].filter(Boolean).join(' · ')
}

function Devices() {
  const devices = useHosts((s) => s.devices)
  const [unpairAll, setUnpairAll] = useState(false)
  if (!devices) return null
  const { connections, paired } = devices
  const own = (c: ConnectionView): DeviceView | undefined => paired.find((p) => p.id === c.deviceId)
  const idle = paired.filter((p) => !connections.some((c) => c.deviceId === p.id))
  const limit = async (d: DeviceView) => {
    const folder = await window.sophon.pickFolder()
    if (folder) await api().setFolder(d.id, folder)
  }
  const folderMenu = (d: DeviceView) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-xs" variant="ghost" className="text-muted-foreground" title="More">
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => void limit(d)}>
          <Folder />
          {d.folder ? 'Change folder…' : 'Limit to a folder…'}
        </DropdownMenuItem>
        {d.folder && (
          <DropdownMenuItem onSelect={() => void api().setFolder(d.id, null)}>
            <FolderPlus />
            Allow all of this Mac
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => void api().revoke(d.id)}>
          <Trash2 />
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return (
    <>
      <Card>
        {connections.map((c) => {
          const d = own(c)
          return (
            <Row key={c.conn} icon={<Smartphone />} dot title={c.device} detail={connectionDetail(c, d?.folder ?? null)}>
              <Button size="sm" variant="outline" onClick={() => void api().disconnect(c.conn)}>
                Disconnect
              </Button>
              {d && folderMenu(d)}
            </Row>
          )
        })}
        {idle.map((d) => (
          <Row
            key={d.id}
            icon={<Smartphone />}
            title={d.name}
            detail={['Paired', d.space, d.folder && `only ${tildify(d.folder)}`].filter(Boolean).join(' · ')}
          >
            {folderMenu(d)}
          </Row>
        ))}
        {connections.length === 0 && idle.length === 0 && (
          <div className="px-4 py-5 text-center">
            <div className="text-[13px]">No device connected</div>
            <div className="mt-1 text-[12px] text-muted-foreground">Phones on this network find this Mac and ask to pair; you allow each one here.</div>
          </div>
        )}
        <div className="flex items-center justify-between gap-4 border-t bg-secondary/30 px-4 py-3">
          <div className="min-w-0">
            <div className="text-[12.5px]">Unpair every device</div>
            <div className="text-[11.5px] text-muted-foreground">Devices paired by QR code or on the LAN must pair again.</div>
          </div>
          <Button size="sm" variant="outline" onClick={() => setUnpairAll(true)}>
            Unpair all…
          </Button>
        </div>
      </Card>
      <ConfirmDialog
        open={unpairAll}
        onOpenChange={setUnpairAll}
        title="Unpair every device?"
        description="Every phone and computer paired with this Mac is cut off, and the QR code changes. Each must pair again."
        confirm="Unpair all"
        onConfirm={() => {
          void api().revokeAll()
          notify('Every device must pair again')
        }}
      />
    </>
  )
}

// ------------------------------------------------------- spaces and hosts

function HostRow({ host, onRename, onRemove, onCap }: { host: HostView; onRename: () => void; onRemove?: () => void; onCap?: () => void }) {
  const limits = useSpaceLimitsLive()
  const icon = host.kind === 'mac' ? <Laptop /> : host.kind === 'space' ? <Folder /> : host.kind === 'paired' ? <Link2 /> : <Server />
  const detail =
    host.kind === 'space' ? [host.detail, host.running ? 'Running' : 'Stopped', ...capWords(limits, host.home)].join(' · ') : host.detail
  return (
    <Row icon={icon} title={host.name} detail={detail}>
      {host.current ? (
        <span className="inline-flex h-7 items-center gap-1 px-2 text-[12.5px] text-success">
          <Check className="size-3.5" />
          In use
        </span>
      ) : (
        <Button size="sm" variant="outline" onClick={() => void api().switchTo(host.id)}>
          Switch
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-xs" variant="ghost" className="text-muted-foreground" title="More">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onRename}>
            <Pencil />
            Rename…
          </DropdownMenuItem>
          {onCap && (
            <DropdownMenuItem onSelect={onCap}>
              <Activity />
              {t('Monthly limit')}
            </DropdownMenuItem>
          )}
          {onRemove && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={onRemove}>
                <Trash2 />
                {host.kind === 'space' ? 'Remove space…' : 'Remove'}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </Row>
  )
}

function Hosts() {
  const state = useHosts((s) => s.state)
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<HostView | null>(null)
  const [removing, setRemoving] = useState<HostView | null>(null)
  const [creating, setCreating] = useState(false)
  const [capping, setCapping] = useState<HostView | null>(null)
  if (!state) return null
  const remove = (h: HostView) => (h.kind === 'space' ? setRemoving(h) : void api().remove(h.id!))
  return (
    <>
      <Section
        title="This Mac"
        action={
          <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setCreating(true)}>
            <FolderPlus />
            New space…
          </Button>
        }
      >
        <Card>
          {state.spaces.map((h) => (
            <HostRow
              key={h.id ?? 'mac'}
              host={h}
              onRename={() => setRenaming(h)}
              onRemove={h.id ? () => remove(h) : undefined}
              onCap={h.kind === 'space' && h.home ? () => setCapping(h) : undefined}
            />
          ))}
        </Card>
        <p className="mt-2 px-1 text-[11.5px] leading-[16px] text-muted-foreground">
          A space has its own projects, conversations and schedules on this Mac, for another person or another kind of work.
        </p>
      </Section>

      <Section
        title="Other computers"
        action={
          <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setAdding(true)}>
            <Plus />
            Connect to a computer…
          </Button>
        }
      >
        <Card>
          {state.hosts.map((h) => (
            <HostRow key={h.id} host={h} onRename={() => setRenaming(h)} onRemove={() => remove(h)} />
          ))}
          {state.hosts.length === 0 && (
            <div className="flex items-center gap-3 px-4 py-4">
              <Cable className="size-4 text-muted-foreground" />
              <span className="text-[12.5px] text-muted-foreground">Work with the agents of another Mac: pair with it, or add its address.</span>
            </div>
          )}
        </Card>
        {state.error && <p className="mt-2 px-1 text-[12px] text-destructive">{state.error}</p>}
      </Section>

      <AddHostDialog open={adding} onOpenChange={setAdding} />
      {capping?.home && <SpaceCapDialog home={capping.home} name={capping.name} onClose={() => setCapping(null)} />}
      <PromptDialog
        open={creating}
        onOpenChange={setCreating}
        title="New space"
        initial=""
        confirm="Create"
        onSubmit={(name) => {
          notify(`Creating “${name}”…`)
          void api()
            .createSpace(name)
            .then((r) => !r.ok && notify(`Cannot create the space: ${r.error}`, 'error'))
        }}
      />
      <PromptDialog
        open={!!renaming}
        onOpenChange={(o) => !o && setRenaming(null)}
        title={renaming?.kind === 'mac' ? 'Rename my space' : 'Rename'}
        initial={renaming?.name ?? ''}
        onSubmit={(name) => {
          if (!renaming) return
          void (renaming.id ? api().rename(renaming.id, name) : api().renameMySpace(name))
        }}
      />
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove “${removing?.name}”?`}
        description={`Its service stops. Its folder, with its conversations, stays (${removing?.detail.split(' · ')[0] ?? ''}).`}
        confirm="Remove space"
        onConfirm={() => removing?.id && void api().remove(removing.id)}
      />
    </>
  )
}

// ------------------------------------------------------------------ relay

function Relay() {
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
  const save = () => {
    void api()
      .setRelay(value)
      .then(() => {
        setSaved(value.trim())
        useHosts.setState((s) => ({ linkTick: s.linkTick + 1 }))
        notify(value.trim() ? 'Relay saved. Pair phones again to reach this Mac through it' : 'Relay off: phones reach this Mac on the LAN only')
      })
  }
  return (
    <Card className="px-4 py-4">
      <div className="text-[13.5px]">Relay server</div>
      <div className="mt-0.5 text-[12px] text-muted-foreground">Your relay's address, for phones away from home. Leave empty for LAN only.</div>
      <div className="mt-3 flex gap-2">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && value.trim() !== saved && save()}
          placeholder="relay.example.com:443"
          className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-3 font-mono text-[12.5px] outline-none focus:ring-2 focus:ring-ring/30"
        />
        <Button size="sm" variant="outline" className="h-8" disabled={value.trim() === saved} onClick={save}>
          Save
        </Button>
      </div>
    </Card>
  )
}

// ------------------------------------------------------------------- page

export function HostsPage() {
  const state = useHosts((s) => s.state)
  const remote = state && state.current !== null && !state.spaces.some((s) => s.id === state.current)
  useEffect(() => {
    void refreshHosts()
    void refreshDevices()
  }, [])
  return (
    <div className="scroll-thin h-full overflow-y-auto" data-testid="hosts-page">
      <div className="drag h-12" />
      <div className="mx-auto max-w-[720px] px-8 pb-16">
        <h1 className="font-serif text-[26px] leading-8 tracking-[-0.015em]">Devices & hosts</h1>
        <p className="mt-1.5 text-[13px] text-muted-foreground">
          Your phone reaches this Mac's agents from anywhere; this app can work on another computer's.
        </p>

        {remote ? (
          <Card className="mt-7 px-4 py-3.5 text-[12.5px] text-muted-foreground">
            Connected to another computer. Pairing a phone, its devices and the relay are this Mac's: switch back to This Mac to see them.
          </Card>
        ) : (
          <>
            <Section title="Phone">
              <PairPhone />
            </Section>
            <Section title="Devices">
              <Devices />
            </Section>
          </>
        )}
        <Hosts />
        {!remote && (
          <Section title="Away from home">
            <Relay />
          </Section>
        )}
      </div>
    </div>
  )
}
