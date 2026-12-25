import {
  Activity,
  AppWindow,
  Archive,
  CalendarClock,
  Download,
  GitPullRequest,
  Layers,
  ListTodo,
  Search as SearchIcon,
  Settings2,
  Workflow,
} from 'lucide-react'
import { lazy, Suspense } from 'react'
import { registerCommands, registerPage } from '@/lib/registry'
import { showPage } from '@/store/app'
import { useTodos } from '../todos/store'
import { OrchestrationOverlays } from '../orchestration'
import { openImportProjects, useDialog } from './dialogStore'
import './look'
import { Palette } from './Palette'
import { openNewAutomation } from './scheduleStore'
import './shortcuts'
import { openAddProject, usePages } from './store'

export { useShortcuts } from './shortcuts'
export { ProjectMenu } from './projectActions'
export { ImportLink } from './importActions'
export { openAddProject } from './store'
export { openChooseFolder, openImportProjects, openUpdate } from './dialogStore'

const SearchPage = lazy(() => import('./Search').then((m) => ({ default: m.SearchPage })))
const ArchivePage = lazy(() => import('./History').then((m) => ({ default: m.ArchivePage })))
const ImportPage = lazy(() => import('./Import').then((m) => ({ default: m.ImportPage })))
const SchedulesPage = lazy(() => import('./Schedules').then((m) => ({ default: m.SchedulesPage })))
const ArtifactsPage = lazy(() => import('./Artifacts').then((m) => ({ default: m.ArtifactsPage })))
const TodosPage = lazy(() => import('./Todos').then((m) => ({ default: m.TodosPage })))
const PluginsPage = lazy(() => import('./Plugins').then((m) => ({ default: m.PluginsPage })))
const IntegrationsPage = lazy(() => import('./Plugins').then((m) => ({ default: m.IntegrationsPage })))
const SettingsPage = lazy(() => import('./Settings').then((m) => ({ default: m.SettingsPage })))
const UsagePage = lazy(() => import('./Usage').then((m) => ({ default: m.UsagePage })))
const InboxPage = lazy(() => import('./Inbox').then((m) => ({ default: m.InboxPage })))
const PullRequestPage = lazy(() => import('./Inbox').then((m) => ({ default: m.PullRequestPage })))

const LazyProjectDialogs = lazy(() => import('./Projects').then((m) => ({ default: m.ProjectDialogs })))
const LazyPageDialogs = lazy(() => import('./dialogs').then((m) => ({ default: m.PageDialogs })))

const openSettings = (tab?: string): void => showPage('settings', tab ? { tab } : undefined)

registerPage({ id: 'search', label: 'Search', icon: <SearchIcon />, component: SearchPage, sidebarOrder: 10 })
registerPage({ id: 'history', label: 'Archive', icon: <Archive />, component: ArchivePage, sidebarOrder: 20 })
registerPage({ id: 'import', label: 'Import', icon: <Download />, component: ImportPage })
registerPage({
  id: 'schedules',
  label: 'Automations',
  icon: <CalendarClock />,
  component: SchedulesPage,
  sidebarOrder: 30,
})
registerPage({
  id: 'artifacts',
  label: 'Artifacts',
  icon: <AppWindow />,
  component: ArtifactsPage,
  sidebarOrder: 40,
})
registerPage({ id: 'todos', label: 'Todos', icon: <ListTodo />, component: TodosPage, sidebarOrder: 5 })
registerPage({ id: 'plugins', label: 'Plugins', icon: <Layers />, component: PluginsPage, sidebarOrder: 40 })
registerPage({ id: 'integrations', label: 'Integrations', icon: <Workflow />, component: IntegrationsPage })
registerPage({ id: 'settings', label: 'Settings', icon: <Settings2 />, component: SettingsPage })
registerPage({ id: 'usage', label: 'Usage', icon: <Activity />, component: UsagePage })
registerPage({ id: 'inbox', label: 'Pull requests', icon: <GitPullRequest />, component: InboxPage })
registerPage({ id: 'pull-request', label: 'Pull request', icon: <GitPullRequest />, component: PullRequestPage })

registerCommands([
  {
    id: 'page.search',
    label: 'Search',
    group: 'Go to',
    keywords: ['find', 'workspaces', 'conversations'],
    run: () => showPage('search'),
  },
  {
    id: 'page.history',
    label: 'Archive',
    group: 'Go to',
    keywords: ['history', 'sessions', 'archived', 'restore', 'delete'],
    run: () => showPage('history'),
  },
  {
    id: 'page.import',
    label: 'Import sessions',
    group: 'Go to',
    keywords: ['claude', 'codex', 'antigravity', 'resume'],
    run: () => showPage('import'),
  },
  {
    id: 'page.import-projects',
    label: 'Import projects',
    group: 'Actions',
    keywords: ['claude', 'codex', 'antigravity', 'resume'],
    run: openImportProjects,
  },
  {
    id: 'page.schedules',
    label: 'Automations',
    group: 'Go to',
    keywords: ['schedules', 'cron', 'recurring'],
    run: () => showPage('schedules'),
  },
  {
    id: 'schedule.new',
    label: 'New automation',
    group: 'Automations',
    keywords: ['schedule', 'cron'],
    run: openNewAutomation,
  },
  {
    id: 'page.artifacts',
    label: 'Artifacts',
    group: 'Go to',
    keywords: ['artifacts', 'files', 'pages', 'pictures', 'made', '产物'],
    run: () => showPage('artifacts'),
  },
  {
    id: 'page.todos',
    label: 'Todos',
    group: 'Navigation',
    when: () => useTodos.getState().enabled,
    run: () => showPage('todos'),
  },
  {
    id: 'page.plugins',
    label: 'Plugins',
    group: 'Go to',
    keywords: ['extensions', 'add-ons'],
    run: () => showPage('plugins'),
  },
  {
    id: 'page.integrations',
    label: 'Integrations',
    group: 'Go to',
    keywords: ['accounts', 'connect', 'github', 'slack'],
    run: () => showPage('integrations'),
  },
  {
    id: 'page.usage',
    label: 'Usage',
    group: 'Go to',
    keywords: ['limits', 'quota', 'plan', 'cost'],
    run: () => showPage('usage'),
  },
  {
    id: 'page.inbox',
    label: 'Pull requests',
    group: 'Go to',
    keywords: ['github', 'pr', 'inbox', 'review'],
    run: () => showPage('inbox'),
  },
  {
    id: 'project.add',
    label: 'Add project…',
    group: 'Projects',
    shortcut: '⇧⌘O',
    keywords: ['folder', 'open'],
    run: () => openAddProject('open'),
  },
  {
    id: 'project.create',
    label: 'New project folder…',
    group: 'Projects',
    keywords: ['folder', 'create'],
    run: () => openAddProject('create'),
  },
  {
    id: 'settings.open',
    label: 'Settings',
    group: 'Go to',
    shortcut: '⌘,',
    keywords: ['preferences', 'options'],
    run: () => openSettings(),
  },
  {
    id: 'settings.chat',
    label: 'Chat',
    group: 'Settings',
    keywords: ['composer', 'tool calls', 'default model', 'system prompt', 'text generation'],
    run: () => openSettings('chat'),
  },
  {
    id: 'settings.providers',
    label: 'Providers',
    group: 'Settings',
    keywords: ['agents', 'claude', 'codex', 'sign in', 'login', 'models', 'routing'],
    run: () => openSettings('providers'),
  },
  {
    id: 'settings.orchestration',
    label: 'Multi-agent',
    group: 'Settings',
    keywords: ['multi-agent', 'orchestration', 'subtasks', 'btw', 'side chat', 'timeout'],
    run: () => openSettings('orchestration'),
  },
  {
    id: 'settings.environment',
    label: 'Environment',
    group: 'Settings',
    keywords: ['env', 'variables', 'secrets', 'api key', 'token', '1password'],
    run: () => openSettings('environment'),
  },
  {
    id: 'settings.skills',
    label: 'Skills',
    group: 'Settings',
    keywords: ['skill', 'skills', 'global', 'share', 'agents'],
    run: () => openSettings('skills'),
  },
  {
    id: 'settings.memory',
    label: 'Memory',
    group: 'Settings',
    keywords: ['memory', 'remember', 'forget', 'agents'],
    run: () => openSettings('memory'),
  },
  {
    id: 'settings.computer',
    label: 'Computer use',
    group: 'Settings',
    keywords: ['computer', 'apps', 'desktop', 'accessibility', 'screen'],
    run: () => openSettings('computer'),
  },
  {
    id: 'settings.mcp',
    label: 'MCP servers',
    group: 'Settings',
    keywords: ['mcp', 'server', 'tools', 'agents'],
    run: () => openSettings('mcp'),
  },
  {
    id: 'settings.worktrees',
    label: 'Worktrees',
    group: 'Settings',
    keywords: ['workspace', 'cleanup', 'archive', 'git', 'merge'],
    run: () => openSettings('worktrees'),
  },
  {
    id: 'settings.connections',
    label: 'Connections',
    group: 'Settings',
    keywords: ['pair', 'phone', 'devices', 'spaces', 'relay', 'host'],
    run: () => openSettings('connections'),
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
    keywords: ['diagnostics', 'logs', 'storage', 'restart', 'config.json', 'daemon'],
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

function ProjectDialogsGate() {
  const open = usePages((s) => s.addProject !== null || s.projectSettings !== null)
  if (!open) return null
  return (
    <Suspense fallback={null}>
      <LazyProjectDialogs />
    </Suspense>
  )
}

function PageDialogsGate() {
  const open = useDialog((s) => s.dialog !== null)
  if (!open) return null
  return (
    <Suspense fallback={null}>
      <LazyPageDialogs />
    </Suspense>
  )
}

export function Overlays() {
  return (
    <>
      <Palette />
      <ProjectDialogsGate />
      <PageDialogsGate />
      <OrchestrationOverlays />
    </>
  )
}
