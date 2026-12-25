import * as Application from 'expo-application'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import { Platform } from 'react-native'
import { useActive } from '@/lib/app'
import { isZh } from '@/lib/i18n'

export function environment(): [string, string][] {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? 'unknown'
  const build = Application.nativeBuildVersion
  const env: [string, string][] = [
    ['Aries (phone)', build && build !== version ? `${version} (${build})` : version],
    ['System', `${Platform.OS} ${Device.osVersion ?? String(Platform.Version)}`],
  ]
  if (Device.modelName) env.push(['Device', Device.modelName])
  const conn = useActive.getState().session?.store.getState().conn
  if (conn?.status === 'open') env.push(['Service', conn.version])
  env.push(['Language', isZh() ? 'zh' : 'en'])
  return env
}
