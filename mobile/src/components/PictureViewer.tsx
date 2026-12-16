// A picture full screen over black, as Photos shows one: pinch to zoom
// (iOS), a tap or the close button to go back.

import { Image } from 'expo-image'
import { Modal, Pressable, ScrollView, useWindowDimensions, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { t } from '@/lib/i18n'
import { Icon } from './Icon'

export function PictureViewer({ uri, onClose }: { uri: string | null; onClose: () => void }) {
  if (!uri) return null
  return <PictureViewerModal uri={uri} onClose={onClose} />
}

function PictureViewerModal({ uri, onClose }: { uri: string; onClose: () => void }) {
  const { width, height } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 bg-black">
        <ScrollView
          maximumZoomScale={6}
          minimumZoomScale={1}
          centerContent
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ width, height }}
        >
          <Pressable
            onPress={onClose}
            style={{ width, height }}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
          >
            <Image source={{ uri }} style={{ width, height }} contentFit="contain" />
          </Pressable>
        </ScrollView>
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
          className="absolute right-4 size-9 items-center justify-center rounded-full bg-white/20 active:opacity-60"
          style={{ top: insets.top + 8 }}
        >
          <Icon sf="xmark" md="close" size={15} weight="semibold" color="#ffffff" />
        </Pressable>
      </View>
    </Modal>
  )
}
