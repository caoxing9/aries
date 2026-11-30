import { Archive, FolderOpen, GitBranch, MoreHorizontal, Pencil, Plus, X } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/dialog'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import type { Agent } from '@/lib/model'
import { cn, tildify } from '@/lib/utils'
import { agentsOfWorkspace, archiveAgent, draftAgent, openAgent, renameAgent, useApp } from '@/store/app'
import { AgentView, DraftAgentView } from './agent/AgentView'
import { StatusDot } from './StatusDot'

function agentStatus(agent: Agent): string {
  if (agent.pending.length) return 'needs_input'
  if (agent.status === 'running' || agent.status === 'initializing') return 'running'
  if (agent.status === 'error') return 'failed'
  return agent.requiresAttention ? 'done' : ''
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
      <Menu>
        <MenuTrigger asChild>
          <Button size="icon-sm" className="size-5 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100">
            <MoreHorizontal className="size-3.5" />
          </Button>
        </MenuTrigger>
        <MenuContent align="start">
          <MenuItem onSelect={() => setRenaming(true)}>
            <Pencil />
            Rename
          </MenuItem>
          <MenuSeparator />
          <MenuItem destructive onSelect={() => archiveAgent(agent.id)}>
            <Archive />
            Archive
          </MenuItem>
        </MenuContent>
      </Menu>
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

export function WorkspaceView({ workspaceId, agentId }: { workspaceId: string; agentId?: string }) {
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const allAgents = useApp((s) => s.agents)
  const drafting = useApp((s) => s.drafting === workspaceId)
  const agents = agentsOfWorkspace(allAgents, workspaceId)
  const agent = agentId ? allAgents[agentId] : undefined

  if (!workspace) return null
  const title = workspace.name || workspace.branch || workspace.projectName

  return (
    <div className="flex h-full min-w-0 flex-col">
      <header className="drag flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <div className="flex min-w-0 shrink-0 items-center gap-2 pr-2">
          <span className="max-w-60 truncate text-[13.5px] font-semibold">{title}</span>
          {workspace.branch && (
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
              <Button size="icon-sm" className="size-5" onClick={() => agents[0] && openAgent(agents[agents.length - 1].id)}>
                <X className="size-3.5" />
              </Button>
            </div>
          )}
          <Button size="icon-sm" className="no-drag text-muted-foreground" title="New conversation (⌘T)" onClick={() => draftAgent(workspaceId)}>
            <Plus className="size-4" />
          </Button>
        </div>
        <Button
          size="icon"
          className="no-drag text-muted-foreground"
          title={tildify(workspace.directory)}
          onClick={() => void window.sophon.revealPath(workspace.directory)}
        >
          <FolderOpen />
        </Button>
      </header>
      {drafting || !agent ? <DraftAgentView workspaceId={workspaceId} /> : <AgentView key={agent.id} agent={agent} />}
    </div>
  )
}
