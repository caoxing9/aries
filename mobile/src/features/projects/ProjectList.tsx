// The projects, each a folding group of its workspaces, as the Projects
// tab lists them: a workspace's row has its branch or
// folder, how many agents it has and when it was last active. The Projects
// tab opens a workspace's latest conversation; a new conversation picks
// one to start in. A project with no workspace yet offers a new
// conversation in its own folder.

import { useEffect, useMemo } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import type { Project, Workspace } from '@aries/core/model'
import { agentsOfWorkspace } from '@aries/core/session'
import { type RowStatus, workspaceStatus } from '@aries/core/sidebar'
import { ago } from '@aries/core/time'
import { Icon } from '@/components/Icon'
import { useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { loadFolded, projectGroups, toggleFolded, useFolded } from './store'
import { WorkingMark } from '@/components/WorkingMark'

type Item = { kind: 'workspace'; workspace: Workspace } | { kind: 'start'; project: Project }

interface Section {
  key: string
  project: Project
  count: number
  folded: boolean
  data: Item[]
}

export function ProjectList({
  query,
  header,
  onWorkspace,
  onProject,
  bottomInset = 128,
  underBar = false,
}: {
  query: string
  header?: React.ReactElement
  onWorkspace: (w: Workspace) => void
  /** A project with no workspace: a new conversation in its folder. */
  onProject: (p: Project) => void
  bottomInset?: number
  /** Under a navigation bar: the system insets the list past it. */
  underBar?: boolean
}) {
  useZh()
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const conn = useApp((s) => s.conn)
  const loaded = useApp((s) => s.loaded)
  const folded = useFolded((s) => s.folded)
  useEffect(loadFolded, [])
  const searching = !!query.trim()

  const sections = useMemo<Section[]>(
    () =>
      projectGroups({ projects, workspaces, agents }, query).map(({ project, workspaces: list }) => {
        // A search shows what it found, folded or not.
        const isFolded = !searching && folded.includes(project.id)
        const items: Item[] = list.length
          ? list.map((w) => ({ kind: 'workspace', workspace: w }))
          : [{ kind: 'start', project }]
        return { key: project.id, project, count: list.length, folded: isFolded, data: isFolded ? [] : items }
      }),
    [projects, workspaces, agents, query, folded, searching],
  )

  return (
    <SectionList
      sections={sections}
      keyExtractor={(item) => (item.kind === 'workspace' ? item.workspace.id : `start:${item.project.id}`)}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      stickySectionHeadersEnabled={false}
      contentInsetAdjustmentBehavior={underBar ? 'automatic' : 'never'}
      contentContainerStyle={{ paddingBottom: bottomInset }}
      ListHeaderComponent={header}
      renderSectionHeader={({ section }) => <GroupHeader section={section} />}
      renderSectionFooter={() => <View className="h-2" />}
      renderItem={({ item, index, section }) => {
        const first = index === 0
        const last = index === section.data.length - 1
        if (item.kind === 'start')
          return <StartRow project={item.project} first={first} last={last} onPress={() => onProject(item.project)} />
        const w = item.workspace
        return (
          <WorkspaceRow
            workspace={w}
            count={agentsOfWorkspace(agents, w.id).length}
            status={workspaceStatus(w, agents)}
            first={first}
            last={last}
            onPress={() => onWorkspace(w)}
          />
        )
      }}
      ListEmptyComponent={
        <View className="items-center gap-3 px-8 pt-20">
          {conn.status !== 'open' || !loaded ? (
            <>
              <WorkingMark size={24} />
              <Text className="text-center text-sm text-muted-foreground">
                {conn.status === 'closed' ? t("Can't reach the computer · retrying") : t('Connecting…')}
              </Text>
            </>
          ) : (
            <Text className="text-center text-sm text-muted-foreground">
              {searching ? t('No results') : t('No projects yet')}
            </Text>
          )}
        </View>
      }
    />
  )
}

/** A group's header: its chevron, name and count; pressed, it folds. */
function GroupHeader({ section }: { section: Section }) {
  return (
    <Pressable
      onPress={() => toggleFolded(section.project.id)}
      className="mx-4 h-9 flex-row items-center gap-1.5 px-2 active:opacity-60"
      accessibilityRole="button"
      accessibilityState={{ expanded: !section.folded }}
    >
      <View style={{ transform: [{ rotate: section.folded ? '-90deg' : '0deg' }] }}>
        <Icon sf="chevron.down" md="expand-more" size={12} color="faint" weight="semibold" />
      </View>
      <Text className="flex-1 text-sm font-semibold text-muted-foreground" numberOfLines={1}>
        {section.project.name}
      </Text>
      <Text className="text-sm text-faint">{section.count}</Text>
    </Pressable>
  )
}

const TONE: Record<RowStatus, { fill: string; color: string }> = {
  running: { fill: 'bg-primary/15', color: 'primary' },
  'needs-you': { fill: 'bg-warning/15', color: 'warning' },
  failed: { fill: 'bg-destructive/15', color: 'destructive' },
  done: { fill: 'bg-success/15', color: 'success' },
  idle: { fill: 'bg-muted-foreground/10', color: 'muted-foreground' },
}

/** Grouped rows' corners and dividers, as iOS's inset lists. */
const cardRow = (first: boolean, last: boolean) =>
  `mx-4 bg-card ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : ''}`

function WorkspaceRow({
  workspace: w,
  count,
  status,
  first,
  last,
  onPress,
}: {
  workspace: Workspace
  count: number
  status: RowStatus
  first: boolean
  last: boolean
  onPress: () => void
}) {
  const tone = TONE[status]
  const name = w.name || w.branch || w.projectName
  return (
    <Pressable
      onPress={onPress}
      className={`${cardRow(first, last)} flex-row items-center gap-3 pl-4 active:bg-accent`}
    >
      <View className={`size-9 items-center justify-center rounded-full ${tone.fill}`}>
        {w.branch ? (
          <Icon sf="arrow.triangle.branch" md="call-split" size={17} color={tone.color} />
        ) : (
          <Icon sf="folder" md="folder" size={17} color={tone.color} />
        )}
      </View>
      <View
        className={`min-h-[60px] flex-1 flex-row items-center gap-2 py-2.5 pr-4 ${last ? '' : 'border-b border-border'}`}
      >
        <View className="flex-1 gap-0.5">
          <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text className="text-sm text-muted-foreground" numberOfLines={1}>
            {count === 1 ? t('1 agent') : tf('{} agents', count)}
          </Text>
        </View>
        <Text className="text-xs text-faint">{ago(w.activityAt)}</Text>
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />
      </View>
    </Pressable>
  )
}

function StartRow({
  project,
  first,
  last,
  onPress,
}: {
  project: Project
  first: boolean
  last: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      className={`${cardRow(first, last)} flex-row items-center gap-3 pl-4 active:bg-accent`}
      accessibilityLabel={`${t('New conversation')} · ${project.name}`}
    >
      <View className="size-9 items-center justify-center rounded-full bg-primary/15">
        <Icon sf="square.and.pencil" md="edit-square" size={17} color="primary" />
      </View>
      <View className="min-h-[60px] flex-1 flex-row items-center gap-2 py-2.5 pr-4">
        <View className="flex-1 gap-0.5">
          <Text className="text-base font-semibold text-primary" numberOfLines={1}>
            {t('New conversation')}
          </Text>
          <Text className="font-mono text-xs text-muted-foreground" numberOfLines={1} ellipsizeMode="head">
            {project.rootPath}
          </Text>
        </View>
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />
      </View>
    </Pressable>
  )
}
