// Aries for iPhone and Android, both `dev.aries.app` (an App Store Connect
// app of its own on iPhone). Builds with Sophon's old id (`dev.sophon.app`)
// do not take it as an update: it is installed beside them (the relay pushes
// to each iPhone by the id it registers with, `docs/push.md`).
import type { ExpoConfig } from 'expo/config'
import { type ConfigPlugin, withAndroidManifest } from 'expo/config-plugins'

import pkg from './package.json'

// The icons one can pick in Settings (the magic circle in other colours, as
// slime, the pet as jelly, a lotus, or a pair of suspenders,
// `assets/app-icon/build.sh`): iOS's full-bleed one (tinted: the lines in
// white, as the app's own) and Android's adaptive foreground over its dark.
// The ids are `@aries/core/appIcons`' (which Expo's config loader cannot
// import from here), each named in PascalCase as `nativeIconName` gives.
const ALTERNATE_ICONS: Record<string, string> = {
  ember: '#0D0A0A',
  slime: '#0A1F17',
  jelly: '#170A24',
  inky: '#0D0A0A',
  lotus: '#050819',
  ivory: '#F4EFE6',
  suspenders: '#121214',
}
// A slime's, the pet's, the lotus's or the suspenders' tinted icon is its own (`gen_icon.py - - motifs`); the others' is the circle's.
const OWN_TINTED = new Set(['slime', 'jelly', 'inky', 'lotus', 'suspenders'])
const tintedOf = (id: string) =>
  OWN_TINTED.has(id) ? `./assets/icons/${id}-tinted.png` : '../assets/app-icon/icon-tinted-1024.png'
const alternateIcons = Object.entries(ALTERNATE_ICONS).map(([id, background]) => ({
  name: id[0].toUpperCase() + id.slice(1),
  ios: {
    light: `./assets/icons/${id}.png`,
    dark: `./assets/icons/${id}.png`,
    tinted: tintedOf(id),
  },
  android: { foregroundImage: `./assets/icons/${id}-android.png`, backgroundColor: background },
}))

// The Live Activity (`targets/live-activity`: the Dynamic Island and the Lock
// Screen) is an extension of its own, with its own bundle id and profile;
// `ARIES_LIVE_ACTIVITY=0` builds the app without it (a build that has no
// profile for it).
const LIVE_ACTIVITY = process.env.ARIES_LIVE_ACTIVITY !== '0'

// The app group the app keeps the usage in for the Home Screen widgets (in
// the same extension, `targets/live-activity/UsageWidgets.swift`), the
// widget's extension given it too by @bacons/apple-targets. Both profiles
// must have it: `ARIES_APP_GROUP=0` builds without it (the release script's
// when a profile has not), and the widgets then ask to open the app.
const APP_GROUP = LIVE_ACTIVITY && process.env.ARIES_APP_GROUP !== '0'

// One string for the library's access, which both the picker and the recent-photo offer ask (iOS keeps one).
const PHOTOS = 'Aries sends the pictures you pick to your agents, and offers the photo you just took to send.'

// The computer is reached over plain `ws://` (on the LAN, at the relay, and through peer to peer's local
// forward), which a release build on Android 9+ refuses unless the app allows cleartext; only a debug build
// allows it by default. iOS's NSAllowsLocalNetworking is the same allowance there.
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
    // The team that signs it (the release script reads it from the profile).
    appleTeamId: process.env.APPLE_TEAM_ID || undefined,
    // The release's run number (CI), so each upload is a new build.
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
      // The computer starts and updates its Live Activity by push, often while agents work.
      NSSupportsLiveActivities: LIVE_ACTIVITY,
      NSSupportsLiveActivitiesFrequentUpdates: LIVE_ACTIVITY,
      // Sideways too, but an iPhone stays upright: `modules/aries-layout`'s app delegate subscriber lets only
      // an unfolded iPhone Duo turn (its conversations beside the conversation). An iPad turns every way.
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
    // The magic circle alone over the dark it is drawn on (the launcher masks the shape).
    adaptiveIcon: { backgroundColor: '#090C1F', foregroundImage: './assets/adaptive-icon.png' },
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
    // The photo just taken, offered over the message box: read, never saved; pictures only.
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
        // The message box's microphone (`modules/aries-mic`): what is said goes to the computer, which writes it.
        microphonePermission: 'Aries listens while you dictate a message, and your computer writes what you say.',
        speechRecognitionPermission: 'Aries turns what you say into the message you send.',
      },
    ],
  ],
  // Typed routes are left off: their generator in @expo/cli cannot find expo-router
  // from the workspace's root.
  experiments: { typedRoutes: false },
}

export default allowCleartext(config)
