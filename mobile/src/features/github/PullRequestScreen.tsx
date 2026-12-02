// One pull request: its state, number and repository, title, who and when,
// its branches and review; its actions (merge its way, ready or draft,
// close or reopen, copy the branch, GitHub's page, ask an agent), each
// asked first; then Summary (its description, conversation and a comment
// to add), Code (its diff) and Checks (with "Fix with agent").

import * as Clipboard from 'expo-clipboard'
import { Stack } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { MenuView, type MenuAction } from '@react-native-menu/menu'
import type { PullRequestTab } from '@aries/core/github'
import { agoLong } from '@aries/core/time'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { parsePatch } from '@/features/changes/diff'
import { DiffView, summaryOf } from '@/features/changes/DiffView'
import { HeaderButton } from '@/features/changes/parts'
import { fixWithAgent } from './agent'
import type { PrAction } from './api'
import {
  type Check,
  checksOf,
  type Comment,
  type Detail,
  detailOf,
  fixPrompt,
  inboxOf,
  isMerged,
  isOpen,
  localOf,
} from './model'
import { Chip, Message, Person, Segmented, stateMark, type Tone, textTone } from './parts'
import {
  checksKey,
  commentOnPr,
  diffKey,
  loadDiff,
  pullRequestAct,
  refreshPullRequest,
  useGitHub,
  viewKey,
} from './store'
import { WorkingMark } from '@/components/WorkingMark'

type Tab = 'summary' | 'code' | 'checks'

/** The project folder here of `repo`, as the inbox's answers know it. */
function useLocalRoot(repo: string): string | undefined {
  const data = useGitHub((s) => s.data)
  return useMemo(() => {
    for (const [key, a] of Object.entries(data)) {
      if (!key.startsWith('inbox:') || !a.ok) continue
      const root = localOf(inboxOf(a.data, '').local, repo)
      if (root) return root
    }
    return undefined
  }, [data, repo])
}

/** What an action asks before it is done, and its button's word. */
function actionCopy(action: PrAction, base: string, head: string): { title: string; detail: string; word: string } {
  const source = head ? `“${head}”` : t('this branch')
  const dest = base ? `“${base}”` : t('the base branch')
  switch (action) {
    case 'merge':
      return {
        title: t('Merge this pull request?'),
        detail: tf('Every commit from {} will be added to {} with a merge commit.', source, dest),
        word: t('Merge pull request'),
      }
    case 'squash':
      return {
        title: t('Squash and merge?'),
        detail: tf('The commits from {} will be combined into one commit on {}.', source, dest),
        word: t('Squash and merge'),
      }
    case 'rebase':
      return {
        title: t('Rebase and merge?'),
        detail: tf('The commits from {} will be rebased individually onto {}.', source, dest),
        word: t('Rebase and merge'),
      }
    case 'draft':
      return {
        title: t('Convert to draft?'),
        detail: t('Reviewers will see that this pull request is not ready to merge.'),
        word: t('Convert to draft'),
      }
    case 'ready':
      return {
        title: t('Mark as ready for review?'),
        detail: t('Reviewers will see that this pull request is ready for feedback.'),
        word: t('Ready for review'),
      }
    case 'close':
      return {
        title: t('Close this pull request?'),
        detail: t('The pull request will close without merging. You can reopen it later.'),
        word: t('Close pull request'),
      }
    case 'reopen':
      return {
        title: t('Reopen this pull request?'),
        detail: t('The pull request will return to the open state.'),
        word: t('Reopen pull request'),
      }
  }
}

function confirm(repo: string, d: Detail, action: PrAction): void {
  const copy = actionCopy(action, d.base, d.head)
  Alert.alert(copy.title, copy.detail, [
    { text: t('Cancel'), style: 'cancel' },
    {
      text: copy.word,
      style: action === 'close' ? 'destructive' : 'default',
      onPress: () => void pullRequestAct(repo, d.number, action),
    },
  ])
}

function copyBranch(d: Detail): void {
  if (!d.head) return
  void Clipboard.setStringAsync(d.head).then(() => notify('Copied'))
}

const openUrl = (url: string) => url && void Linking.openURL(url)

export default function PullRequestScreen({
  repo,
  number,
  agentId,
  initialTab,
  url,
}: {
  repo: string
  number: number
  agentId?: string
  initialTab?: PullRequestTab
  url?: string
}) {
  useZh()
  const answer = useGitHub((s) => s.data[viewKey(repo, number)])
  const busy = useGitHub((s) => !!s.loading[viewKey(repo, number)])
  const checksAnswer = useGitHub((s) => s.data[checksKey(repo, number)])
  const checks = useMemo(() => (checksAnswer?.ok ? checksOf(checksAnswer.data) : null), [checksAnswer])
  const detail = useMemo(() => (answer?.ok ? detailOf(answer.data) : null), [answer])
  const root = useLocalRoot(repo)
  const [tab, setTab] = useState<Tab>(initialTab ?? 'summary')
  const externalUrl = url || detail?.url || `https://github.com/${repo}/pull/${number}`

  useEffect(() => {
    setTab(initialTab ?? 'summary')
  }, [repo, number, initialTab])
  useEffect(() => {
    if (repo && number) refreshPullRequest(repo, number)
  }, [repo, number])
  useEffect(() => {
    if (tab === 'code') loadDiff(repo, number)
  }, [tab, repo, number])

  const ask = () => detail && fixWithAgent(tf('About pull request {} ({}): ', externalUrl, detail.title), agentId, root)

  const menu: MenuAction[] = detail ? menuOf(detail) : []
  const onMenu = (id: string) => {
    if (!detail) return
    if (id === 'copy') copyBranch(detail)
    else if (id === 'github') openUrl(externalUrl)
    else if (id === 'ask') ask()
    else confirm(repo, detail, id as PrAction)
  }

  const checksBadge = !checks?.length ? undefined : checks.some((c) => c.state === 'failed') ? (
    <Icon sf="xmark.circle.fill" md="cancel" size={12} color="destructive" />
  ) : checks.some((c) => c.state === 'running') ? (
    <Icon sf="circle.dotted" md="pending" size={12} color="warning" />
  ) : (
    <Icon sf="checkmark.circle.fill" md="check-circle" size={12} color="success" />
  )

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          title: `#${number}`,
          headerRight: () => (
            <View className="flex-row items-center gap-2">
              {busy ? (
                <WorkingMark size={24} />
              ) : (
                <HeaderButton
                  sf="arrow.clockwise"
                  md="refresh"
                  label={t('Refresh')}
                  onPress={() => refreshPullRequest(repo, number)}
                />
              )}
              {detail && (
                <MenuView actions={menu} onPressAction={({ nativeEvent }) => onMenu(nativeEvent.event)}>
                  <View className="px-1.5">
                    <Icon sf="ellipsis.circle" md="more-horiz" size={21} color="primary" />
                  </View>
                </MenuView>
              )}
            </View>
          ),
        }}
      />
      {!answer ? (
        <View className="flex-1 items-center justify-center pb-24">
          <WorkingMark size={24} />
        </View>
      ) : !answer.ok || !detail ? (
        <View className="flex-1 items-center justify-center gap-3 px-8 pb-24">
          <Icon sf="exclamationmark.circle" md="error-outline" size={28} color="destructive" />
          <Text className="text-center text-sm text-destructive">{answer.ok ? '' : answer.error}</Text>
          <View className="flex-row items-center gap-2 pt-1">
            <Pressable
              onPress={() => openUrl(externalUrl)}
              className="flex-row items-center gap-1.5 rounded-full bg-secondary px-4 py-2 active:opacity-70"
            >
              <Icon sf="safari" md="open-in-new" size={14} color="foreground" />
              <Text className="text-sm font-medium text-foreground">{t('Open in browser')}</Text>
            </Pressable>
            <Pressable
              onPress={() => refreshPullRequest(repo, number)}
              className="rounded-full border border-border px-4 py-2 active:opacity-70"
            >
              <Text className="text-sm font-medium text-foreground">{t('Try again')}</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <>
          <View className="border-b border-border px-4 pt-2 pb-3">
            <Segmented<Tab>
              value={tab}
              onChange={setTab}
              options={[
                { value: 'summary', label: t('Summary') },
                { value: 'code', label: t('Code') },
                { value: 'checks', label: t('Checks'), badge: checksBadge },
              ]}
            />
          </View>
          {tab === 'summary' && (
            <Summary repo={repo} d={detail} externalUrl={externalUrl} agentId={agentId} onAsk={ask} />
          )}
          {tab === 'code' && <Code repo={repo} number={number} />}
          {tab === 'checks' && <Checks repo={repo} d={detail} checks={checks} agentId={agentId} root={root} />}
        </>
      )}
    </View>
  )
}

function menuOf(d: Detail): MenuAction[] {
  const open = isOpen(d)
  const actions: MenuAction[] = []
  if (open && !d.draft) {
    actions.push({
      id: 'merge-ways',
      title: t('Merge pull request'),
      image: 'arrow.triangle.merge',
      subactions: [
        { id: 'merge', title: t('Create a merge commit') },
        { id: 'squash', title: t('Squash and merge') },
        { id: 'rebase', title: t('Rebase and merge') },
      ],
    })
  }
  if (open) {
    actions.push(
      d.draft
        ? { id: 'ready', title: t('Ready for review'), image: 'arrow.triangle.pull' }
        : { id: 'draft', title: t('Convert to draft'), image: 'circle.dashed' },
    )
  }
  actions.push({ id: 'copy', title: t('Copy branch name'), image: 'doc.on.doc' })
  actions.push({ id: 'github', title: t('Review on GitHub'), image: 'safari' })
  actions.push({ id: 'ask', title: t('Ask'), image: 'bubble.left' })
  if (open)
    actions.push({
      id: 'close',
      title: t('Close pull request'),
      image: 'xmark.circle',
      attributes: { destructive: true },
    })
  else if (!isMerged(d)) actions.push({ id: 'reopen', title: t('Reopen pull request'), image: 'arrow.uturn.backward' })
  return actions
}

// ---------------------------------------------------------------------------
// The head

function Head({ repo, d }: { repo: string; d: Detail }) {
  const mark = stateMark(d.state, d.draft)
  const review: [string, Tone] | null =
    d.reviewDecision === 'APPROVED'
      ? [t('Approved'), 'success']
      : d.reviewDecision === 'CHANGES_REQUESTED'
        ? [t('Changes requested'), 'destructive']
        : d.reviewDecision === 'REVIEW_REQUIRED'
          ? [t('Review required'), 'warning']
          : null
  return (
    <View className="gap-2.5">
      <View className="flex-row flex-wrap items-center gap-1.5">
        <View className="flex-row items-center gap-1 rounded-full bg-secondary px-2.5 py-1">
          <Icon sf={mark.sf as never} md={mark.md as never} size={12} color={mark.tone} />
          <Text className={`text-xs font-semibold ${textTone(mark.tone)}`}>{mark.word}</Text>
        </View>
        <Text className="flex-shrink text-xs text-muted-foreground" numberOfLines={1}>
          {repo} #{d.number}
        </Text>
      </View>
      <Text selectable className="text-[21px] leading-7 font-semibold text-foreground">
        {d.title}
      </Text>
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1.5">
        {!!d.author && <Person login={d.author} />}
        {d.assignees.length > 0 && <Text className="text-sm text-faint">→</Text>}
        {d.assignees.map((a) => (
          <Person key={a} login={a} />
        ))}
      </View>
      <Text className="text-xs text-muted-foreground">
        {[
          d.createdAt ? tf('Created {}', agoLong(d.createdAt)) : '',
          d.updatedAt ? tf('Updated {}', agoLong(d.updatedAt)) : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
      {!!d.base && !!d.head && (
        <Pressable
          onPress={() => copyBranch(d)}
          className="flex-row items-center gap-1.5 self-start rounded-lg bg-secondary px-2.5 py-1.5 active:opacity-70"
          accessibilityLabel={t('Copy branch name')}
        >
          <Icon sf="arrow.triangle.branch" md="call-split" size={12} color="muted-foreground" />
          <Text className="flex-shrink text-xs text-foreground" numberOfLines={1}>
            {d.base} ← {d.head}
          </Text>
          <Icon sf="doc.on.doc" md="content-copy" size={11} color="faint" />
        </Pressable>
      )}
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-xs text-muted-foreground">{summaryOf(d.changedFiles, d.additions, d.deletions)}</Text>
        {review && <Chip label={review[0]} tone={review[1]} />}
        {d.labels.map((l) => (
          <Chip key={l} label={l} />
        ))}
      </View>
    </View>
  )
}

function Actions({ repo, d, externalUrl, onAsk }: { repo: string; d: Detail; externalUrl: string; onAsk: () => void }) {
  const open = isOpen(d)
  const conflicting = open && d.mergeable.toUpperCase() === 'CONFLICTING'
  return (
    <View className="gap-2.5">
      <View className="flex-row flex-wrap gap-2">
        {open && !d.draft && (
          <MenuView
            title={t('Merge options')}
            onPressAction={({ nativeEvent }) => confirm(repo, d, nativeEvent.event as PrAction)}
            actions={[
              {
                id: 'merge',
                title: t('Create a merge commit'),
                subtitle: t('All commits from this branch will be added to the base branch via a merge commit.'),
              },
              {
                id: 'squash',
                title: t('Squash and merge'),
                subtitle: t('The commits from this branch will be combined into one commit in the base branch.'),
              },
              {
                id: 'rebase',
                title: t('Rebase and merge'),
                subtitle: t('The commits from this branch will be rebased and added to the base branch.'),
              },
            ]}
          >
            <View
              className={`flex-row items-center gap-1.5 rounded-full px-4 py-2 ${conflicting ? 'bg-secondary' : 'bg-success'}`}
            >
              <Icon
                sf="arrow.triangle.merge"
                md="call-merge"
                size={14}
                color={conflicting ? 'muted-foreground' : '#ffffff'}
                weight="semibold"
              />
              <Text className={`text-sm font-semibold ${conflicting ? 'text-muted-foreground' : 'text-white'}`}>
                {t('Merge')}
              </Text>
              <Icon
                sf="chevron.down"
                md="expand-more"
                size={10}
                color={conflicting ? 'muted-foreground' : '#ffffff'}
                weight="semibold"
              />
            </View>
          </MenuView>
        )}
        {open && (
          <Outline
            label={d.draft ? t('Ready for review') : t('Convert to draft')}
            icon={
              d.draft
                ? { sf: 'arrow.triangle.pull', md: 'merge-type' }
                : { sf: 'circle.dashed', md: 'radio-button-unchecked' }
            }
            onPress={() => confirm(repo, d, d.draft ? 'ready' : 'draft')}
          />
        )}
        {!open && !isMerged(d) && (
          <Outline
            label={t('Reopen pull request')}
            icon={{ sf: 'arrow.uturn.backward', md: 'undo' }}
            onPress={() => confirm(repo, d, 'reopen')}
          />
        )}
        <Outline
          label={t('Review on GitHub')}
          icon={{ sf: 'safari', md: 'open-in-new' }}
          onPress={() => openUrl(externalUrl)}
        />
        <Outline label={t('Ask')} icon={{ sf: 'bubble.left', md: 'chat-bubble-outline' }} onPress={onAsk} />
        {open && (
          <Outline
            label={t('Close pull request')}
            icon={{ sf: 'xmark.circle', md: 'highlight-off' }}
            danger
            onPress={() => confirm(repo, d, 'close')}
          />
        )}
      </View>
      {conflicting && (
        <Text className="text-sm text-warning">{t('This branch has conflicts: resolve them before merging')}</Text>
      )}
    </View>
  )
}

function Outline({
  label,
  icon,
  danger,
  onPress,
}: {
  label: string
  icon: { sf: string; md: string }
  danger?: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      className="flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 active:bg-accent"
    >
      <Icon sf={icon.sf as never} md={icon.md as never} size={13} color={danger ? 'destructive' : 'foreground'} />
      <Text className={`text-sm ${danger ? 'text-destructive' : 'text-foreground'}`}>{label}</Text>
    </Pressable>
  )
}

// ---------------------------------------------------------------------------
// Summary

function Summary({
  repo,
  d,
  externalUrl,
  agentId,
  onAsk,
}: {
  repo: string
  d: Detail
  externalUrl: string
  agentId?: string
  onAsk: () => void
}) {
  const body = d.body.trim()
  return (
    <KeyboardAwareScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ gap: 20, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 64 }}
      bottomOffset={24}
      keyboardDismissMode="interactive"
    >
      <Head repo={repo} d={d} />
      <Actions repo={repo} d={d} externalUrl={externalUrl} onAsk={onAsk} />
      <View className="h-px bg-border" />
      {body ? (
        <Markdown text={body} agentId={agentId} />
      ) : (
        <Text className="text-sm text-muted-foreground">{t('No description')}</Text>
      )}
      {d.comments.length > 0 && (
        <View className="gap-4 border-t border-border pt-4">
          <Text className="text-xs font-medium text-muted-foreground uppercase">
            {tf('{} comments', d.comments.length)}
          </Text>
          {d.comments.map((c, i) => (
            <CommentView key={`${c.at}${i}`} c={c} agentId={agentId} />
          ))}
        </View>
      )}
      <CommentBox repo={repo} number={d.number} />
    </KeyboardAwareScrollView>
  )
}

function CommentView({ c, agentId }: { c: Comment; agentId?: string }) {
  const review: [string, Tone] | null =
    c.review === 'APPROVED'
      ? [t('approved'), 'success']
      : c.review === 'CHANGES_REQUESTED'
        ? [t('requested changes'), 'destructive']
        : c.review === 'COMMENTED'
          ? [t('reviewed'), 'muted-foreground']
          : null
  return (
    <View className="gap-1.5">
      <View className="flex-row flex-wrap items-center gap-2">
        <Person login={c.author} size={20} />
        {review && <Text className={`text-sm font-medium ${textTone(review[1])}`}>{review[0]}</Text>}
        <Text className="text-xs text-faint">{agoLong(c.at)}</Text>
      </View>
      {!!c.body.trim() && (
        <View className="pl-7">
          <Markdown text={c.body.trim()} agentId={agentId} />
        </View>
      )}
    </View>
  )
}

function CommentBox({ repo, number }: { repo: string; number: number }) {
  const [words, setWords] = useState('')
  const [sending, setSending] = useState(false)
  const send = async () => {
    const body = words.trim()
    if (!body || sending) return
    setSending(true)
    if (await commentOnPr(repo, number, body)) setWords('')
    setSending(false)
  }
  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3">
      <TextInput
        value={words}
        onChangeText={setWords}
        placeholder={t('Leave a comment')}
        placeholderTextColorClassName="accent-faint"
        multiline
        className="min-h-14 text-base text-foreground"
        textAlignVertical="top"
      />
      <View className="flex-row justify-end">
        <Pressable
          onPress={() => void send()}
          disabled={!words.trim() || sending}
          className={`flex-row items-center gap-1.5 rounded-full bg-primary px-4 py-2 ${!words.trim() || sending ? 'opacity-40' : 'active:opacity-80'}`}
        >
          {sending ? (
            <ActivityIndicator size="small" color="#ffffff" />
          ) : (
            <Icon sf="text.bubble" md="chat-bubble-outline" size={14} color="primary-foreground" />
          )}
          <Text className="text-sm font-semibold text-primary-foreground">{t('Comment')}</Text>
        </Pressable>
      </View>
    </View>
  )
}

// ---------------------------------------------------------------------------
// Code

function Code({ repo, number }: { repo: string; number: number }) {
  const answer = useGitHub((s) => s.data[diffKey(repo, number)])
  const files = useMemo(
    () => (answer?.ok ? parsePatch(typeof answer.data.patch === 'string' ? answer.data.patch : '') : []),
    [answer],
  )
  if (!answer) {
    return (
      <View className="flex-1 items-center justify-center gap-3 pb-24">
        <WorkingMark size={24} />
        <Text className="text-sm text-muted-foreground">{t('Loading changes…')}</Text>
      </View>
    )
  }
  if (!answer.ok) {
    return (
      <View className="items-center gap-3 px-8 pt-16">
        <Text className="text-center text-sm text-destructive">{answer.error}</Text>
        <Pressable
          onPress={() => loadDiff(repo, number, true)}
          className="rounded-full bg-secondary px-4 py-2 active:opacity-70"
        >
          <Text className="text-sm font-medium text-foreground">{t('Try again')}</Text>
        </Pressable>
      </View>
    )
  }
  if (!files.length) return <Message text={t('No changes')} />
  return (
    <View className="flex-1">
      {answer.data.truncated === true && (
        <Text className="px-4 py-2 text-sm text-warning">
          {t('This diff is long and was cut: GitHub has all of it')}
        </Text>
      )}
      <DiffView files={files} heads />
    </View>
  )
}

// ---------------------------------------------------------------------------
// Checks

function Checks({
  repo,
  d,
  checks,
  agentId,
  root,
}: {
  repo: string
  d: Detail
  checks: Check[] | null
  agentId?: string
  root?: string
}) {
  if (!checks) {
    return (
      <View className="flex-1 items-center justify-center gap-3 pb-24">
        <WorkingMark size={24} />
        <Text className="text-sm text-muted-foreground">{t('Loading checks…')}</Text>
      </View>
    )
  }
  if (!checks.length) return <Message text={t('No checks reported')} />
  const failing = checks.filter((c) => c.state === 'failed')
  // Somewhere to work on it: the conversation it came from, or its project here.
  const canFix = !!agentId || !!root
  return (
    <ScrollView className="flex-1" contentContainerClassName="gap-4 px-4 pt-4 pb-16">
      {failing.length > 0 && (
        <View className="flex-row items-center gap-3 rounded-xl bg-card p-3">
          <Icon sf="xmark.circle.fill" md="cancel" size={18} color="destructive" />
          <Text className="flex-1 text-sm text-foreground">{tf('{} checks failing', failing.length)}</Text>
          {canFix && (
            <Pressable
              onPress={() => fixWithAgent(fixPrompt(repo, d, failing), agentId, root)}
              className="flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 py-2 active:opacity-80"
            >
              <Icon sf="sparkles" md="auto-awesome" size={13} color="primary-foreground" />
              <Text className="text-sm font-semibold text-primary-foreground">{t('Fix with agent')}</Text>
            </Pressable>
          )}
        </View>
      )}
      <View className="overflow-hidden rounded-xl bg-card">
        {checks.map((c, i) => (
          <CheckRow key={`${c.workflow}/${c.name}/${i}`} c={c} divider={i > 0} />
        ))}
      </View>
    </ScrollView>
  )
}

function CheckRow({ c, divider }: { c: Check; divider: boolean }) {
  const [icon, tone, word]: [{ sf: string; md: string }, Tone, string] =
    c.state === 'passed'
      ? [{ sf: 'checkmark.circle.fill', md: 'check-circle' }, 'success', t('Passed')]
      : c.state === 'failed'
        ? [{ sf: 'xmark.circle.fill', md: 'cancel' }, 'destructive', t('Failed')]
        : c.state === 'running'
          ? [{ sf: 'circle.dotted', md: 'pending' }, 'warning', t('Running')]
          : [{ sf: 'minus.circle', md: 'remove-circle-outline' }, 'faint', t('Skipped')]
  return (
    <Pressable
      onPress={() => openUrl(c.url)}
      disabled={!c.url}
      className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${divider ? 'border-t border-border' : ''}`}
    >
      <Icon sf={icon.sf as never} md={icon.md as never} size={17} color={tone} />
      <View className="min-w-0 flex-1">
        <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
          {c.name}
        </Text>
        {!!c.workflow && (
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {c.workflow}
          </Text>
        )}
      </View>
      <Text className={`text-xs ${textTone(tone)}`}>{word}</Text>
      {!!c.url && <Icon sf="arrow.up.right.square" md="open-in-new" size={13} color="faint" />}
    </Pressable>
  )
}
