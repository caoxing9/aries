import * as Haptics from '@/lib/haptics'
import { Image } from 'expo-image'
import * as MediaLibrary from 'expo-media-library/legacy'
import { memo, type ReactNode, useEffect, useState } from 'react'
import { AppState, Pressable, Text, View } from 'react-native'
import { create } from 'zustand'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { prepareImageAttachment } from './imageResize'
import { addImage, useChat } from './store'

const FRESH_MS = 60_000
const SHOWN_MS = 30_000
const PHOTO_W = 56
const PHOTO_H = 76
const MAX_OFFERED = 100

interface Offer {
  id: string
  uri: string
  screenshot: boolean
}

const useOffer = create<{ offer: Offer | null }>(() => ({ offer: null }))
const offered = new Set<string>()
let hide: ReturnType<typeof setTimeout> | undefined

function rememberOffered(id: string): void {
  offered.add(id)
  while (offered.size > MAX_OFFERED) {
    const oldest = offered.values().next().value
    if (oldest === undefined) break
    offered.delete(oldest)
  }
}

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
    rememberOffered(asset.id)
    if (hide) clearTimeout(hide)
    useOffer.setState({
      offer: { id: asset.id, uri: asset.uri, screenshot: !!asset.mediaSubtypes?.includes('screenshot') },
    })
    hide = setTimeout(dismiss, SHOWN_MS)
  } catch {}
}

export async function askForRecentPhotos(): Promise<void> {
  try {
    const permission = await MediaLibrary.getPermissionsAsync(false, ['photo'])
    if (permission.status === 'undetermined' && permission.canAskAgain)
      await MediaLibrary.requestPermissionsAsync(false, ['photo'])
  } catch {}
}

async function attach(key: string, offer: Offer): Promise<void> {
  const info = await MediaLibrary.getAssetInfoAsync(offer.id)
  const source = info.localUri ?? info.uri
  const png = offer.screenshot || /\.png$/i.test(info.filename ?? '')
  try {
    const prepared = await prepareImageAttachment({
      uri: source,
      width: info.width,
      height: info.height,
      name: offer.screenshot ? 'screenshot.png' : png ? 'photo.png' : 'photo.jpg',
      mime: png ? 'image/png' : undefined,
      screenshot: offer.screenshot,
    })
    addImage(key, prepared)
  } catch {
    throw new Error(t('Could not read the photo'))
  }
}

export const RecentPhoto = memo(function RecentPhoto({ chatKey, children }: { chatKey: string; children: ReactNode }) {
  const offer = useOffer((s) => s.offer)
  const [busy, setBusy] = useState(false)
  const hasDraft = useChat((s) => Boolean(s.drafts[chatKey]))

  useEffect(() => {
    void look()
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') void look()
    })
    let library: { remove: () => void } | undefined
    try {
      library = MediaLibrary.addListener(() => void look())
    } catch {}
    return () => {
      app.remove()
      library?.remove()
    }
  }, [])

  useEffect(() => {
    if (hasDraft) dismiss()
  }, [hasDraft])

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
})
