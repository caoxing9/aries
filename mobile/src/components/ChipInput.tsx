// The message box of a composer: what is typed, with its pictures, files
// `@` paths and other conversations as chips in the text where they were put, as the Mac's
// composer has them. Drawn natively (modules/aries-composer); the draft and
// its chips are the chat store's (`drafts`, `chips`). A chip tapped opens
// what it stands for: a picture full screen, an `@` file or folder in the
// workspace's files, a conversation (an uploaded file has nothing here to open yet).

import { File, Paths } from 'expo-file-system'
import { router } from 'expo-router'
import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react'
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
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { type ChipSpec, NativeComposer, type NativeComposerRef } from '../../modules/aries-composer'

const NO_KEYS: string[] = []
const NO_LIST: Attachment[] = []

/** A chip's name, its middle cut when long (as the Mac's). */
export function chipName(name: string): string {
  const chars = Array.from(name)
  return chars.length <= 24 ? name : `${chars.slice(0, 14).join('')}…${chars.slice(-9).join('')}`
}

/** A picture kept as base64 alone (pasted, or a queued message's) written out once, for its thumbnail. */
const written = new Map<string, string>()
function thumbOf(a: Extract<Attachment, { kind: 'image' }>): string | undefined {
  if (!a.uri.startsWith('data:')) return a.uri
  const hit = written.get(a.id)
  if (hit) return hit
  try {
    const ext = a.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
    const file = new File(Paths.cache, `chip-${a.id}.${ext}`)
    if (!file.exists) file.writeSync(a.data, { encoding: 'base64' })
    written.set(a.id, file.uri)
    return file.uri
  } catch {
    return undefined
  }
}

function specOf(key: string, byId: Map<string, Attachment>, title?: string): ChipSpec {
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
  if (a.kind === 'image') return { key, label: chipName(a.name), icon: 'image', thumb: thumbOf(a), copy }
  return {
    key,
    label: chipName(a.name),
    icon: 'file',
    dim: a.status === 'uploading',
    failed: a.status === 'failed',
    copy,
  }
}

export interface ChipInputRef {
  focus(): void
  blur(): void
}

export const ChipInput = forwardRef<
  ChipInputRef,
  {
    chatKey: string
    placeholder: string
    minHeight: number
    maxHeight: number
    insetX?: number
    insetY?: number
    autoFocus?: boolean
    /** Where the caret is, as it moves. */
    onCaret?: (at: number) => void
    /** The workspace an `@` chip's path is in, and its folder: tapped, the chip opens there. */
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
  // The names of the conversations its chips stand for, one a chip (as text: the same names, no new render).
  const names = useApp((s) =>
    JSON.stringify(keys.map((k) => (k.startsWith('c:') ? (s.agents[k.slice(2)]?.title ?? '') : ''))),
  )
  const c = useColors()
  const native = useRef<NativeComposerRef>(null)
  // The native box's edits, counted: what is sent back older than its last edit, it leaves alone.
  const count = useRef(0)
  const [height, setHeight] = useState(minHeight)
  const [picture, setPicture] = useState<string | null>(null)

  useImperativeHandle(ref, () => ({
    focus: () => void native.current?.focus(),
    blur: () => void native.current?.blur(),
  }))

  const chips = useMemo(() => {
    const byId = new Map(attachments.map((a) => [a.id, a]))
    const titles = JSON.parse(names) as string[]
    return keys.map((k, i) => specOf(k, byId, titles[i]))
  }, [keys, attachments, names])

  // The keyboard goes down first: it would stay over the picture, and over the screen pushed.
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
    const uri = a?.kind === 'image' ? thumbOf(a) : undefined
    if (!uri) return
    void native.current?.blur()
    setPicture(uri)
  }

  return (
    <>
      <NativeComposer
        // @ts-expect-error The native view's functions, on its ref.
        ref={native}
        style={{ height: Math.min(Math.max(height, minHeight), maxHeight) }}
        content={JSON.stringify({ text, chips, count: count.current, caret })}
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
})
