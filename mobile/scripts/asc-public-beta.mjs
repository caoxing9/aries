#!/usr/bin/env node

import { api, hasKey } from './asc.mjs'
import { phoneChangesBetween } from './public-beta/phoneChanges.mjs'
import { submitNewestBuild } from './public-beta/submitNewestBuild.mjs'

const [bundleId, publicLink, mode] = process.argv.slice(2)
if (!bundleId || !publicLink || !hasKey || (mode && mode !== '--dry-run')) {
  console.error('usage: ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8 asc-public-beta.mjs <bundle id> <public link> [--dry-run]')
  process.exit(2)
}

const readOnlyApi = async (method, path, body) => {
  if (method === 'GET') return api(method, path)
  console.log(`would ${method} ${path}\n${JSON.stringify(body, null, 2)}`)
  return {}
}

const annotate = (level, line) => console.log(process.env.GITHUB_ACTIONS ? `::${level}::${line}` : line)

try {
  const outcome = await submitNewestBuild({
    api: mode ? readOnlyApi : api,
    bundleId,
    publicLink,
    changesBetween: phoneChangesBetween,
  })
  annotate('notice', `${mode ? 'Dry run: ' : ''}${outcome}`)
} catch (error) {
  annotate('error', `Public TestFlight: ${error.message.replaceAll('\n', ' ')}`)
  process.exit(1)
}
