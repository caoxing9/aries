import { router } from 'expo-router'
import { forwardRef, memo, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { PictureViewer } from '@/components/PictureViewer'
import {
  type Attachment,
  addImage,
  bracketName,
  chipOf,
  draftTyped,
  mentionPath,
  noteCaret,
  useChat,
} from '@/features/chat/store'
import { useApp } from '@/lib/app'
import { getCachedChipThumb, writeChipThumb } from '@/lib/chipThumbs'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { type ChipSpec, NativeComposer, type NativeComposerRef } from '../../modules/aries-composer'

const NO_KEYS: string[] = []
const NO_LIST: Attachment[] = []

export function chipName(name: string): string {
  const chars = Array.from(name)
  return chars.length <= 24 ? name : `${chars.slice(0, 14).join('')}…${chars.slice(-9).join('')}`
}

function thumbOf(a: Extract<Attachment, { kind: 'image' }>): string | undefined {
  if (!a.uri.startsWith('data:')) return a.uri
  return getCachedChipThumb(a.id)
}

function ensureThumbFile(a: Extract<Attachment, { kind: 'image' }>): Promise<string | undefined> {
  if (!a.uri.startsWith('data:')) return Promise.resolve(a.uri)
  return writeChipThumb(a.id, a.mime, a.data)
}

function specOf(
  key: string,
  byId: Map<string, Attachment>,
  title: string | undefined,
  thumbs: Record<string, string>,
): ChipSpec {
  const chip = chipOf(key)
  if (chip?.kind === 'conversation') {
    const name = title || t('Conversation')
    return { key, label: chipName(name), icon: 'bot', mention: true, copy: `《${name}》` }
  }
  if (chip?.kind === 'mention') {
    const tail = chip.path.replace(/\/+$/, '').split('/').pop() || chip.path
    return {
      key,
      label: chipName(chip.dir ? `${tail}/` : tail),
      icon: chip.dir ? 'folder' : 'file',
      mention: true,
      mono: true,
      copy: `@${chip.path}`,
    }
  }
  const a = chip ? byId.get(chip.id) : undefined
  if (!a) return { key, label: '…', icon: 'file', copy: '' }
  const copy = `[${bracketName(a.name)}]`
  if (a.kind === 'image')
    return { key, label: chipName(a.name), icon: 'image', thumb: thumbOf(a) ?? thumbs[a.id], copy }
  return {
    key,
    label: chipName(a.name),
    icon: 'file',
    dim: a.status === 'uploading',
    failed: a.status === 'failed',
    copy,
  }
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameSpec(a: ChipSpec | undefined, b: ChipSpec): boolean {
  return (
    !!a &&
    a.key === b.key &&
    a.label === b.label &&
    a.icon === b.icon &&
    a.thumb === b.thumb &&
    a.mention === b.mention &&
    a.mono === b.mono &&
    a.dim === b.dim &&
    a.failed === b.failed &&
    a.copy === b.copy
  )
}

export interface ChipInputRef {
  focus(): void
  blur(): void
}

export const ChipInput = memo(
  forwardRef<
    ChipInputRef,
    {
      chatKey: string
      placeholder: string
      minHeight: number
      maxHeight: number
      insetX?: number
      insetY?: number
      autoFocus?: boolean
      onCaret?: (at: number) => void
      workspaceId?: string
      cwd?: string
    }
  >(function ChipInput(
    { chatKey, placeholder, minHeight, maxHeight, insetX = 6, insetY = 6, autoFocus, onCaret, workspaceId, cwd },
    ref,
  ) {
    const text = useChat((s) => s.drafts[chatKey] ?? '')
    const keys = useChat((s) => s.chips[chatKey] ?? NO_KEYS)
    const caret = useChat((s) => s.carets[chatKey])
    const attachments = useChat((s) => s.attachments[chatKey] ?? NO_LIST)
    const convIds = useMemo(() => {
      const ids: string[] = []
      for (const k of keys) if (k.startsWith('c:')) ids.push(k.slice(2))
      return ids
    }, [keys])
    const convTitles = useApp((s) => {
      if (convIds.length === 0) return ''
      let out = ''
      for (let i = 0; i < convIds.length; i++) {
        if (i > 0) out += '\u0000'
        out += s.agents[convIds[i]]?.title ?? ''
      }
      return out
    })
    const c = useColors()
    const native = useRef<NativeComposerRef>(null)
    const count = useRef(0)
    const mountedRef = useRef(true)
    const [height, setHeight] = useState(minHeight)
    const [picture, setPicture] = useState<string | null>(null)
    const [thumbs, setThumbs] = useState<Record<string, string>>({})

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    useEffect(() => {
      const pending = attachments.filter(
        (a): a is Extract<Attachment, { kind: 'image' }> =>
          a.kind === 'image' && a.uri.startsWith('data:') && !getCachedChipThumb(a.id),
      )
      if (!pending.length) return
      let live = true
      void Promise.all(pending.map(async (a) => [a.id, await ensureThumbFile(a)] as const)).then((results) => {
        if (!live) return
        const resolved = results.filter((entry): entry is readonly [string, string] => !!entry[1])
        if (!resolved.length) return
        setThumbs((prev) => {
          const next = { ...prev }
          for (const [id, uri] of resolved) next[id] = uri
          return next
        })
      })
      return () => {
        live = false
      }
    }, [attachments])

    useImperativeHandle(ref, () => ({
      focus: () => void native.current?.focus(),
      blur: () => void native.current?.blur(),
    }))

    const chips = useMemo(() => {
      const byId = new Map(attachments.map((a) => [a.id, a]))
      const titleList = convIds.length > 0 ? convTitles.split('\u0000') : NO_KEYS
      let convIdx = 0
      return keys.map((k) => {
        const title = k.startsWith('c:') ? titleList[convIdx++] : undefined
        return specOf(k, byId, title, thumbs)
      })
    }, [keys, attachments, convIds.length, convTitles, thumbs])

    const nativeEchoRef = useRef<{ chatKey: string; text: string; keys: string[] } | null>(null)
    const sentRef = useRef<{
      chatKey: string
      content: string
      caret: number | undefined
      specs: Map<string, ChipSpec>
    }>({ chatKey: '', content: '', caret: undefined, specs: new Map() })

    const content = useMemo(() => {
      const sent = sentRef.current
      const echo = nativeEchoRef.current
      const sameKey = sent.chatKey === chatKey
      if (
        sameKey &&
        sent.content &&
        echo &&
        echo.chatKey === chatKey &&
        echo.text === text &&
        sameStrings(echo.keys, keys) &&
        sent.caret === caret &&
        chips.every((spec) => sameSpec(sent.specs.get(spec.key), spec))
      ) {
        return sent.content
      }
      const next = JSON.stringify({ text, chips, count: count.current, caret })
      const specs = sameKey ? sent.specs : new Map<string, ChipSpec>()
      for (const spec of chips) specs.set(spec.key, spec)
      sentRef.current = { chatKey, content: next, caret, specs }
      nativeEchoRef.current = null
      return next
    }, [chatKey, text, keys, chips, caret])

    const open = (key: string) => {
      const chip = chipOf(key)
      if (chip?.kind === 'conversation') {
        void native.current?.blur()
        router.push({ pathname: '/chat/[agentId]', params: { agentId: chip.id } })
        return
      }
      if (chip?.kind === 'mention') {
        if (!workspaceId) return
        void native.current?.blur()
        const path = mentionPath(cwd, chip.path)
        if (chip.dir) router.push({ pathname: '/files/[workspaceId]', params: { workspaceId, dir: path } })
        else router.push({ pathname: '/file', params: { workspaceId, path } })
        return
      }
      const a = chip ? attachments.find((x) => x.id === chip.id) : undefined
      if (!a || a.kind !== 'image') return
      const uri = thumbOf(a)
      if (uri) {
        void native.current?.blur()
        setPicture(uri)
      } else {
        void ensureThumbFile(a).then((fileUri) => {
          if (!mountedRef.current || !fileUri) return
          void native.current?.blur()
          setPicture(fileUri)
        })
      }
    }

    return (
      <>
        <NativeComposer
          // @ts-expect-error
          ref={native}
          style={{ height: Math.min(Math.max(height, minHeight), maxHeight) }}
          content={content}
          placeholder={placeholder}
          fontSize={16}
          lineHeight={22}
          insetX={insetX}
          insetY={insetY}
          textColor={c.foreground}
          placeholderColor={c.faint}
          primaryColor={c.primary}
          mutedColor={c['muted-foreground']}
          destructiveColor={c.destructive}
          autoFocus={autoFocus}
          onChangeContent={(e) => {
            count.current = e.nativeEvent.count
            nativeEchoRef.current = { chatKey, text: e.nativeEvent.text, keys: e.nativeEvent.keys }
            draftTyped(chatKey, e.nativeEvent.text, e.nativeEvent.keys)
          }}
          onSelectRange={(e) => {
            noteCaret(chatKey, e.nativeEvent.end)
            onCaret?.(e.nativeEvent.end)
          }}
          onHeight={(e) => setHeight(e.nativeEvent.height)}
          onPasteImage={(e) =>
            addImage(chatKey, {
              name: e.nativeEvent.name,
              mime: e.nativeEvent.mime,
              data: e.nativeEvent.data,
              uri: e.nativeEvent.uri,
            })
          }
          onPressChip={(e) => open(e.nativeEvent.key)}
        />
        <PictureViewer uri={picture} onClose={() => setPicture(null)} />
      </>
    )
  }),
)
