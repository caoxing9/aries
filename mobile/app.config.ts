// Aries for iPhone and Android. The bundle id is the one the phone app has
// always had, so an installed one takes this as an update.
import type { ExpoConfig } from 'expo/config'

import pkg from './package.json'

// The icons one can pick in Settings (the magic circle in other colours, as
// slime, or the pet as jelly,
// `assets/app-icon/build.sh`): iOS's full-bleed one (tinted: the lines in
// white, as the app's own) and Android's adaptive foreground over its dark.
// The ids are `@aries/core/appIcons`' (which Expo's config loader cannot
// import from here), each named in PascalCase as `nativeIconName` gives.
const ALTERNATE_ICONS: Record<string, string> = {
  synthwave: '#090C1F',
  slime: '#0A1F17',
  jelly: '#170A24',
  inky: '#0D0A0A',
  ivory: '#F4EFE6',
}
// A slime's or the pet's tinted icon is its own (`gen_icon.py - - motifs`); the others' is the circle's.
const OWN_TINTED = new Set(['slime', 'jelly', 'inky'])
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

// One string for the library's access, which both the picker and the recent-photo offer ask (iOS keeps one).
const PHOTOS = 'Aries sends the pictures you pick to your agents, and offers the photo you just took to send.'

const config: ExpoConfig = {
  name: 'Aries',
  slug: 'aries',
  version: pkg.version,
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'aries',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: 'dev.sophon.app',
    // The release's run number (CI), so each upload is a new build.
    buildNumber: process.env.BUILD_NUMBER ?? '1',
    supportsTablet: true,
    infoPlist: {
      NSCameraUsageDescription: 'Aries uses the camera to scan the pairing QR code your computer shows.',
      NSLocalNetworkUsageDescription:
        'Aries finds and connects to the computers your agents run on over the local network.',
      NSBonjourServices: ['_aries._tcp'],
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      UIFileSharingEnabled: true,
      LSSupportsOpeningDocumentsInPlace: true,
      ITSAppUsesNonExemptEncryption: false,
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
    package: 'dev.sophon.app',
    versionCode: Number(process.env.BUILD_NUMBER ?? 1),
    // The magic circle alone over the dark it is drawn on (the launcher masks the shape).
    adaptiveIcon: { backgroundColor: '#0D0A0A', foregroundImage: './assets/adaptive-icon.png' },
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
    [
      'expo-speech-recognition',
      {
        microphonePermission: 'Aries listens while you hold the message box, to write what you say.',
        speechRecognitionPermission: 'Aries turns what you say into the message you send.',
      },
    ],
  ],
  // Typed routes are left off: their generator in @expo/cli cannot find expo-router
  // from the workspace's root.
  experiments: { typedRoutes: false },
}

export default config
