import type { ExpoConfig } from 'expo/config'
import { type ConfigPlugin, withAndroidManifest } from 'expo/config-plugins'

import pkg from './package.json'

const ALTERNATE_ICONS: Record<string, string> = {
  synthwave: '#090C1F',
  ember: '#0D0A0A',
  slime: '#0A1F17',
  jelly: '#170A24',
  inky: '#0D0A0A',
  lotus: '#050819',
  ivory: '#F4EFE6',
  suspenders: '#121214',
}
const OWN_TINTED = new Set(['slime', 'jelly', 'inky', 'lotus', 'suspenders'])
const tintedOf = (id: string) =>
  OWN_TINTED.has(id) ? `./assets/icons/${id}-tinted.png` : './assets/icons/circle-tinted.png'
const alternateIcons = Object.entries(ALTERNATE_ICONS).map(([id, background]) => ({
  name: id[0].toUpperCase() + id.slice(1),
  ios: {
    light: `./assets/icons/${id}.png`,
    dark: `./assets/icons/${id}.png`,
    tinted: tintedOf(id),
  },
  android: { foregroundImage: `./assets/icons/${id}-android.png`, backgroundColor: background },
}))

const LIVE_ACTIVITY = process.env.ARIES_LIVE_ACTIVITY !== '0'

const APP_GROUP = LIVE_ACTIVITY && process.env.ARIES_APP_GROUP !== '0'

const PHOTOS = 'Aries sends the pictures you pick to your agents, and offers the photo you just took to send.'

const allowCleartext: ConfigPlugin = (c) =>
  withAndroidManifest(c, (m) => {
    const application = m.modResults.manifest.application?.[0]
    if (application) application.$['android:usesCleartextTraffic'] = 'true'
    return m
  })

const config: ExpoConfig = {
  name: 'Aries',
  slug: 'aries',
  version: pkg.version,
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'aries',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: 'dev.aries.app',
    appleTeamId: process.env.APPLE_TEAM_ID || undefined,
    buildNumber: process.env.BUILD_NUMBER ?? '1',
    supportsTablet: true,
    ...(APP_GROUP ? { entitlements: { 'com.apple.security.application-groups': ['group.dev.aries.app'] } } : {}),
    infoPlist: {
      NSCameraUsageDescription: 'Aries uses the camera to scan the pairing QR code your computer shows.',
      NSLocalNetworkUsageDescription:
        'Aries finds and connects to the computers your agents run on over the local network.',
      NSBonjourServices: ['_aries._tcp'],
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      UIFileSharingEnabled: true,
      LSSupportsOpeningDocumentsInPlace: true,
      ITSAppUsesNonExemptEncryption: false,
      NSSupportsLiveActivities: LIVE_ACTIVITY,
      NSSupportsLiveActivitiesFrequentUpdates: LIVE_ACTIVITY,
      UISupportedInterfaceOrientations: [
        'UIInterfaceOrientationPortrait',
        'UIInterfaceOrientationLandscapeLeft',
        'UIInterfaceOrientationLandscapeRight',
      ],
      'UISupportedInterfaceOrientations~ipad': [
        'UIInterfaceOrientationPortrait',
        'UIInterfaceOrientationPortraitUpsideDown',
        'UIInterfaceOrientationLandscapeLeft',
        'UIInterfaceOrientationLandscapeRight',
      ],
    },
  },
  android: {
    package: 'dev.aries.app',
    versionCode: Number(process.env.BUILD_NUMBER ?? 1),
    adaptiveIcon: { backgroundColor: '#28292D', foregroundImage: './assets/adaptive-icon.png' },
  },
  plugins: [
    'expo-router',
    ['expo-alternate-app-icons', alternateIcons],
    'expo-secure-store',
    'expo-localization',
    [
      'expo-camera',
      {
        cameraPermission: 'Aries uses the camera to scan the pairing QR code your computer shows.',
        recordAudioAndroid: false,
      },
    ],
    [
      'expo-image-picker',
      {
        photosPermission: PHOTOS,
        cameraPermission: 'Aries takes the pictures you send to your agents.',
      },
    ],
    [
      'expo-media-library',
      {
        photosPermission: PHOTOS,
        savePhotosPermission: false,
        granularPermissions: ['photo'],
        preventAutomaticLimitedAccessAlert: true,
      },
    ],
    ['expo-notifications', { mode: 'production' }],
    ...(LIVE_ACTIVITY ? ['@bacons/apple-targets'] : []),
    [
      'expo-speech-recognition',
      {
        microphonePermission: 'Aries listens while you dictate a message, and your computer writes what you say.',
        speechRecognitionPermission: 'Aries turns what you say into the message you send.',
      },
    ],
  ],
  experiments: { typedRoutes: false },
}

export default allowCleartext(config)
