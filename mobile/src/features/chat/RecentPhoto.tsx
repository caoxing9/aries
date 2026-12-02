// The photo or screenshot just taken, offered over the message box to send
// (as WeChat's 你可能要发送的照片): on coming back to the app, on a
// composer showing, and as the library changes while the app is open, the
// newest photo of the last minute, each once. Only with access to the
// library (asked the first time Photo Library is picked); none, no offer.

import * as Haptics from 'expo-haptics'
import { Image } from 'expo-image'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import * as MediaLibrary from 'expo-media-library/legacy'
import { useEffect, useState } from 'react'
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

/** Over a composer: the photo just taken, a tap adding it to the draft. */
export function RecentPhoto({ chatKey }: { chatKey: string }) {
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

  if (!offer) return null
  return (
    <View className="mx-7 mb-2 flex-row">
      <View className="gap-1.5 rounded-2xl border border-border bg-card p-2 shadow-sm">
        <View className="flex-row items-center gap-2 pl-1">
          <Text className="text-xs font-medium text-muted-foreground">{t('Photo you may want to send')}</Text>
          <Pressable
            onPress={dismiss}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            className="active:opacity-60"
          >
            <Icon sf="xmark" md="close" size={11} color="faint" weight="semibold" />
          </Pressable>
        </View>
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
          <Image source={{ uri: offer.uri }} style={{ width: 96, height: 128, borderRadius: 10 }} contentFit="cover" />
        </Pressable>
      </View>
    </View>
  )
}
