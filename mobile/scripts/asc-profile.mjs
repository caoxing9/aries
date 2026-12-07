#!/usr/bin/env node
// An App Store provisioning profile for one bundle id, made with the App
// Store Connect API when there is none: the bundle id registered if it is
// new, and a profile for it with the signing certificate whose serial
// number is given, the capabilities named turned on first (a profile has
// the entitlements its bundle id's capabilities give). The release uses it
// for the app (`dev.aries.app`, with PUSH_NOTIFICATIONS) and the Live
// Activity's extension (`dev.aries.app.LiveActivity`), so a new id needs no
// trip to the developer portal.
//
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8="$(cat AuthKey.p8)" \
//     node asc-profile.mjs <bundle id> <name> <certificate serial (hex)> <out.mobileprovision> [capability…]
//
// The key needs the Admin or App Manager role (with access to certificates,
// identifiers and profiles). Exits non-zero, saying why, when it cannot.

import { writeFileSync } from 'node:fs'
import { api, hasKey } from './asc.mjs'

const [identifier, name, serial, out, ...capabilities] = process.argv.slice(2)
if (!identifier || !name || !serial || !out || !hasKey) {
  console.error('usage: ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8 asc-profile.mjs <bundle id> <name> <serial> <out> [capability…]')
  process.exit(2)
}

const sameSerial = (a, b) => a.replace(/^0+/, '').toLowerCase() === b.replace(/^0+/, '').toLowerCase()

// The certificate, by the serial number of the one the build signs with.
const certificates = await api('GET', 'certificates?limit=200')
const certificate = certificates.data.find((c) => sameSerial(c.attributes.serialNumber ?? '', serial))
if (!certificate) throw new Error(`no certificate with serial ${serial} in this team`)

// The bundle id, registered when new.
const found = await api('GET', `bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=200`)
let bundle = found.data.find((b) => b.attributes.identifier === identifier)
if (!bundle) {
  console.log(`registering ${identifier}`)
  bundle = (
    await api('POST', 'bundleIds', {
      data: { type: 'bundleIds', attributes: { identifier, name, platform: 'IOS' } },
    })
  ).data
}

// Its capabilities, turned on when off (which makes its profiles invalid,
// so a new one is made below).
if (capabilities.length) {
  const on = await api('GET', `bundleIds/${bundle.id}/bundleIdCapabilities?limit=200`)
  for (const capabilityType of capabilities) {
    if (on.data.some((c) => c.attributes.capabilityType === capabilityType)) continue
    console.log(`turning on ${capabilityType} for ${identifier}`)
    await api('POST', 'bundleIdCapabilities', {
      data: {
        type: 'bundleIdCapabilities',
        attributes: { capabilityType },
        relationships: { bundleId: { data: { type: 'bundleIds', id: bundle.id } } },
      },
    })
  }
}

// An App Store profile of it with that certificate, made when there is none.
const profiles = await api('GET', `bundleIds/${bundle.id}/profiles?limit=200`)
let profile = profiles.data.find(
  (p) => p.attributes.profileType === 'IOS_APP_STORE' && p.attributes.profileState === 'ACTIVE',
)
if (profile) {
  const holds = await api('GET', `profiles/${profile.id}/certificates?limit=200`)
  if (!holds.data.some((c) => c.id === certificate.id)) profile = undefined
}
if (!profile) {
  console.log(`making an App Store profile for ${identifier}`)
  profile = (
    await api('POST', 'profiles', {
      data: {
        type: 'profiles',
        attributes: { name: `${name} App Store ${new Date().toISOString().slice(0, 10)}`, profileType: 'IOS_APP_STORE' },
        relationships: {
          bundleId: { data: { type: 'bundleIds', id: bundle.id } },
          certificates: { data: [{ type: 'certificates', id: certificate.id }] },
        },
      },
    })
  ).data
}
writeFileSync(out, Buffer.from(profile.attributes.profileContent, 'base64'))
console.log(`${profile.attributes.name} → ${out}`)
