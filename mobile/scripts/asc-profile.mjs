#!/usr/bin/env node

import { writeFileSync } from 'node:fs'
import { api, hasKey } from './asc.mjs'

const [identifier, name, serial, out, ...capabilities] = process.argv.slice(2)
if (!identifier || !name || !serial || !out || !hasKey) {
  console.error('usage: ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8 asc-profile.mjs <bundle id> <name> <serial> <out> [capability…]')
  process.exit(2)
}

const sameSerial = (a, b) => a.replace(/^0+/, '').toLowerCase() === b.replace(/^0+/, '').toLowerCase()

const certificates = await api('GET', 'certificates?limit=200')
const certificate = certificates.data.find((c) => sameSerial(c.attributes.serialNumber ?? '', serial))
if (!certificate) throw new Error(`no certificate with serial ${serial} in this team`)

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

if (capabilities.length) {
  const on = await api('GET', `bundleIds/${bundle.id}/bundleIdCapabilities`)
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
