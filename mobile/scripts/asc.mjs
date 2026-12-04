// The App Store Connect API, for the release's scripts: a request signed
// with the team's key (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8), its JSON
// answer. A request that is refused throws, the error carrying its `status`.

import { createPrivateKey, sign } from 'node:crypto'

const { ASC_KEY_ID: keyId, ASC_ISSUER_ID: issuer, ASC_KEY_P8: p8 } = process.env

/** Whether the key is in the environment (without it every request throws). */
export const hasKey = Boolean(keyId && issuer && p8)

const b64url = (b) => Buffer.from(b).toString('base64url')
function token() {
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))
  const body = b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }))
  const key = createPrivateKey(p8.includes('BEGIN') ? p8 : `-----BEGIN PRIVATE KEY-----\n${p8}\n-----END PRIVATE KEY-----`)
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' })
  return `${head}.${body}.${b64url(signature)}`
}

export async function api(method, path, body) {
  const response = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  if (!response.ok) {
    throw Object.assign(new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`), {
      status: response.status,
    })
  }
  return text ? JSON.parse(text) : {}
}
