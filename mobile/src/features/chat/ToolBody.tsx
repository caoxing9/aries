// A tool call's detail, laid out by what the call was (the Mac app's
// ToolBody): a command and its output, a file's content, an edit's diff,
// a search's results, a page fetched, a sub-agent's task.

import * as Clipboard from 'expo-clipboard'
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { isCut, withoutMark } from '@aries/core/conversation'
import { type DiffLine, diffEntriesOf } from '@aries/core/diff'
import type { Item } from '@aries/core/timeline'
import { Icon } from '@/components/Icon'
import { session } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

/** Long outputs are cut here: the agent has the whole of it. */
const MAX_CHARS = 20_000
const clip = (s: string) => (s.length <= MAX_CHARS ? s : `${s.slice(0, MAX_CHARS)}\n…`)
const str = (d: Json, k: string): string | undefined =>
  typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined

function Panel({ title, copy, children }: { title: string; copy?: string; children: React.ReactNode }) {
  return (
    <View className="overflow-hidden rounded-xl border border-border bg-secondary">
      <View className="h-8 flex-row items-center border-b border-border pr-1 pl-3">
        <Text className="flex-1 text-xs font-semibold text-muted-foreground">{title}</Text>
        {copy !== undefined && (
          <Pressable
            hitSlop={6}
            // Android's ripple, the button having no pressed look of its own (iOS ignores it).
            android_ripple={{ borderless: true, radius: 14 }}
            onPress={() => void Clipboard.setStringAsync(copy).then(() => notify('Copied'))}
            className="size-7 items-center justify-center"
          >
            <Icon sf="doc.on.doc" md="content-copy" size={13} color="muted-foreground" />
          </Pressable>
        )}
      </View>
      {children}
    </View>
  )
}

function Code({ title, text }: { title: string; text: string }) {
  const s = clip(text)
  return (
    <Panel title={title} copy={s}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable className="px-3 py-2 font-mono text-xs leading-[18px] text-foreground">
          {s}
        </Text>
      </ScrollView>
    </Panel>
  )
}

function Diff({ list }: { list: DiffLine[] }) {
  let chars = 0
  const shown: DiffLine[] = []
  let cut = false
  for (const line of list) {
    chars += line.text.length
    if (chars > MAX_CHARS) {
      cut = true
      break
    }
    shown.push(line)
  }
  return (
    <Panel title={t('Changes')}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View className="py-1">
          {shown.map((line, i) => (
            <Text
              key={i}
              selectable
              className={`px-3 font-mono text-xs leading-[18px] ${
                line.kind === 'add'
                  ? 'bg-success/10 text-success'
                  : line.kind === 'del'
                    ? 'bg-destructive/10 text-destructive'
                    : line.kind === 'hunk' || line.kind === 'meta'
                      ? 'text-muted-foreground'
                      : 'text-foreground'
              }`}
            >
              {line.text || ' '}
            </Text>
          ))}
          {cut && <Text className="px-3 font-mono text-xs leading-[18px] text-muted-foreground">…</Text>}
        </View>
      </ScrollView>
    </Panel>
  )
}

function Path({ path }: { path: string }) {
  return (
    <Text selectable className="font-mono text-xs text-foreground">
      {path}
    </Text>
  )
}

function artifactOf(d: Json): { summary: string; userFacing: boolean; requestFeedback: boolean } | null {
  const a = d.artifact as Json | undefined
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null
  const summary = typeof a.summary === 'string' ? a.summary.trim() : ''
  const userFacing = a.userFacing === true
  const requestFeedback = a.requestFeedback === true
  if (!summary && !userFacing && !requestFeedback) return null
  return { summary, userFacing, requestFeedback }
}

function ArtifactCallout({
  artifact,
}: {
  artifact: { summary: string; userFacing: boolean; requestFeedback: boolean }
}) {
  return (
    <View className="gap-1.5 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2">
      <View className="flex-row flex-wrap items-center gap-1.5">
        <Icon sf="sparkles" md="auto-awesome" size={13} color="primary" />
        <Text className="text-xs font-semibold text-primary">{t('Artifact')}</Text>
        {artifact.requestFeedback && (
          <View className="rounded-full bg-primary/15 px-2 py-0.5">
            <Text className="text-[10px] font-semibold text-primary">{t('Feedback requested')}</Text>
          </View>
        )}
      </View>
      {!!artifact.summary && (
        <Text selectable className="text-xs leading-[18px] text-foreground">
          {artifact.summary}
        </Text>
      )}
    </View>
  )
}

interface BodyProps {
  tool: Tool
  agentId: string
  subagents?: { id: string; title: string }[]
}

/** A call's detail: its long output, cut when the conversation was loaded, asked for whole now that it is open. */
export function ToolBody({ tool, ...rest }: BodyProps) {
  const [whole, setWhole] = useState<{ of: Tool['detail']; tool: Tool } | null>(null)
  const [failed, setFailed] = useState(false)
  const cut = isCut(tool)
  const { agentId } = rest
  const load = () => {
    const from = session()
    if (!cut || !from) return
    let gone = false
    setFailed(false)
    from.wholeTool(agentId, tool).then(
      (item) => !gone && setWhole({ of: tool.detail, tool: item }),
      () => !gone && setFailed(true),
    )
    return () => {
      gone = true
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `tool.detail` is what is asked for
  useEffect(load, [tool.detail, cut, agentId])
  if (!cut) return <ToolDetail tool={tool} {...rest} />
  if (whole?.of === tool.detail) return <ToolDetail tool={whole.tool} {...rest} />
  return (
    <View className="gap-3">
      <ToolDetail tool={withoutMark(tool)} {...rest} />
      {failed ? (
        <Pressable onPress={load} className="flex-row items-center gap-2 py-1">
          <Text className="text-xs text-muted-foreground">{t('Could not load the whole output')}</Text>
          <Text className="text-xs text-primary">{t('Try again')}</Text>
        </Pressable>
      ) : (
        <Text className="text-xs text-muted-foreground">{t('Loading the whole output…')}</Text>
      )}
    </View>
  )
}

/** Laid out by what the call was. */
function ToolDetail({ tool, agentId, subagents = [] }: BodyProps) {
  const d = tool.detail
  const parts: React.ReactNode[] = []
  switch (tool.detailType) {
    case 'shell': {
      const cmd = str(d, 'command')
      const out = str(d, 'output')
      if (cmd) parts.push(<Code key="c" title={t('Command')} text={`$ ${cmd}`} />)
      if (out) parts.push(<Code key="o" title={t('Output')} text={out} />)
      const code = typeof d.exitCode === 'number' ? d.exitCode : 0
      if (code !== 0)
        parts.push(
          <Text
            key="x"
            className="self-start rounded-md bg-destructive/10 px-2 py-0.5 text-xs font-semibold text-destructive"
          >
            {tf('Exit code {}', code)}
          </Text>,
        )
      break
    }
    case 'read': {
      const path = str(d, 'filePath')
      const content = str(d, 'content')
      if (path) parts.push(<Path key="p" path={path} />)
      if (content) parts.push(<Code key="c" title={t('Content')} text={content} />)
      break
    }
    case 'write': {
      const path = str(d, 'filePath')
      const artifact = artifactOf(d)
      const diffEntries = str(d, 'unifiedDiff') ? diffEntriesOf(d) : []
      const content = str(d, 'content')
      if (artifact) parts.push(<ArtifactCallout key="a" artifact={artifact} />)
      if (path) parts.push(<Path key="p" path={path} />)
      if (diffEntries.length) parts.push(<Diff key="d" list={diffEntries} />)
      else if (content) parts.push(<Code key="c" title={t('Content')} text={content} />)
      break
    }
    case 'edit': {
      const path = str(d, 'filePath')
      const artifact = artifactOf(d)
      if (artifact) parts.push(<ArtifactCallout key="a" artifact={artifact} />)
      if (path) parts.push(<Path key="p" path={path} />)
      const all = diffEntriesOf(d)
      if (all.length) parts.push(<Diff key="d" list={all} />)
      break
    }
    case 'search': {
      const q = str(d, 'query')
      if (q) parts.push(<Code key="q" title={t('Query')} text={q} />)
      const files = Array.isArray(d.filePaths) ? d.filePaths.filter((f): f is string => typeof f === 'string') : []
      const webs = Array.isArray(d.webResults)
        ? (d.webResults as Json[]).filter((r) => typeof r?.title === 'string' && typeof r?.url === 'string')
        : []
      if (files.length) parts.push(<Code key="r" title={t('Results')} text={files.join('\n')} />)
      if (webs.length)
        parts.push(
          <Panel key="w" title={t('Results')}>
            <View className="gap-2 px-3 py-2">
              {webs.map((r, i) => (
                <View key={i} className="gap-px">
                  <Text className="text-xs text-foreground" numberOfLines={1}>
                    {String(r.title)}
                  </Text>
                  <Text className="font-mono text-[11px] text-muted-foreground" numberOfLines={1}>
                    {String(r.url)}
                  </Text>
                </View>
              ))}
            </View>
          </Panel>,
        )
      const content = str(d, 'content')
      if (!files.length && content) parts.push(<Code key="c" title={t('Content')} text={content} />)
      break
    }
    case 'fetch': {
      const url = str(d, 'url')
      const result = str(d, 'result')
      if (url) parts.push(<Path key="u" path={url} />)
      if (result) parts.push(<Code key="r" title={t('Result')} text={result} />)
      break
    }
    case 'workflow': {
      const desc = str(d, 'description')
      const scriptPath = str(d, 'scriptPath')
      const out = str(d, 'output')
      if (desc)
        parts.push(
          <Text key="desc" selectable className="text-sm leading-5 text-foreground">
            {desc}
          </Text>,
        )
      if (scriptPath) parts.push(<Path key="sp" path={scriptPath} />)
      if (out) parts.push(<Code key="o" title={t('Output')} text={out} />)
      break
    }
    case 'sub_agent':
    case 'plain_text': {
      const s = str(d, 'description') ?? str(d, 'text') ?? str(d, 'title')
      if (s)
        parts.push(
          <Text key="s" selectable className="text-sm leading-5 text-foreground">
            {s}
          </Text>,
        )
      if (tool.detailType === 'sub_agent' && subagents.length === 1)
        parts.push(
          <Pressable
            key="l"
            onPress={() => router.push({ pathname: '/subagent', params: { parentId: agentId, id: subagents[0].id } })}
            className="flex-row items-center gap-1 self-start py-1"
          >
            <Text className="text-sm text-primary">{t('Open conversation')}</Text>
            <Icon sf="arrow.up.right" md="open-in-new" size={12} color="primary" />
          </Pressable>,
        )
      else if (tool.detailType === 'sub_agent' && subagents.length > 1)
        parts.push(
          <View key="l" className="flex-row flex-wrap gap-3 py-1">
            {subagents.map((s) => (
              <Pressable
                key={s.id}
                onPress={() => router.push({ pathname: '/subagent', params: { parentId: agentId, id: s.id } })}
                className="flex-row items-center gap-1"
              >
                <Text className="text-sm text-primary">{s.title}</Text>
                <Icon sf="arrow.up.right" md="open-in-new" size={12} color="primary" />
              </Pressable>
            ))}
          </View>,
        )
      break
    }
    default:
      if (Object.keys(d).length) parts.push(<Code key="d" title={t('Detail')} text={JSON.stringify(d, null, 2)} />)
  }
  if (tool.error !== undefined)
    parts.push(
      <View key="e" className="flex-row gap-2 rounded-xl bg-destructive/10 px-3 py-2">
        <Icon sf="exclamationmark.circle" md="error-outline" size={14} color="destructive" />
        <Text selectable className="flex-1 text-xs text-destructive">
          {tool.error}
        </Text>
      </View>,
    )
  return <View className="gap-3">{parts}</View>
}
