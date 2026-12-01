import { Archive, FolderOpen, GitBranch, MoreHorizontal, Pencil, Plus, X } from 'lucide-react'
import { useState } from 'react'
import { ResizeHandle } from '@/components/ui/resize'
import { type PanelDef, useRegistry } from '@/lib/registry'
import { togglePanel, useLayout } from '@/store/layout'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Agent, Workspace } from '@/lib/model'
import { cn, tildify } from '@/lib/utils'
import { agentsOfWorkspace, archiveAgent, draftAgent, openAgent, renameAgent, useApp } from '@/store/app'
import { AgentView, DraftAgentView } from './agent/AgentView'
import { StatusDot } from './StatusDot'
import { TabStrip, useHasTabs, useWorkspacePane } from './tabs'

function agentStatus(agent: Agent): string {
  if (agent.pending.length) return 'needs_input'
  if (agent.status === 'running' || agent.status === 'initializing') return 'running'
  if (agent.status === 'error') return 'failed'
  return agent.requiresAttention ? 'done' : ''
}

function PanelButtons({ workspace }: { workspace: Workspace }) {
  const panels = useRegistry((s) => s.panels)
  const right = useLayout((l) => l.right)
  const bottom = useLayout((l) => l.bottom)
  return (
    <div className="flex items-center gap-0.5">
      {panels.map((p) => (
        <PanelButton key={p.id} panel={p} workspace={workspace} open={p.id === (p.placement === 'right' ? right : bottom)} />
      ))}
    </div>
  )
}

/** What feature modules put in the header (`registerHeaderItem`). */
function HeaderItems({ workspace, slot }: { workspace: Workspace; slot: 'branch' | 'actions' }) {
  const items = useRegistry((s) => s.headerItems).filter((h) => h.slot === slot)
  return items.map(({ id, component: Item }) => <Item key={id} workspace={workspace} />)
}

function Tab({ agent, active }: { agent: Agent; active: boolean }) {
  const [renaming, setRenaming] = useState(false)
  return (
    <div
      className={cn(
        'no-drag group relative flex h-8 max-w-56 min-w-0 items-center gap-1.5 rounded-md pr-1 pl-2.5 text-[13px]',
        active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      <StatusDot status={agentStatus(agent)} />
      <button type="button" className="min-w-0 truncate" onClick={() => openAgent(agent.id)} onDoubleClick={() => setRenaming(true)}>
        {agent.title}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" className="size-5 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100">
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => archiveAgent(agent.id)}>
            <Archive />
            Archive
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PromptDialog
        open={renaming}
        onOpenChange={setRenaming}
        title="Rename conversation"
        initial={agent.title}
        onSubmit={(name) => renameAgent(agent.id, name)}
      />
    </div>
  )
}

function PanelButton({ panel, workspace, open }: { panel: PanelDef; workspace: Workspace; open: boolean }) {
  const Badge = panel.badge
  return (
    <Button variant="ghost"
      size="sm"
      className={cn('no-drag gap-1.5 px-2 text-muted-foreground', open && 'bg-accent text-foreground')}
      title={panel.shortcut ? `${panel.label} (${panel.shortcut})` : panel.label}
      onClick={() => togglePanel(panel.id, panel.placement)}
    >
      {panel.icon}
      {Badge && <Badge workspace={workspace} />}
    </Button>
  )
}

/** The open bottom and right panels around the conversation. */
function Panels({ workspace, children }: { workspace: Workspace; children: React.ReactNode }) {
  const panels = useRegistry((s) => s.panels)
  const layout = useLayout()
  const right = panels.find((p) => p.id === layout.right && p.placement === 'right')
  const bottom = panels.find((p) => p.id === layout.bottom && p.placement === 'bottom')
  const Right = right?.component
  const Bottom = bottom?.component
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {children}
        {Bottom && (
          <div className="relative shrink-0 border-t" style={{ height: layout.bottomHeight }}>
            <ResizeHandle
              axis="y"
              invert
              size={layout.bottomHeight}
              min={120}
              max={Math.max(160, window.innerHeight - 220)}
              onResize={(bottomHeight) => useLayout.setState({ bottomHeight })}
              className="-top-0.5"
            />
            <Bottom workspace={workspace} />
          </div>
        )}
      </div>
      {Right && (
        <div className="relative shrink-0 border-l bg-background" style={{ width: layout.rightWidth }}>
          <ResizeHandle
            axis="x"
            invert
            size={layout.rightWidth}
            min={300}
            max={Math.max(320, window.innerWidth - 640)}
            onResize={(rightWidth) => useLayout.setState({ rightWidth })}
            className="-left-0.5"
          />
          <Right workspace={workspace} />
        </div>
      )}
    </div>
  )
}

export function WorkspaceView({ workspaceId, agentId }: { workspaceId: string; agentId?: string }) {
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const allAgents = useApp((s) => s.agents)
  const drafting = useApp((s) => s.drafting === workspaceId)
  const agents = agentsOfWorkspace(allAgents, workspaceId)
  const agent = agentId ? allAgents[agentId] : undefined
  const hasBranchItem = useRegistry((s) => s.headerItems.some((h) => h.slot === 'branch'))
  // A file or a diff, as tabs beside the conversation (`features/tabs`).
  const pane = useWorkspacePane(workspace)
  const hasTabs = useHasTabs(workspace)

  if (!workspace) return null
  const title = workspace.name || workspace.branch || workspace.projectName

  return (
    <div className="flex h-full min-w-0 flex-col">
      <header className="drag flex h-12 shrink-0 items-center gap-2 border-b pr-3 pl-[calc(var(--titlebar-inset,0px)+0.75rem)]">
        <div className="flex min-w-0 shrink-0 items-center gap-2 pr-2">
          <span className="max-w-60 truncate text-[13.5px] font-semibold">{title}</span>
          {hasBranchItem ? (
            <HeaderItems workspace={workspace} slot="branch" />
          ) : workspace.branch && (
            <span className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              <GitBranch className="size-3" />
              <span className="max-w-40 truncate">{workspace.branch}</span>
            </span>
          )}
        </div>
        <div className="scroll-thin flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {agents.map((a) => (
            <Tab key={a.id} agent={a} active={!drafting && a.id === agentId} />
          ))}
          {drafting && agents.length > 0 && (
            <div className="no-drag flex h-8 items-center gap-1.5 rounded-md bg-accent pr-1 pl-2.5 text-[13px]">
              New conversation
              <Button variant="ghost" size="icon-xs" className="size-5" onClick={() => agents[0] && openAgent(agents[agents.length - 1].id)}>
                <X className="size-3.5" />
              </Button>
            </div>
          )}
          <Button variant="ghost" size="icon-xs" className="no-drag text-muted-foreground" title="New conversation (⌘T)" onClick={() => draftAgent(workspaceId)}>
            <Plus className="size-4" />
          </Button>
        </div>
        <HeaderItems workspace={workspace} slot="actions" />
        <PanelButtons workspace={workspace} />
        <Button variant="ghost"
          size="icon"
          className="no-drag text-muted-foreground"
          title={tildify(workspace.directory)}
          onClick={() => void window.sophon.revealPath(workspace.directory)}
        >
          <FolderOpen />
        </Button>
      </header>
      <Panels workspace={workspace}>
        {hasTabs && <TabStrip workspace={workspace} agentId={agentId} drafting={drafting} />}
        {pane ?? (drafting || !agent ? <DraftAgentView workspaceId={workspaceId} /> : <AgentView key={agent.id} agent={agent} />)}
      </Panels>
    </div>
  )
}
