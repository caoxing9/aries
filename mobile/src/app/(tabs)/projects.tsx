import { ScrollView, View } from 'react-native'
import { LargeHeader } from '@/components/Header'
import { HostChip } from '@/components/HostChip'
import { t, useZh } from '@/lib/i18n'

export default function Projects() {
  useZh()
  return (
    <View className="flex-1 bg-grouped">
      <ScrollView>
        <LargeHeader title={t('Projects')} trailing={<HostChip />} />
      </ScrollView>
    </View>
  )
}
