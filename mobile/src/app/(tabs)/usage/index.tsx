import { Stack, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { RefreshControl, ScrollView, View } from 'react-native'
import { withHostChip } from '@/components/TabStack'
import { HistorySection, LimitsSection } from '@/features/usage/components'
import { refreshIfStale, refreshUsage, useUsage } from '@/features/usage/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

export default function Usage() {
  useZh()
  const open = useApp((s) => s.conn.status === 'open')
  const busy = useUsage((s) => s.reading || s.loadingLimits)
  const [pulled, setPulled] = useState(false)
  useEffect(() => {
    if (!busy) setPulled(false)
  }, [busy])
  useFocusEffect(
    useCallback(() => {
      if (open) refreshIfStale()
    }, [open]),
  )
  useEffect(() => {
    if (open) refreshIfStale(5_000)
  }, [open])
  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Usage'),
          ...withHostChip(),
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="pb-32"
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            onRefresh={() => {
              setPulled(true)
              refreshUsage()
            }}
          />
        }
      >
        <View className="pt-2">
          <HistorySection />
          <LimitsSection />
        </View>
      </ScrollView>
    </View>
  )
}
