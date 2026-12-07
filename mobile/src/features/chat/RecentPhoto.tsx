// The photo or screenshot just taken, offered over the message box to send
// (as WeChat's 你可能要发送的照片): on coming back to the app, on a
// composer showing, and as the library changes while the app is open, the
// newest photo of the last minute, each once. Only with access to the
// library (asked the first time Photo Library is picked); none, no offer.

import * as Haptics from '@/lib/haptics'
import { Image } from 'expo-image'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import * as MediaLibrary from 'expo-media-library/legacy'
import { type ReactNode, useEffect, useState } from 'react'
import { AppState, Pressable, Text, View } from 'react-native'
import { create } from 'zustand'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { addImage, useChat } from './store'

/** How new a photo is to be offered. */
const FRESH_MS = 60_000
/** How long an offer stays. */
const SHOWN_MS = 30_000
/** The thumbnail: small, as it floats over what is above the message box. */
const PHOTO_W = 56
const PHOTO_H = 76

interface Offer {
  id: string
  uri: string
  screenshot: boolean
}

const useOffer = create<{ offer: Offer | null }>(() => ({ offer: null }))
/** The photos offered once: not again, sent or not. */
const offered = new Set<string>()
let hide: ReturnType<typeof setTimeout> | undefined

const dismiss = () => {
  if (hide) clearTimeout(hide)
  useOffer.setState({ offer: null })
}

async function look(): Promise<void> {
  try {
    const permission = await MediaLibrary.getPermissionsAsync(false, ['photo'])
    if (!permission.granted) return
    const page = await MediaLibrary.getAssetsAsync({
      first: 1,
      mediaType: MediaLibrary.MediaType.photo,
      sortBy: [[MediaLibrary.SortBy.creationTime, false]],
      createdAfter: Date.now() - FRESH_MS,
    })
    const asset = page.assets[0]
    if (!asset || offered.has(asset.id)) return
    offered.add(asset.id)
    if (hide) clearTimeout(hide)
    useOffer.setState({
      offer: { id: asset.id, uri: asset.uri, screenshot: !!asset.mediaSubtypes?.includes('screenshot') },
    })
    hide = setTimeout(dismiss, SHOWN_MS)
  } catch {
    // The library unreadable now: no offer.
  }
}

/** Access to the library, asked once (the first time Photo Library is picked), for the offer above. */
export async function askForRecentPhotos(): Promise<void> {
  try {
    const permission = await MediaLibrary.getPermissionsAsync(false, ['photo'])
    if (permission.status === 'undetermined' && permission.canAskAgain)
      await MediaLibrary.requestPermissionsAsync(false, ['photo'])
  } catch {
    // Not asked: Photo Library works without it.
  }
}

/** The photo as an attachment of draft `key`: a screenshot as PNG (sharp text), else JPEG. */
async function attach(key: string, offer: Offer): Promise<void> {
  const info = await MediaLibrary.getAssetInfoAsync(offer.id)
  const source = info.localUri ?? info.uri
  const image = await ImageManipulator.manipulate(source).renderAsync()
  const png = offer.screenshot
  const out = await image.saveAsync({ format: png ? SaveFormat.PNG : SaveFormat.JPEG, compress: 0.8, base64: true })
  if (!out.base64) throw new Error(t('Could not read the photo'))
  addImage(key, {
    name: png ? 'screenshot.png' : 'photo.jpg',
    mime: png ? 'image/png' : 'image/jpeg',
    data: out.base64,
    uri: out.uri,
  })
}

/**
 * Around a composer bar: the photo just taken floats over its right end, a tap
 * adding it to the draft. Out of the layout, so nothing above it moves.
 */
export function RecentPhoto({ chatKey, children }: { chatKey: string; children: ReactNode }) {
  const offer = useOffer((s) => s.offer)
  const [busy, setBusy] = useState(false)
  const draft = useChat((s) => s.drafts[chatKey] ?? '')

  useEffect(() => {
    void look()
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') void look()
    })
    let library: { remove: () => void } | undefined
    try {
      library = MediaLibrary.addListener(() => void look())
    } catch {
      // No listener without access: coming back to the app still looks.
    }
    return () => {
      app.remove()
      library?.remove()
    }
  }, [])

  // Writing the message is the answer: the offer goes.
  useEffect(() => {
    if (draft) dismiss()
  }, [draft])

  return (
    <View>
      {children}
      {offer && (
        <View
          className="absolute right-4 gap-1 rounded-xl border border-border bg-card p-1.5 shadow-sm"
          style={{ bottom: '100%', marginBottom: 9, width: PHOTO_W + 14 }}
        >
          <Text className="text-center text-[10px] leading-3 text-muted-foreground" numberOfLines={3}>
            {t('Photo you may want to send')}
          </Text>
          <Pressable
            disabled={busy}
            onPress={() => {
              void Haptics.selectionAsync()
              setBusy(true)
              attach(chatKey, offer)
                .then(dismiss)
                .catch((error: Error) => notify(error.message, 'error'))
                .finally(() => setBusy(false))
            }}
            accessibilityRole="button"
            accessibilityLabel={t('Add the photo just taken')}
            className={busy ? 'opacity-50' : 'active:opacity-70'}
          >
            <Image
              source={{ uri: offer.uri }}
              style={{ width: PHOTO_W, height: PHOTO_H, borderRadius: 8 }}
              contentFit="cover"
            />
          </Pressable>
          {/* The bubble's tail, down to the message box (as WeChat's): a square turned, half of it under the card. */}
          <View
            pointerEvents="none"
            className="absolute size-2.5 border-b border-r border-border bg-card"
            style={{ bottom: -5, right: 14, transform: [{ rotate: '45deg' }] }}
          />
          <Pressable
            onPress={dismiss}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            className="absolute -right-1.5 -top-1.5 size-5 items-center justify-center rounded-full border border-border bg-card active:opacity-60"
          >
            <Icon sf="xmark" md="close" size={8} color="faint" weight="semibold" />
          </Pressable>
        </View>
      )}
    </View>
  )
}
