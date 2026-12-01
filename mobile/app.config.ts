// Sophon for iPhone and Android. The bundle id and URL scheme are the
// earlier phone app's, so an installed one takes this as an update and
// `sophon://` pairing links keep working.
import type { ExpoConfig } from 'expo/config'

import pkg from './package.json'

const config: ExpoConfig = {
  name: 'Sophon',
  slug: 'sophon',
  version: pkg.version,
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'sophon',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: 'dev.sophon.app',
    // The release's run number (CI), so each upload is a new build.
    buildNumber: process.env.BUILD_NUMBER ?? '1',
    supportsTablet: true,
    infoPlist: {
      NSCameraUsageDescription: 'Sophon uses the camera to scan the pairing QR code your computer shows.',
      NSLocalNetworkUsageDescription: 'Sophon finds and connects to the computers your agents run on over the local network.',
      NSBonjourServices: ['_sophon._tcp'],
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      UIFileSharingEnabled: true,
      LSSupportsOpeningDocumentsInPlace: true,
      ITSAppUsesNonExemptEncryption: false,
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
    'expo-secure-store',
    'expo-localization',
    ['expo-camera', { cameraPermission: 'Sophon uses the camera to scan the pairing QR code your computer shows.', recordAudioAndroid: false }],
    ['expo-image-picker', { photosPermission: 'Sophon sends the pictures you pick to your agents.', cameraPermission: 'Sophon takes the pictures you send to your agents.' }],
    ['expo-notifications', { mode: 'production' }],
    [
      'expo-speech-recognition',
      {
        microphonePermission: 'Sophon listens while you hold the message box, to write what you say.',
        speechRecognitionPermission: 'Sophon turns what you say into the message you send.',
      },
    ],
  ],
  // Typed routes are left off: their generator in @expo/cli cannot find expo-router
  // from the workspace's root.
  experiments: { typedRoutes: false },
}

export default config
