#!/usr/bin/env node
// An App Store provisioning profile for one bundle id, made with the App
// Store Connect API when there is none: the bundle id registered if it is
// new, and a profile for it with the signing certificate whose serial
// number is given. The release uses it for the Live Activity's extension
// (`dev.sophon.app.LiveActivity`), so a new extension needs no trip to the
// developer portal.
//
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8="$(cat AuthKey.p8)" \
//     node asc-profile.mjs <bundle id> <name> <certificate serial (hex)> <out.mobileprovision>
//
// The key needs the Admin or App Manager role (with access to certificates,
// identifiers and profiles). Exits non-zero, saying why, when it cannot.

import { createPrivateKey, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const [identifier, name, serial, out] = process.argv.slice(2)
const { ASC_KEY_ID: keyId, ASC_ISSUER_ID: issuer, ASC_KEY_P8: p8 } = process.env
if (!identifier || !name || !serial || !out || !keyId || !issuer || !p8) {
  console.error('usage: ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8 asc-profile.mjs <bundle id> <name> <serial> <out>')
  process.exit(2)
}

const b64url = (b) => Buffer.from(b).toString('base64url')
function token() {
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))
  const body = b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }))
  const key = createPrivateKey(p8.includes('BEGIN') ? p8 : `-----BEGIN PRIVATE KEY-----\n${p8}\n-----END PRIVATE KEY-----`)
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' })
  return `${head}.${body}.${b64url(signature)}`
}

async function api(method, path, body) {
  const response = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`)
  return text ? JSON.parse(text) : {}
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
