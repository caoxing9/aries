import {
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronDown,
  CircleArrowUp,
  Copy,
  Eye,
  EyeOff,
  FlaskConical,
  FolderOpen,
  FolderTree,
  KeyRound,
  MessageSquareText,
  Monitor,
  Minus,
  Plus,
  RotateCw,
  Search,
  Server,
  Settings2,
  Sparkles,
  Cable,
  Trash2,
  Undo2,
  Users,
  Workflow,
  Wrench,
  X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { APP_ICONS, type AppIconId } from '@aries/core/appIcons'
import { experimentsAbout } from '@aries/core/experiments'
import { isBottomTurnDuration, isTopTurnDuration, type TurnDurationPlacement } from '@aries/core/fold'
import {
  ORCHESTRATION_LIMITS,
  type OrchestrationLimitKey,
  parseOrchestrationLimitInput,
  resolveOrchestrationLimit,
} from '@aries/core/orchestration'
import { tookLabel } from '@aries/core/text'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { isZh, t, tf, useZh } from '@/i18n'
import { playTune } from '@/lib/chiptune'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { client, notify, showPage, useApp } from '@/store/app'
import {
  type AlertSound,
  defaultSettings,
  type NotifyWhen,
  type OrchestrationDisplay,
  type SendBehavior,
  type Settings,
  type UpdateEvery,
  type UsageDisplayMode,
  type UsageRefreshEvery,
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
import { openUpdate } from './dialogStore'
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
import {
  type ChildNameFormatContext,
  clampSidebarTreeMaxVisible,
  SIDEBAR_TREE_MAX_VISIBLE_MAX,
  SIDEBAR_TREE_MAX_VISIBLE_MIN,
  SUBTASK_NAME_PRESETS,
  type SubtaskSortOrder,
} from '@aries/core/subagents'
import { Mark } from '../composer/marks'
import { ProviderMark } from '../ProviderMark'
import { toggleUsageShown, useFamilyReadings } from '../UsageSummary'
import { ChildDisplayTitle } from '../orchestration/ChildOrigin'
import { Markdown } from '../timeline/Markdown'
import { useHasNotch } from '../island'
import { AgentsSection, CarryOverApprovalCard, DefaultModelCard, TextGenerationCard } from './SettingsAgents'
import { ConnectionsSections } from './SettingsConnections'
import { DictationEngineCard } from './SettingsDictation'
import { EnvironmentSection } from './SettingsEnvironment'
import { ExperimentsSection } from './SettingsExperiments'
import { McpSection } from './SettingsMcp'
import { ComputerSection } from './SettingsComputer'
import { MemorySection } from './SettingsMemory'
import { RolesSection } from './SettingsRoles'
import { SkillsSection } from './SettingsSkills'
import {
  SAdvanced,
  SBlock,
  SCard,
  Select,
  SelectTrigger,
  SResetButton,
  SRow,
  SSection,
  SSectionAbout,
  Seg,
  SettingsHighlightProvider,
} from './settingsKit'
import { configAt, isThisMac, loadConfig, setConfig, usePages } from './store'
import { setTodoEnabled } from '../todos/store'
import { chordLabel } from './keys'
import { setRecordingKey } from './shortcuts'

type Tab =
  | 'general'
  | 'appearance'
  | 'chat'
  | 'providers'
  | 'roles'
  | 'orchestration'
  | 'environment'
  | 'skills'
  | 'memory'
  | 'computer'
  | 'mcp'
  | 'worktrees'
  | 'connections'
  | 'maintenance'
  | 'experiments'

interface TabDef {
  id: Tab
  label: string
  about: string
  icon: ReactNode
}

const TABS: TabDef[] = [
  {
    id: 'general',
    label: 'General',
    about: 'Notifications, keyboard, links, dictation, power, and updates.',
    icon: <Settings2 />,
  },
  { id: 'appearance', label: 'Appearance', about: 'Theme, colors, text and layout.', icon: <Eye /> },
  {
    id: 'chat',
    label: 'Chat',
    about: 'Conversation behavior, new chats, system prompt, and text generation.',
    icon: <MessageSquareText />,
  },
  {
    id: 'providers',
    label: 'Providers',
    about: 'Coding agent accounts, preferred models, auto-routing, and model lists.',
    icon: <Bot />,
  },
  {
    id: 'roles',
    label: 'Roles',
    about: 'Set up reusable roles and mention them with @ in any conversation.',
    icon: <Users />,
  },
  {
    id: 'orchestration',
    label: 'Multi-agent',
    about: 'Cross-provider collaboration, sub-agent display, and worker defaults.',
    icon: <Workflow />,
  },
  {
    id: 'environment',
    label: 'Environment',
    about: 'Secrets and variables every agent gets, typed here or read from 1Password.',
    icon: <KeyRound />,
  },
  {
    id: 'skills',
    label: 'Skills',
    about: 'Skills every agent has, whichever it is: kept in one place, shared from where they are.',
    icon: <Sparkles />,
  },
  {
    id: 'memory',
    label: 'Memory',
    about: 'What every agent remembers of you and your projects, whichever agent it is: one memory, yours to change.',
    icon: <Brain />,
  },
  {
    id: 'computer',
    label: 'Computer use',
    about: 'The apps on this computer, for every agent to see and use in the background.',
    icon: <Monitor />,
  },
  {
    id: 'mcp',
    label: 'MCP',
    about: 'MCP servers every agent has, each written into its own file.',
    icon: <Cable />,
  },
  {
    id: 'worktrees',
    label: 'Worktrees',
    about: 'Automatic archiving and cleanup for managed Git worktrees.',
    icon: <FolderTree />,
  },
  {
    id: 'connections',
    label: 'Connections',
    about: "This host, this Mac's service and spaces, and the devices paired with it.",
    icon: <Server />,
  },
  {
    id: 'maintenance',
    label: 'Maintenance',
    about: 'Storage cleanup, host service config, restart, and diagnostics.',
    icon: <Wrench />,
  },
  { id: 'experiments', label: 'Experimental features', about: experimentsAbout, icon: <FlaskConical /> },
]

const TAB_BY_ID: Record<Tab, TabDef> = Object.fromEntries(TABS.map((x) => [x.id, x])) as Record<Tab, TabDef>

const NAV_GROUPS: { heading?: string; tabs: Tab[] }[] = [
  { tabs: ['general', 'appearance', 'chat'] },
  {
    heading: 'AI & Agents',
    tabs: ['providers', 'roles', 'orchestration', 'environment', 'skills', 'memory', 'computer', 'mcp'],
  },
  { heading: 'Code', tabs: ['worktrees'] },
  { heading: 'Connections & system', tabs: ['connections', 'maintenance'] },
  { tabs: ['experiments'] },
]

interface SearchItem {
  id: string
  tab: Tab
  label: string
  keywords: string
}

const SEARCH_ITEMS: SearchItem[] = [
  { id: 'notifications', tab: 'general', label: 'Notifications', keywords: 'turn finished approval sound 通知 提示音' },
  { id: 'number-shortcuts', tab: 'general', label: 'Number shortcuts', keywords: 'keyboard hotkey ⌘1-9 快捷键' },
  { id: 'open-links', tab: 'general', label: 'Open links', keywords: 'browser url 链接 浏览器' },
  { id: 'dictation-key', tab: 'general', label: 'Dictation key', keywords: 'voice speech fn 听写 语音' },
  { id: 'prevent-sleep', tab: 'general', label: 'Prevent sleep', keywords: 'power lid awake 电源 休眠 合盖' },
  { id: 'theme', tab: 'appearance', label: 'Theme', keywords: 'dark light color accent 主题 深色 浅色 配色' },
  { id: 'language', tab: 'appearance', label: 'Language', keywords: 'english chinese 中文 语言' },
  { id: 'interface-font', tab: 'appearance', label: 'Interface font', keywords: 'typography size mono 字体 字号' },
  {
    id: 'disk-usage',
    tab: 'appearance',
    label: 'Disk usage',
    keywords: 'disk storage free space composer 磁盘 硬盘 剩余 空间 输入框',
  },
  {
    id: 'usage-summary',
    tab: 'appearance',
    label: 'Top bar usage',
    keywords: 'usage quota limit top bar provider all conversation 用量 额度 顶栏 服务商 全部 对话',
  },
  {
    id: 'usage-refresh',
    tab: 'appearance',
    label: 'Refresh usage',
    keywords: 'usage quota limit refresh automatic manual interval 用量 额度 刷新 自动 手动 间隔',
  },
  { id: 'tool-calls', tab: 'chat', label: 'Tool calls', keywords: 'quiet full stream 工具调用 精简' },
  {
    id: 'turn-duration',
    tab: 'chat',
    label: 'Turn duration',
    keywords: 'elapsed time took bottom top hide 用时 耗时 位置 左下 右下 左上 右上 隐藏',
  },
  {
    id: 'send-behavior',
    tab: 'chat',
    label: 'While an agent is running',
    keywords: 'steer interrupt queue 发送 回车 排队',
  },
  {
    id: 'continue-after-limit',
    tab: 'chat',
    label: 'Continue after a usage limit',
    keywords: 'quota rate limit reset resume auto claude codex 用量 限制 额度 重置 自动继续',
  },
  {
    id: 'follow-ups',
    tab: 'chat',
    label: 'Todos',
    keywords: 'todo follow-up reminder compat 待办 跟进 提醒 兼容代码',
  },
  { id: 'default-model', tab: 'chat', label: 'Default model', keywords: 'new conversation reasoning 默认模型 新对话' },
  { id: 'default-permission', tab: 'chat', label: 'Permissions', keywords: 'approval plan auto full 权限 审批' },
  { id: 'system-prompt', tab: 'chat', label: 'Extra system prompt', keywords: 'instructions append 系统提示词 指令' },
  { id: 'text-generation', tab: 'chat', label: 'Text generation model', keywords: 'titles branches 标题 文本生成' },
  {
    id: 'coding-agents',
    tab: 'providers',
    label: 'Coding agents',
    keywords: 'claude codex antigravity parker sign in login preferred model routing 服务商 登录 首选模型 自动编排',
  },
  {
    id: 'carry-over-approval',
    tab: 'providers',
    label: "Keep macOS's approval after an update",
    keywords: 'gatekeeper quarantine homebrew downloaded from the internet open popup 弹窗 允许 打开 升级 更新',
  },
  {
    id: 'agent-roles',
    tab: 'roles',
    label: 'Agent roles',
    keywords:
      'roles agent role @ mention model thinking safety mode permissions instructions btw side chat review shortcut 角色 智能体 提及 模型 思考等级 安全等级 权限 指令 快捷 侧边聊 旁聊 审查',
  },
  {
    id: 'orchestration-enabled',
    tab: 'orchestration',
    label: 'Cross-provider collaboration',
    keywords: 'delegate multi-agent 多智能体 跨提供商 编排 委派',
  },
  {
    id: 'subtasks-display',
    tab: 'orchestration',
    label: 'Subtasks display',
    keywords: 'inline sidebar tree workers 子任务 子智能体 侧边栏',
  },
  {
    id: 'show-completed-subtasks',
    tab: 'orchestration',
    label: 'Show completed sub-agents',
    keywords: 'completed finished hide auto-hide subtasks subagents sidebar 已完成 自动隐藏 子智能体 子任务',
  },
  {
    id: 'sidebar-tree-max-visible',
    tab: 'orchestration',
    label: 'Sidebar max visible',
    keywords: 'limit count max rows scroll sidebar tree 数量 上限 滚动 侧边栏',
  },
  {
    id: 'subtask-sort-order',
    tab: 'orchestration',
    label: 'Sub-agent order',
    keywords: 'sort order asc desc newest oldest 排序 升序 降序',
  },
  {
    id: 'subtask-name-format',
    tab: 'orchestration',
    label: 'Sub-agent naming',
    keywords: 'name format template prefix number sequence role provider model 命名 格式 规则 序号 角色',
  },
  { id: 'worker-timeout', tab: 'orchestration', label: 'Worker timeout', keywords: 'stalled advanced 超时 高级' },
  {
    id: 'peer-message-limit',
    tab: 'orchestration',
    label: 'Cross-conversation message limit',
    keywords: 'peer_limit peerMessageLimit mentions unlimited advanced 跨对话 消息 次数 提及 不限 高级',
  },
  {
    id: 'max-depth',
    tab: 'orchestration',
    label: 'Max delegation depth',
    keywords: 'maxDepth depth nested auto delegate advanced 最大 委派 深度 嵌套 自动 高级',
  },
  {
    id: 'max-workers-per-group',
    tab: 'orchestration',
    label: 'Max workers per group',
    keywords: 'maxWorkersPerGroup group parallel wave workers advanced 每组 并行 子智能体 上限 自动 高级',
  },
  {
    id: 'max-consecutive-failures',
    tab: 'orchestration',
    label: 'Consecutive failure limit',
    keywords: 'maxConsecutiveFailures circuit breaker failures pause advanced 连续 失败 熔断 暂停 自动 高级',
  },
  {
    id: 'env-vars',
    tab: 'environment',
    label: 'Secrets and variables',
    keywords:
      'env environment variables secrets keys token api 1password op import claude codex gemini 环境变量 密钥 令牌 导入',
  },
  {
    id: 'env-1password-account',
    tab: 'environment',
    label: 'Default 1Password account',
    keywords: 'op cli secret reference 账号',
  },
  {
    id: 'skills-global',
    tab: 'skills',
    label: 'Skills every agent has',
    keywords: 'skill skills global share agents claude codex gemini 技能 全局 共享',
  },
  {
    id: 'memory-enabled',
    tab: 'memory',
    label: 'Shared memory',
    keywords: 'memory remember recall forget agents claude codex gemini 记忆 记住 共享 忘记',
  },
  {
    id: 'memory-claude',
    tab: 'memory',
    label: "Share Claude Code's own memory",
    keywords: 'claude auto memory 自动记忆',
  },
  {
    id: 'computer-enabled',
    tab: 'computer',
    label: 'Computer use',
    keywords: 'computer use apps desktop click type screen accessibility cua 操作电脑 电脑 应用 屏幕 辅助功能',
  },
  {
    id: 'computer-browser',
    tab: 'computer',
    label: 'Web pages through OpenSkydive',
    keywords: 'browser chrome allow debugging openskydive web page 浏览器 网页 允许 调试',
  },
  {
    id: 'mcp-servers',
    tab: 'mcp',
    label: 'MCP servers',
    keywords: 'mcp server servers tools claude codex gemini grok antigravity magpie 工具 服务器',
  },
  { id: 'archive-after-merge', tab: 'worktrees', label: 'Archive after merge', keywords: 'pr branch git 合并 归档' },
  {
    id: 'clean-archived-worktrees',
    tab: 'worktrees',
    label: 'Clean archived worktrees',
    keywords: 'gc disk folder 清理 回收',
  },
  {
    id: 'auto-clean-worker-worktrees',
    tab: 'worktrees',
    label: 'Auto-clean worker worktrees',
    keywords: 'temporary advanced 子任务 自动清理 高级',
  },
  {
    id: 'connections-host',
    tab: 'connections',
    label: 'Connections',
    keywords: 'host mac space pair phone device 主机 空间 配对 设备',
  },
  { id: 'sent-pictures', tab: 'maintenance', label: 'Sent pictures', keywords: 'storage cache 图片 存储' },
  {
    id: 'managed-worktrees',
    tab: 'maintenance',
    label: 'Managed worktrees',
    keywords: 'storage disk clean up free space 托管 清理 空间',
  },
  { id: 'service-config', tab: 'maintenance', label: 'config.json', keywords: 'service advanced file 配置' },
  { id: 'restart-service', tab: 'maintenance', label: 'Restart service', keywords: 'daemon reload 重启 服务' },
  { id: 'copy-diagnostics', tab: 'maintenance', label: 'Copy diagnostics', keywords: 'logs report bug 诊断 日志' },
  {
    id: 'habit-suggestions',
    tab: 'experiments',
    label: 'Habit Suggestions',
    keywords:
      'labs habits routines workflow next steps recurring prompts ai suggestions 习惯感知建议 惯用指令 常用下一步 习惯 实验室',
  },
  {
    id: 'prompt-suggestions',
    tab: 'experiments',
    label: 'Input Predictions',
    keywords:
      'labs prompt suggestions composer predictions next message suggestions gpt codex grok claude tab 输入框预测 下一步推荐 建议 实验室',
  },
  {
    id: 'background-compaction',
    tab: 'experiments',
    label: 'Background compaction',
    keywords: 'labs async context compression codex gpt grok 后台压缩 上下文 异步 实验室',
  },
]

function resolveTab(raw?: string): Tab | null {
  if (!raw) return null
  if (raw === 'agents') return 'providers'
  if (raw === 'service') return 'worktrees'
  return TABS.some((x) => x.id === raw) ? (raw as Tab) : null
}

let shown: Tab = 'general'

export function SettingsPage({ params }: { params?: Record<string, string> }) {
  useZh()
  const [tab, setTabState] = useState<Tab>(() => resolveTab(params?.tab) ?? shown)
  const [query, setQuery] = useState('')
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const clearTimer = useRef<number | null>(null)
  const setTab = (next: Tab) => {
    shown = next
    setTabState(next)
  }
  const jumpTo = (nextTab: Tab, targetId?: string) => {
    setTab(nextTab)
    setQuery('')
    if (clearTimer.current) window.clearTimeout(clearTimer.current)
    if (targetId) {
      setHighlightId(targetId)
      clearTimer.current = window.setTimeout(() => setHighlightId(null), 2200)
    } else {
      setHighlightId(null)
    }
  }
  useEffect(() => {
    const resolved = resolveTab(params?.tab)
    if (resolved) setTab(resolved)
  }, [params?.tab])
  useEffect(
    () => () => {
      if (clearTimer.current) window.clearTimeout(clearTimer.current)
    },
    [],
  )
  useEffect(() => {
    void loadConfig()
  }, [])
  const current = TAB_BY_ID[tab] ?? TABS[0]
  const needle = query.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!needle) return []
    return SEARCH_ITEMS.filter((item) => {
      const tabDef = TAB_BY_ID[item.tab]
      const hay = `${item.label} ${t(item.label)} ${tabDef.label} ${t(tabDef.label)} ${item.keywords}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [needle])
  return (
    <div className="flex h-full flex-col">
      <div className="drag flex h-10 shrink-0 items-center pl-[calc(var(--titlebar-inset,0px)+1rem)] text-base font-semibold">
        {t('Settings')}
      </div>
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[220px] shrink-0 flex-col gap-2 px-2 pt-1 pb-4">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-(--icon-sm) -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('')
                if (e.key === 'Enter' && matches.length > 0) jumpTo(matches[0].tab, matches[0].id)
              }}
              placeholder={t('Search settings…')}
              aria-label={t('Search settings…')}
              className="h-8 w-full rounded-md border bg-background/80 pr-7 pl-8 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            />
            {query && (
              <button
                type="button"
                aria-label={t('Clear')}
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-(--icon-xs)" />
              </button>
            )}
          </div>
          {needle ? (
            <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto" role="list">
              {matches.length === 0 ? (
                <div className="px-2 py-3 text-xs text-muted-foreground">{t('No matching settings')}</div>
              ) : (
                matches.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => jumpTo(item.tab, item.id)}
                    className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <span className="truncate text-xs text-foreground">{t(item.label)}</span>
                    <span className="truncate text-2xs text-muted-foreground">{t(TAB_BY_ID[item.tab].label)}</span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <nav className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" aria-label={t('Settings')}>
              {NAV_GROUPS.map((group, gi) => (
                <div
                  key={group.heading ?? gi}
                  className={cn('flex flex-col gap-0.5', !group.heading && gi > 0 && 'border-t pt-3')}
                >
                  {group.heading && (
                    <div className="px-2 pb-1 text-2xs font-medium text-muted-foreground/80">{t(group.heading)}</div>
                  )}
                  {group.tabs.map((id) => {
                    const x = TAB_BY_ID[id]
                    return (
                      <button
                        key={x.id}
                        type="button"
                        onClick={() => jumpTo(x.id)}
                        aria-label={t(x.label)}
                        aria-current={x.id === tab ? 'page' : undefined}
                        className={cn(
                          'flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-(--icon-md)',
                          x.id === tab ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground',
                        )}
                      >
                        {x.icon}
                        <span className="truncate">{t(x.label)}</span>
                      </button>
                    )
                  })}
                </div>
              ))}
            </nav>
          )}
        </aside>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto" key={tab}>
          <SettingsHighlightProvider targetId={highlightId}>
            <div className="mx-auto flex w-full max-w-[820px] flex-col gap-8 px-6 pt-1 pb-8">
              {tab !== 'roles' && (
                <header className="flex flex-col gap-1.5">
                  <h1 className="text-2xl font-semibold">{t(current.label)}</h1>
                  <p className="text-sm text-muted-foreground">{t(current.about)}</p>
                </header>
              )}
              <div className="flex flex-col gap-8">
                {tab === 'general' && <General />}
                {tab === 'appearance' && <Appearance />}
                {tab === 'chat' && <Chat />}
                {tab === 'providers' && (
                  <>
                    <SSection title={t('Coding agents')}>
                      <AgentsSection />
                    </SSection>
                    <CarryOverApprovalCard />
                  </>
                )}
                {tab === 'roles' && <RolesSection />}
                {tab === 'orchestration' && (
                  <OrchestrationSettingsCard onOpenRoles={() => jumpTo('roles', 'agent-roles')} />
                )}
                {tab === 'environment' && <EnvironmentSection />}
                {tab === 'skills' && <SkillsSection />}
                {tab === 'memory' && <MemorySection />}
                {tab === 'computer' && <ComputerSection />}
                {tab === 'mcp' && <McpSection />}
                {tab === 'worktrees' && (
                  <WorktreesSection onOpenMaintenance={() => jumpTo('maintenance', 'managed-worktrees')} />
                )}
                {tab === 'connections' && <ConnectionsSections pair={params?.pair} />}
                {tab === 'maintenance' && <Maintenance />}
                {tab === 'experiments' && <ExperimentsSection />}
              </div>
            </div>
          </SettingsHighlightProvider>
        </div>
      </div>
    </div>
  )
}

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

function SystemPromptCard() {
  const config = usePages((s) => s.config)
  const [prompt, setPrompt] = useState('')
  const saved = typeof config?.appendSystemPrompt === 'string' ? config.appendSystemPrompt : ''
  useEffect(() => setPrompt(saved), [saved])
  if (!config) {
    return (
      <SCard>
        <div className="flex p-4">
          <Spinner />
        </div>
      </SCard>
    )
  }
  return (
    <SCard>
      <SBlock id="system-prompt">
        <div className="flex flex-col gap-0.5">
          <div className="text-base">{t('Extra system prompt')}</div>
          <div className="text-xs text-muted-foreground">{t("Appended to every agent's instructions")}</div>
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
    </SCard>
  )
}

function Chat() {
  const s = useSettings()
  return (
    <>
      <SSection title={t('Interaction')}>
        <SCard>
          <SRow
            id="tool-calls"
            title={t('Tool calls')}
            hint={t('Quiet collapses each run into one line. Full streams every step')}
            reset={
              s.toolCalls !== defaultSettings.toolCalls ? (
                <SResetButton
                  label={t('Reset to default')}
                  onClick={() => updateSettings({ toolCalls: defaultSettings.toolCalls })}
                />
              ) : null
            }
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
          <SRow
            id="turn-duration"
            title={t('Turn duration')}
            hint={t('Position for replies without a fold button. Fold buttons always stay above the work.')}
            reset={
              s.turnDuration !== defaultSettings.turnDuration ? (
                <SResetButton
                  label={t('Reset to default')}
                  onClick={() => updateSettings({ turnDuration: defaultSettings.turnDuration })}
                />
              ) : null
            }
          >
            <Seg<TurnDurationPlacement>
              label={t('Turn duration')}
              value={s.turnDuration}
              onChange={(turnDuration) => updateSettings({ turnDuration })}
              options={[
                { id: 'bottom-left', label: t('Bottom left') },
                { id: 'bottom-right', label: t('Bottom right') },
                { id: 'top-left', label: t('Top left') },
                { id: 'top-right', label: t('Top right') },
                { id: 'off', label: t('Hidden') },
              ]}
            />
          </SRow>
          <SRow
            id="send-behavior"
            title={t('While an agent is running')}
            hint={t('What Return does with your message')}
            reset={
              s.sendBehavior !== defaultSettings.sendBehavior ? (
                <SResetButton
                  label={t('Reset to default')}
                  onClick={() => updateSettings({ sendBehavior: defaultSettings.sendBehavior })}
                />
              ) : null
            }
          >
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
          <ContinueAfterLimitRow />
          <SRow
            id="custom-groups"
            title={t('Custom groups')}
            hint={t(
              'Group conversations your own way, such as by customer, wherever their folders are. Then pick By group in Organize sidebar',
            )}
          >
            <Switch
              checked={s.customGroups}
              onCheckedChange={(customGroups) => updateSettings({ customGroups })}
              aria-label={t('Custom groups')}
            />
          </SRow>
          <FollowUpsRow />
        </SCard>
      </SSection>
      <SSection title={t('New conversations')}>
        <DefaultModelCard />
      </SSection>
      <SSection title={t('System prompt')}>
        <SystemPromptCard />
      </SSection>
      <SSection title={t('Text generation')}>
        <TextGenerationCard />
      </SSection>
    </>
  )
}

function FollowUpsRow() {
  const config = usePages((s) => s.config)
  const on = configAt(config, '/todo/enabled') === true
  const title = t('Todos')
  return (
    <SRow
      id="follow-ups"
      title={title}
      hint={t(
        'Let agents capture deferred follow-ups during chats and code reviews, verify them before reminding you, and show Todos in the sidebar',
      )}
      reset={on ? <SResetButton label={t('Reset to default')} onClick={() => void setTodoEnabled(false)} /> : null}
    >
      <div className="flex items-center gap-2">
        {on && (
          <Button size="xs" variant="ghost" onClick={() => showPage('todos')}>
            {t('Open')}
          </Button>
        )}
        <Switch
          checked={on}
          disabled={!config}
          onCheckedChange={(next) => void setTodoEnabled(next)}
          aria-label={title}
        />
      </div>
    </SRow>
  )
}

function ContinueAfterLimitRow() {
  const config = usePages((s) => s.config)
  const on = !config || configAt(config, '/continueAfterLimit') !== false
  const title = t('Continue after a usage limit')
  return (
    <SRow
      id="continue-after-limit"
      title={title}
      hint={t(
        "A conversation stopped by its plan's usage limit goes on once the limit resets, when that is within a day (Claude and Codex)",
      )}
      reset={
        on ? null : (
          <SResetButton label={t('Reset to default')} onClick={() => void setConfig('/continueAfterLimit', true)} />
        )
      }
    >
      <Switch
        checked={on}
        disabled={!config}
        onCheckedChange={(next) => void setConfig('/continueAfterLimit', next)}
        aria-label={title}
      />
    </SRow>
  )
}

function OrchestrationSettingsCard({ onOpenRoles }: { onOpenRoles: () => void }) {
  const s = useSettings()
  const config = usePages((s) => s.config)
  const rawEnabled = config ? configAt(config, '/orchestration/enabled') : undefined
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : true
  const rawTimeout = config ? configAt(config, '/orchestration/workerTimeoutSecs') : undefined
  const timeoutSecs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) ? rawTimeout : 1800
  const timeoutChoice = timeoutSecs === 0 ? '0' : timeoutSecs <= 900 ? '900' : timeoutSecs <= 1800 ? '1800' : '3600'
  return (
    <div className="flex flex-col gap-3">
      <SCard>
        <SRow
          id="orchestration-enabled"
          title={t('Cross-provider collaboration')}
          hint={t('Allow agents to share tasks with other available providers')}
          reset={
            !enabled ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => void setConfig('/orchestration/enabled', true)}
              />
            ) : null
          }
        >
          <Switch
            checked={enabled}
            onCheckedChange={(on) => void setConfig('/orchestration/enabled', on)}
            aria-label={t('Cross-provider collaboration')}
          />
        </SRow>
        <SRow
          id="subtasks-display"
          title={t('Subtasks display')}
          hint={t('Where delegated workers, reviews, and side chats appear')}
          reset={
            s.orchestrationDisplay !== defaultSettings.orchestrationDisplay ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => updateSettings({ orchestrationDisplay: defaultSettings.orchestrationDisplay })}
              />
            ) : null
          }
        >
          <Seg<OrchestrationDisplay>
            label={t('Subtasks display')}
            value={s.orchestrationDisplay}
            onChange={(orchestrationDisplay) => updateSettings({ orchestrationDisplay })}
            options={[
              { id: 'inline', label: t('In conversation') },
              { id: 'sidebar-tree', label: t('Sidebar tree') },
            ]}
          />
        </SRow>
        <SRow
          id="show-completed-subtasks"
          title={t('Show completed sub-agents')}
          hint={t(
            'Keep completed sub-agents visible in the conversation bar and sidebar tree. Turn off to auto-hide them once finished',
          )}
          reset={
            s.showCompletedSubtasks !== defaultSettings.showCompletedSubtasks ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => updateSettings({ showCompletedSubtasks: defaultSettings.showCompletedSubtasks })}
              />
            ) : null
          }
        >
          <Switch
            checked={s.showCompletedSubtasks}
            onCheckedChange={(showCompletedSubtasks) => updateSettings({ showCompletedSubtasks })}
            aria-label={t('Show completed sub-agents')}
          />
        </SRow>
        <SidebarTreeMaxVisibleRow />
        <SRow
          id="subtask-sort-order"
          title={t('Sub-agent order')}
          hint={t('Order sub-agents from newest to oldest or oldest to newest')}
          reset={
            s.subtaskSortOrder !== defaultSettings.subtaskSortOrder ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => updateSettings({ subtaskSortOrder: defaultSettings.subtaskSortOrder })}
              />
            ) : null
          }
        >
          <Seg<SubtaskSortOrder>
            label={t('Sub-agent order')}
            value={s.subtaskSortOrder}
            onChange={(subtaskSortOrder) => updateSettings({ subtaskSortOrder })}
            options={[
              { id: 'asc', label: t('Ascending') },
              { id: 'desc', label: t('Descending') },
            ]}
          />
        </SRow>
        <SubtaskNameFormatRow />
        <SAdvanced
          label={t('Advanced')}
          targetIds={[
            'worker-timeout',
            'peer-message-limit',
            'max-depth',
            'max-workers-per-group',
            'max-consecutive-failures',
          ]}
        >
          <SRow
            id="worker-timeout"
            title={t('Worker timeout')}
            hint={t('Stop stalled delegated workers after this long so the main thread never hangs')}
            reset={
              timeoutChoice !== '1800' ? (
                <SResetButton
                  label={t('Reset to default')}
                  onClick={() => void setConfig('/orchestration/workerTimeoutSecs', 1800)}
                />
              ) : null
            }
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
          <PeerMessageLimitRow />
          <OrchestrationLimitRow
            id="max-depth"
            limitKey="maxDepth"
            title={t('Max delegation depth')}
            hint={t(
              'Maximum nested depth for automatic agent delegation (1–255). Applies only to automatic delegation.',
            )}
          />
          <OrchestrationLimitRow
            id="max-workers-per-group"
            limitKey="maxWorkersPerGroup"
            title={t('Max workers per group')}
            hint={t('Maximum parallel workers an agent can spawn in one group. Applies only to automatic delegation.')}
          />
          <OrchestrationLimitRow
            id="max-consecutive-failures"
            limitKey="maxConsecutiveFailures"
            title={t('Consecutive failure limit')}
            hint={t(
              'Pause automatic delegation after this many consecutive worker failures. Applies only to automatic delegation.',
            )}
          />
        </SAdvanced>
      </SCard>
      <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
        <span>{t('Default roles for Review changes and /btw live in Roles.')}</span>
        <button
          type="button"
          onClick={onOpenRoles}
          className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
        >
          {t('Open Roles')}
          <ArrowRight className="size-(--icon-sm)" />
        </button>
      </div>
    </div>
  )
}

function OrchestrationLimitRow({
  id,
  limitKey,
  title,
  hint,
}: {
  id: string
  limitKey: OrchestrationLimitKey
  title: string
  hint: string
}) {
  const config = usePages((s) => s.config)
  const { path, defaultValue, min, max } = ORCHESTRATION_LIMITS[limitKey]
  const limit = resolveOrchestrationLimit(configAt(config, path), limitKey)
  const hintId = `${id}-hint`
  return (
    <SRow
      id={id}
      title={title}
      hint={<span id={hintId}>{hint}</span>}
      reset={
        limit !== defaultValue && (
          <SResetButton label={t('Reset to default')} onClick={() => void setConfig(path, defaultValue)} />
        )
      }
    >
      <Input
        key={limit}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        disabled={!config}
        defaultValue={limit}
        aria-label={title}
        aria-describedby={hintId}
        onBlur={({ currentTarget: input }) => {
          const next = parseOrchestrationLimitInput(input.value, limitKey)
          if (next === null) {
            input.value = String(limit)
            return
          }
          input.value = String(next)
          if (next !== limit) void setConfig(path, next)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            e.stopPropagation()
            e.currentTarget.value = String(limit)
            e.currentTarget.blur()
          }
        }}
        className="h-8 w-24 text-center font-mono text-sm tabular-nums"
      />
    </SRow>
  )
}

function PeerMessageLimitRow() {
  const config = usePages((s) => s.config)
  const path = '/orchestration/peerMessageLimit'
  const raw = configAt(config, path)
  const defaultLimit = 4
  const limit = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : defaultLimit
  const title = t('Cross-conversation message limit')
  return (
    <SRow
      id="peer-message-limit"
      title={title}
      hint={
        <span id="peer-message-limit-hint">
          {t('Total messages an agent can send to other conversations between your messages. Set to 0 for no limit.')}
        </span>
      }
      reset={
        limit !== defaultLimit && (
          <SResetButton label={t('Reset to default')} onClick={() => void setConfig(path, defaultLimit)} />
        )
      }
    >
      <Input
        key={limit}
        type="number"
        inputMode="numeric"
        min={0}
        disabled={!config}
        defaultValue={limit}
        aria-label={title}
        aria-describedby="peer-message-limit-hint"
        onBlur={({ currentTarget: input }) => {
          const next = input.valueAsNumber
          if (!/^\d+$/.test(input.value) || !Number.isSafeInteger(next)) {
            input.value = String(limit)
            return
          }
          input.value = String(next)
          if (next !== limit) void setConfig(path, next)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            e.stopPropagation()
            e.currentTarget.value = String(limit)
            e.currentTarget.blur()
          }
        }}
        className="h-8 w-20 text-center font-mono text-sm tabular-nums"
      />
    </SRow>
  )
}

function SidebarTreeMaxVisibleRow() {
  const saved = useSettings((s) => s.sidebarTreeMaxVisible)
  const [draft, setDraft] = useState(String(saved))

  useEffect(() => {
    setDraft(String(saved))
  }, [saved])

  const commit = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) {
      setDraft(String(saved))
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      setDraft(String(saved))
      return
    }
    const clamped = clampSidebarTreeMaxVisible(parsed)
    updateSettings({ sidebarTreeMaxVisible: clamped })
    setDraft(String(clamped))
  }

  return (
    <SRow
      id="sidebar-tree-max-visible"
      title={t('Sidebar max visible')}
      hint={t('Maximum sub-agents shown per conversation (1–15) before scrolling inside the sidebar tree')}
      reset={
        saved !== defaultSettings.sidebarTreeMaxVisible ? (
          <SResetButton
            label={t('Reset to default')}
            onClick={() => updateSettings({ sidebarTreeMaxVisible: defaultSettings.sidebarTreeMaxVisible })}
          />
        ) : null
      }
    >
      <Input
        type="number"
        inputMode="numeric"
        min={SIDEBAR_TREE_MAX_VISIBLE_MIN}
        max={SIDEBAR_TREE_MAX_VISIBLE_MAX}
        value={draft}
        aria-label={t('Sidebar max visible')}
        onChange={(e) => {
          const v = e.target.value
          setDraft(v)
          if (/^\d+$/.test(v)) {
            const n = Number(v)
            if (n >= SIDEBAR_TREE_MAX_VISIBLE_MIN && n <= SIDEBAR_TREE_MAX_VISIBLE_MAX) {
              updateSettings({ sidebarTreeMaxVisible: n })
            }
          }
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            commit(draft)
            e.currentTarget.blur()
          }
        }}
        className="h-8 w-20 text-center font-mono text-sm tabular-nums"
      />
    </SRow>
  )
}

const SUBTASK_NAME_PREVIEW_SAMPLES: readonly { provider: string; ctx: ChildNameFormatContext }[] = [
  {
    provider: 'codex',
    ctx: {
      seq: 1,
      roleKey: 'Task',
      agentRoleName: '前端开发',
      rawTitle: 'foldAs 缓存优化',
      providerLabel: 'Codex',
      modelLabel: 'gpt-5.4',
    },
  },
  {
    provider: 'claude',
    ctx: { seq: 2, roleKey: 'Review', rawTitle: 'WorkingMark 减负', providerLabel: 'Claude', modelLabel: 'opus-4-6' },
  },
]

function SubtaskNameFormatRow() {
  const format = useSettings((s) => s.subtaskNameFormat)
  return (
    <SBlock id="subtask-name-format" className="gap-3">
      <div className="flex items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="text-base text-foreground">{t('Sub-agent naming')}</div>
          <div className="text-xs text-muted-foreground">
            {t('Choose how sub-agents are named across the sidebar, conversation bar, and summary')}
          </div>
        </div>
        {format !== defaultSettings.subtaskNameFormat && (
          <SResetButton
            label={t('Reset to default')}
            onClick={() => updateSettings({ subtaskNameFormat: defaultSettings.subtaskNameFormat })}
          />
        )}
      </div>

      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('Sub-agent naming')}>
        {SUBTASK_NAME_PRESETS.map((preset) => {
          const active = format === preset.template
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => updateSettings({ subtaskNameFormat: preset.template })}
              className={cn(
                'h-7 rounded-lg border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                active
                  ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
                  : 'border-border/70 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {t(preset.labelKey)}
            </button>
          )
        })}
      </div>

      <div className="flex flex-col gap-1 rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
        <span className="text-2xs font-medium text-muted-foreground">{t('Preview')}</span>
        {SUBTASK_NAME_PREVIEW_SAMPLES.map((sample) => (
          <div key={sample.ctx.seq} className="flex h-6 items-center gap-2 text-sm">
            <Mark provider={sample.provider} size={14} />
            <ChildDisplayTitle ctx={sample.ctx} format={format} className="font-medium text-foreground/90" />
          </div>
        ))}
      </div>
    </SBlock>
  )
}

function General() {
  const s = useSettings()
  const hasNotch = useHasNotch((n) => n.notch)
  const notchOn = notchIslandOn(s.notchIsland, hasNotch)
  const menuBarOn = menuBarIconOn(s.menuBarIcon, hasNotch)
  return (
    <>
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
            {menuBarOn && (
              <SRow title={t('Counts beside the menu bar icon')} hint={t('Which side of the Aries icon the counts go')}>
                <Select
                  ariaLabel={t('Counts beside the menu bar icon')}
                  label={s.menuBarSide === 'right' ? t('Right') : t('Left')}
                  groups={[
                    {
                      items: (['left', 'right'] as const).map((side) => ({
                        id: side,
                        label: side === 'right' ? t('Right') : t('Left'),
                        checked: s.menuBarSide === side,
                        onSelect: () => updateSettings({ menuBarSide: side }),
                      })),
                    },
                  ]}
                />
              </SRow>
            )}
          </SCard>
        </SSection>
      )}
      <SSection title={t('Keyboard')}>
        <SCard>
          <SRow id="number-shortcuts" title={t('Number shortcuts')} hint={t('Use ⌘1–9 to switch conversations')}>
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
            id="open-links"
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
          <SRow
            id="open-pages"
            title={t('Open HTML / page files')}
            hint={t('Where a page file a reply names opens. ⌘-click always uses your default browser')}
          >
            <Seg
              label={t('Open HTML / page files')}
              value={s.htmlOpen}
              onChange={(htmlOpen) => updateSettings({ htmlOpen })}
              options={[
                { id: 'aries', label: t('In Aries (right panel)') },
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
          <SRow id="prevent-sleep" title={t('Prevent sleep')} hint={t('Keeps this Mac awake while its agents run')}>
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
        id="dictation-key"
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
              'flex h-7 min-w-[120px] items-center justify-center rounded-lg border bg-muted px-3 text-base font-medium hover:bg-accent',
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
        id="notifications"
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

function Updates() {
  const every = useSettings((s) => s.updateEvery)
  const [state, setState] = useState<UpdateState | null>(null)
  const [version, setVersion] = useState('')
  const [checked, setChecked] = useState<string | null>(null)
  const [looking, setLooking] = useState(false)
  const asked = useRef(false)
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
      const fetching = next.status === 'ready' && !!next.fetching
      if (next.status === 'ready' && !fetching && asked.current) openUpdate()
      if (next.status !== 'checking' && next.status !== 'downloading' && !fetching) asked.current = false
    })
  }, [])
  const check = async () => {
    asked.current = true
    setLooking(true)
    try {
      await window.aries.updates.check()
    } finally {
      setLooking(false)
    }
    const now = await window.aries.updates.state()
    if (now.status === 'ready' && !now.fetching) asked.current = false
  }
  if (!state || state.status === 'unsupported') return null
  const checking = state.status === 'checking' || looking
  const fetching = state.status === 'ready' ? state.fetching : undefined
  const hint = checking
    ? t('Checking…')
    : state.status === 'downloading'
      ? tf('Downloading {}…', state.version)
      : fetching
        ? tf('Downloading {}…', fetching)
        : state.status === 'ready'
          ? tf('Version {} is ready to install', state.version)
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
          <div className="flex items-center gap-1.5">
            {state.status === 'ready' && (
              <Button size="sm" onClick={openUpdate}>
                <CircleArrowUp />
                {tf('Update to {}', state.version)}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={checking || state.status === 'downloading' || !!fetching}
              onClick={() => void check()}
            >
              <RotateCw />
              {t('Check for updates')}
            </Button>
          </div>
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
          <SRow id="theme" title={t('Theme')} hint={t("System follows this device's appearance")}>
            <Seg<Settings['appearance']>
              label={t('Theme')}
              value={appearanceFor(s)}
              onChange={(appearance) => {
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
                const scheme = themeCss({ ...theme, background }).scheme
                updateSettings({ colorTheme: { ...theme, background }, ...(scheme ? { appearance: scheme } : {}) })
              }}
            />
          </SRow>
          {window.aries?.platform === 'darwin' && (
            <SBlock>
              <div className="flex flex-col gap-0.5">
                <div className="text-base text-foreground">{t('App icon')}</div>
                <div className="text-xs text-muted-foreground">
                  {t('Another icon in the Dock while Aries is open; what shows while it works follows it')}
                </div>
              </div>
              <AppIconPicker current={s.appIcon} onPick={(appIcon) => updateSettings({ appIcon })} />
            </SBlock>
          )}
        </SCard>
      </SSectionAbout>
      <SSectionAbout title={t('Text')} about={t("The interface's language, fonts and size.")}>
        <SCard>
          <SRow id="language" title={t('Language')} hint={t("The language of Aries's interface")}>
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
          <SRow id="interface-font" title={t('Interface font')} hint={t('Any font installed on this device')}>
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
          <SRow
            id="disk-usage"
            title={t('Disk usage')}
            hint={t('Show used and free space below the composer for the local drive containing Aries data')}
          >
            <Switch
              checked={s.showDiskUsage}
              onCheckedChange={(showDiskUsage) => updateSettings({ showDiskUsage })}
              aria-label={t('Disk usage')}
            />
          </SRow>
          <SRow
            id="usage-summary"
            title={t('Top bar usage')}
            hint={t('Show remaining quota in the conversation header')}
          >
            <Switch
              checked={s.usageSummary}
              onCheckedChange={(usageSummary) => updateSettings({ usageSummary })}
              aria-label={t('Top bar usage')}
            />
          </SRow>
          <SRow
            id="usage-refresh"
            title={t('Refresh usage')}
            hint={t('How often Aries reads plan limits by itself. Manually: only when you press Refresh')}
          >
            <Seg<UsageRefreshEvery>
              label={t('Refresh usage')}
              value={s.usageRefreshEvery}
              onChange={(usageRefreshEvery) => updateSettings({ usageRefreshEvery })}
              options={[
                { id: 'manual', label: t('Manually') },
                { id: '5m', label: t('Every 5 min') },
                { id: '10m', label: t('Every 10 min') },
                { id: '30m', label: t('Every 30 min') },
                { id: 'hour', label: t('Hourly') },
              ]}
            />
          </SRow>
          {s.usageSummary && (
            <>
              <SRow
                id="usage-display-mode"
                title={t('Top bar usage mode')}
                hint={t('Show providers used in the current conversation, or always pin all selected providers')}
              >
                <Seg<UsageDisplayMode>
                  label={t('Top bar usage mode')}
                  value={s.usageDisplayMode}
                  onChange={(usageDisplayMode) => updateSettings({ usageDisplayMode })}
                  options={[
                    { id: 'conversation', label: t('Current chat') },
                    { id: 'all', label: t('All selected') },
                  ]}
                />
              </SRow>
              <UsageBarProvidersBlock />
            </>
          )}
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

function UsageBarProvidersBlock() {
  const { groups } = useFamilyReadings()
  const hidden = useSettings((s) => s.hiddenUsage)
  if (!groups.length) return null
  return (
    <SBlock>
      <div className="flex flex-col gap-0.5">
        <div className="text-base text-foreground">{t('Shown in top bar')}</div>
        <div className="text-xs text-muted-foreground">
          {t('Click a provider to show or hide its quota in the top bar')}
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {groups.map((g) => {
          const shown = !hidden.includes(g.family)
          return (
            <button
              key={g.family}
              type="button"
              aria-pressed={shown}
              onClick={() => toggleUsageShown(g.family)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors',
                shown
                  ? 'border-foreground/20 bg-secondary font-medium text-foreground hover:bg-accent'
                  : 'border-border/70 bg-transparent text-muted-foreground opacity-70 hover:bg-accent/50 hover:opacity-100',
              )}
            >
              <ProviderMark family={g.family} size={14} />
              <span>{g.name}</span>
              {shown ? (
                <Eye className="size-(--icon-xs) text-muted-foreground" />
              ) : (
                <EyeOff className="size-(--icon-xs)" />
              )}
            </button>
          )
        })}
      </div>
    </SBlock>
  )
}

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
        className="flex h-7 w-10 items-center justify-center rounded-md font-mono text-base hover:bg-accent"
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
      <span className="w-10 text-right text-sm tabular-nums text-muted-foreground">{percent}%</span>
    </div>
  )
}

const BUBBLES = [0xf2f2f2, 0xf0eee6, 0xe8eef8, 0xe6f2ea, 0xefe9fb, 0x2f2f2f, 0x1f3a5f]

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

function CustomizeDialog({ onClose }: { onClose: () => void }) {
  const s = useSettings()
  const sidebarWidth = useLayout((l) => l.sidebarWidth)
  const [tab, setTab] = useState<CustomizeTab>('colors')
  const [fonts, setFonts] = useState<'ui' | 'mono' | 'read' | null>(null)
  const theme = s.colorTheme
  const editTheme = (patch: Partial<Settings['colorTheme']>) => updateSettings({ colorTheme: { ...theme, ...patch } })
  const group = (title: string, children: ReactNode) => (
    <div className="flex flex-col gap-1">
      <div className="px-1 pb-1 text-xs font-medium text-muted-foreground">{title}</div>
      <div className="flex flex-col divide-y rounded-xl border bg-card">{children}</div>
    </div>
  )
  const row = (title: string, control: ReactNode, hint?: string) => (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2">
      <span className="flex flex-col">
        <span className="text-sm">{title}</span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </span>
      {control}
    </div>
  )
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
                    {row(
                      t('Turn duration'),
                      seg('turnDuration', [
                        ['bottom-left', 'Bottom left'],
                        ['bottom-right', 'Bottom right'],
                        ['top-left', 'Top left'],
                        ['top-right', 'Top right'],
                        ['off', 'Hidden'],
                      ]),
                      t('Position for replies without a fold button. Fold buttons always stay above the work.'),
                    )}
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
                    {s.usageSummary &&
                      row(
                        t('Top bar usage mode'),
                        seg('usageDisplayMode', [
                          ['conversation', 'Current chat'],
                          ['all', 'All selected'],
                        ]),
                      )}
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
          <div className="px-1 text-xs font-medium text-muted-foreground">{t('Preview')}</div>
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
                  <span className="msg-time pt-0.5 text-2xs text-(--fg-faint) tabular-nums">11:02</span>
                </div>
              </div>
              <div className="font-(family-name:--read-font)">
                {isTopTurnDuration(s.turnDuration) && (
                  <div
                    className={cn(
                      'mb-1 flex items-center text-2xs text-(--fg-faint) tabular-nums',
                      s.turnDuration === 'top-right' ? 'justify-end' : 'justify-start',
                    )}
                  >
                    <span>{tookLabel(14, isZh())}</span>
                  </div>
                )}
                <Markdown text={t(PREVIEW_REPLY)} />
                <div className="mt-0.5 flex min-h-[22px] items-center gap-2">
                  {isBottomTurnDuration(s.turnDuration) && s.turnDuration === 'bottom-left' && (
                    <span className="text-2xs text-(--fg-faint) tabular-nums">{tookLabel(14, isZh())}</span>
                  )}
                  <span className="msg-time pt-0.5 text-2xs text-(--fg-faint) tabular-nums">11:03</span>
                  {isBottomTurnDuration(s.turnDuration) && s.turnDuration === 'bottom-right' && (
                    <span className="ml-auto text-2xs text-(--fg-faint) tabular-nums">{tookLabel(14, isZh())}</span>
                  )}
                </div>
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
      <span className="w-12 text-right text-sm tabular-nums text-muted-foreground">
        {value}
        {unit}
      </span>
    </div>
  )
}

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

const APP_ICON_IMAGES = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../../../../resources/app-icons/*.png', {
      eager: true,
      import: 'default',
    }),
  ).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -'.png'.length), url]),
) as Record<AppIconId, string>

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
            <span className={cn('text-2xs', on ? 'font-medium text-foreground' : 'text-muted-foreground')}>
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
          <span className="flex-1 text-left text-sm">{t(now[1])}</span>
          <ChevronDown className="size-(--icon-sm) text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[200px]">
        {THEME_PRESETS.map(([key, name]) => (
          <DropdownMenuItem key={key || 'ivory'} onSelect={() => onPick(key)} className="gap-2">
            <ThemeChip preset={key} />
            <span className="flex-1">{t(name)}</span>
            {key === current && <Check className="size-(--icon-md)" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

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
            {!own && <Plus className="size-(--icon-xs) text-muted-foreground" />}
          </span>
        </button>
      </div>
      {editing && (
        <Input
          className="h-7 w-[92px] text-xs"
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
      <span className="min-w-0 flex-1 truncate text-base" style={family ? { fontFamily: `"${family}"` } : undefined}>
        {label}
      </span>
      <span className="w-4 text-primary">{chosen && <Check className="size-(--icon-sm)" />}</span>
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

async function installedFonts(mono: boolean): Promise<string[]> {
  let all = await (window.aries.settings?.fonts() ?? Promise.resolve([])).catch(() => [])
  if (!all.length) all = await fontFamilies().catch(() => [])
  return all.filter((f) => !mono || f.fixed || isFixedWidth(f.name)).map((f) => f.name)
}

let measure: CanvasRenderingContext2D | null = null

function isFixedWidth(family: string): boolean {
  measure ??= document.createElement('canvas').getContext('2d')
  if (!measure) return false
  measure.font = `16px "${family}", serif`
  return Math.abs(measure.measureText('iiiii').width - measure.measureText('WWWWW').width) < 0.5
}

type ArchivedWorktreeCleanup = 'off' | 'immediate' | '7d' | '30d'

function WorktreesSection({ onOpenMaintenance }: { onOpenMaintenance: () => void }) {
  const config = usePages((s) => s.config)
  if (!config) {
    return (
      <SSection title={t('Cleanup rules')}>
        <SCard>
          <div className="flex p-4">
            <Spinner />
          </div>
        </SCard>
      </SSection>
    )
  }
  const autoArchive = configAt(config, '/autoArchiveAfterMerge') === true
  const rawCleanup = configAt(config, '/archivedWorktreeCleanup')
  const cleanupMode: ArchivedWorktreeCleanup =
    rawCleanup === 'immediate' || rawCleanup === '7d' || rawCleanup === '30d' ? rawCleanup : 'off'
  const rawAutoCleanup = configAt(config, '/orchestration/autoCleanupSettledWorktrees')
  const autoCleanupWorkers = typeof rawAutoCleanup === 'boolean' ? rawAutoCleanup : true
  return (
    <SSection title={t('Cleanup rules')}>
      <SCard>
        <SRow
          id="archive-after-merge"
          title={t('Archive after merge')}
          hint={t('Automatically archive a clean worktree workspace after merging its branch or PR')}
          reset={
            autoArchive ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => void setConfig('/autoArchiveAfterMerge', false)}
              />
            ) : null
          }
        >
          <Switch
            checked={autoArchive}
            onCheckedChange={(on) => void setConfig('/autoArchiveAfterMerge', on)}
            aria-label={t('Archive after merge')}
          />
        </SRow>
        <SRow
          id="clean-archived-worktrees"
          title={t('Clean archived worktrees')}
          hint={t('Remove clean, merged worktree folders under Aries to free disk space. Git branches stay intact')}
          reset={
            cleanupMode !== 'off' ? (
              <SResetButton
                label={t('Reset to default')}
                onClick={() => void setConfig('/archivedWorktreeCleanup', 'off')}
              />
            ) : null
          }
        >
          <Seg<ArchivedWorktreeCleanup>
            label={t('Clean archived worktrees')}
            value={cleanupMode}
            onChange={(v) => void setConfig('/archivedWorktreeCleanup', v)}
            options={[
              { id: 'off', label: t('Off') },
              { id: 'immediate', label: t('On archive') },
              { id: '7d', label: t('After 7 days') },
              { id: '30d', label: t('After 30 days') },
            ]}
          />
        </SRow>
        <SAdvanced label={t('Advanced')} targetIds={['auto-clean-worker-worktrees']}>
          <SRow
            id="auto-clean-worker-worktrees"
            title={t('Auto-clean worker worktrees')}
            hint={t('Automatically remove temporary worker worktrees once applied, merged, or empty')}
            reset={
              !autoCleanupWorkers ? (
                <SResetButton
                  label={t('Reset to default')}
                  onClick={() => void setConfig('/orchestration/autoCleanupSettledWorktrees', true)}
                />
              ) : null
            }
          >
            <Switch
              checked={autoCleanupWorkers}
              onCheckedChange={(on) => void setConfig('/orchestration/autoCleanupSettledWorktrees', on)}
              aria-label={t('Auto-clean worker worktrees')}
            />
          </SRow>
        </SAdvanced>
      </SCard>
      <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
        <span>{t('Disk usage and one-click cleanup live in Maintenance.')}</span>
        <button
          type="button"
          onClick={onOpenMaintenance}
          className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
        >
          {t('Open Maintenance')}
          <ArrowRight className="size-(--icon-sm)" />
        </button>
      </div>
    </SSection>
  )
}

function HostServiceCard() {
  const [restarting, setRestarting] = useState(false)
  return (
    <SCard>
      {isThisMac() && (
        <SRow
          id="service-config"
          title="config.json"
          hint={t("Advanced provider and service settings in Aries's service folder")}
        >
          <Button size="sm" variant="outline" onClick={() => void window.aries.settings.openServiceConfig()}>
            {t('Open config.json')}
          </Button>
        </SRow>
      )}
      <SRow
        id="restart-service"
        title={t('Restart service')}
        hint={t('Restarts the service. Aries reconnects on its own')}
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

export function RestartDialog({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title={t('Restart service')} onOpenChange={(o) => !o && onClose()}>
      <p className="text-base text-muted-foreground">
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

const size = (bytes: number): string =>
  bytes >= 1_073_741_824
    ? `${(bytes / 1_073_741_824).toFixed(2)} GB`
    : bytes >= 1_048_576
      ? `${(bytes / 1_048_576).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1024)} KB`

interface WorktreeStorage {
  totalCount: number
  totalBytes: number
  activeCount: number
  activeBytes: number
  cleanableCount: number
  cleanableBytes: number
  skippedCount: number
  skippedBytes: number
}

function parseWorktreeStorage(raw: Record<string, unknown> | undefined): WorktreeStorage | null {
  if (!raw || typeof raw !== 'object') return null
  const num = (k: string) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? (raw[k] as number) : 0)
  return {
    totalCount: num('totalCount'),
    totalBytes: num('totalBytes'),
    activeCount: num('activeCount'),
    activeBytes: num('activeBytes'),
    cleanableCount: num('cleanableCount'),
    cleanableBytes: num('cleanableBytes'),
    skippedCount: num('skippedCount'),
    skippedBytes: num('skippedBytes'),
  }
}

function WorktreesStorageRow() {
  const [info, setInfo] = useState<WorktreeStorage | null>(null)
  const [loading, setLoading] = useState(true)
  const [cleaning, setCleaning] = useState(false)
  const load = () => {
    setLoading(true)
    void client
      .request('worktrees.storage.request', {}, 30_000)
      .then((res) => setInfo(parseWorktreeStorage(res)))
      .catch(() => setInfo(null))
      .finally(() => setLoading(false))
  }
  useEffect(load, [])
  const clean = () => {
    setCleaning(true)
    void client
      .request('worktrees.cleanup.request', {}, 120_000)
      .then((res) => {
        const next = parseWorktreeStorage(res.storage as Record<string, unknown> | undefined)
        if (next) setInfo(next)
        const cleaned = typeof res.cleanedCount === 'number' ? res.cleanedCount : 0
        const freed = typeof res.freedBytes === 'number' ? res.freedBytes : 0
        if (cleaned > 0) notify(tf('Cleaned {} worktrees · freed {}', cleaned, size(freed)))
        else notify(t('Nothing to clean'))
      })
      .catch((err: Error) => notify(err.message || t('Could not clean worktrees'), 'error'))
      .finally(() => setCleaning(false))
  }
  const hint =
    loading && !info
      ? t('Scanning…')
      : !info || info.totalCount === 0
        ? t('No managed worktrees on disk')
        : [
            info.cleanableCount > 0
              ? tf('{} cleanable ({})', info.cleanableCount, size(info.cleanableBytes))
              : t('Nothing to clean'),
            info.activeCount > 0 ? tf('{} active ({})', info.activeCount, size(info.activeBytes)) : '',
            info.skippedCount > 0 ? tf('{} kept (uncommitted or unmerged)', info.skippedCount) : '',
          ]
            .filter(Boolean)
            .join(' · ')
  return (
    <SRow id="managed-worktrees" title={t('Managed worktrees')} hint={hint}>
      <div className="flex items-center gap-1.5">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('Refresh')}
          title={t('Refresh')}
          disabled={loading || cleaning}
          onClick={load}
        >
          <RotateCw className={cn(loading && 'animate-spin')} />
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={loading || cleaning || !info || info.cleanableCount === 0}
          onClick={clean}
        >
          <Trash2 />
          {cleaning ? t('Cleaning…') : t('Clean up')}
        </Button>
      </div>
    </SRow>
  )
}

function Maintenance() {
  const conn = useApp((s) => s.conn)
  const [pictures, setPictures] = useState<{
    count: number
    bytes: number
  } | null>(null)
  const read = () =>
    void client
      .request('pictures.storage.request', {})
      .then((res) =>
        setPictures({
          count: typeof res.count === 'number' && Number.isFinite(res.count) ? res.count : 0,
          bytes: typeof res.bytes === 'number' && Number.isFinite(res.bytes) ? res.bytes : 0,
        }),
      )
      .catch(() => setPictures(null))
  useEffect(() => {
    if (conn.status === 'open') read()
  }, [conn])
  const clearPictures = () =>
    void client
      .request('pictures.clear.request', {})
      .then(read)
      .catch(() => {})
  return (
    <>
      <SSection title={t('Storage')}>
        <SCard>
          <SRow
            id="sent-pictures"
            title={t('Sent pictures')}
            hint={
              !pictures || pictures.count === 0
                ? t('Nothing kept yet')
                : tf('{} messages · {} on this device', pictures.count, size(pictures.bytes))
            }
          >
            <Button size="sm" variant="outline" onClick={clearPictures}>
              {t('Clear')}
            </Button>
          </SRow>
          <WorktreesStorageRow />
        </SCard>
      </SSection>
      <SSection title={t('Host service')}>
        <HostServiceCard />
      </SSection>
      <SSection title={t('Diagnostics')}>
        <SCard>
          <SRow
            id="copy-diagnostics"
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
              {revealLabel()}
            </Button>
          </SRow>
        </SCard>
      </SSection>
    </>
  )
}

export const openSettings = (tab?: Tab): void => showPage('settings', tab ? { tab } : undefined)
