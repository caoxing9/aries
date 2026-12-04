#!/usr/bin/env node
// One build that TestFlight does not announce: its "notify testers
// automatically" turned off (the build's `autoNotifyEnabled`), so that it
// reaches its testers, in TestFlight and by its automatic updates, without
// the email and the notification every build otherwise sends each of them.
//
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8="$(cat AuthKey.p8)" \
//     node asc-quiet-build.mjs <bundle id> <build number> [minutes to wait]
//
// Run right after the upload: TestFlight tells the testers once the build is
// through processing, so the setting has to be in before that. The build is
// waited for (it is listed a minute or so after its upload), and so is a
// setting that is refused meanwhile. Exits non-zero, saying why, when the
// build was not set in time or the key may not set it.

import { api, hasKey } from './asc.mjs'

const [bundleId, buildNumber, minutes = '20'] = process.argv.slice(2)
if (!bundleId || !buildNumber || !hasKey) {
  console.error('usage: ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8 asc-quiet-build.mjs <bundle id> <build number> [minutes]')
  process.exit(2)
}

// In a workflow the outcome is an annotation on the run, not only a log line.
const annotate = (level, line) => console.log(process.env.GITHUB_ACTIONS ? `::${level}::${line}` : line)
// A wait says what it waits for once, not every round.
let said = ''
const say = (line) => {
  if (line !== said) console.log(line)
  said = line
}

const apps = await api('GET', `apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=200`)
const app = apps.data.find((a) => a.attributes.bundleId === bundleId)
if (!app) throw new Error(`no app with the bundle id ${bundleId} in this team`)

// A build still processing is listed only when asked for by its state.
const builds =
  `builds?filter[app]=${app.id}&filter[version]=${encodeURIComponent(buildNumber)}` +
  '&filter[processingState]=PROCESSING,FAILED,INVALID,VALID&include=buildBetaDetail&sort=-uploadedDate&limit=1'

/** One try: true once there is nothing more to do for the build. */
async function quiet() {
  const found = await api('GET', builds)
  const build = found.data[0]
  if (!build) return say(`build ${buildNumber} is not listed yet`)
  const state = build.attributes.processingState
  if (state === 'FAILED' || state === 'INVALID') {
    console.log(`build ${buildNumber} is ${state}: TestFlight has nothing to announce`)
    return true
  }
  const id = build.relationships?.buildBetaDetail?.data?.id
  const detail = found.included?.find((i) => i.type === 'buildBetaDetails' && i.id === id)
  if (!detail) return say(`build ${buildNumber} (${state}) has no TestFlight details yet`)
  if (detail.attributes.autoNotifyEnabled === false) {
    console.log(`build ${buildNumber} (${state}): TestFlight does not announce it already`)
    return true
  }
  const set = await api('PATCH', `buildBetaDetails/${detail.id}`, {
    data: { type: 'buildBetaDetails', id: detail.id, attributes: { autoNotifyEnabled: false } },
  })
  if (set.data?.attributes?.autoNotifyEnabled !== false) throw new Error('the setting was taken but is not off')
  if (state === 'PROCESSING') annotate('notice', `Build ${buildNumber}: TestFlight does not announce it (set while it was processing)`)
  else annotate('warning', `Build ${buildNumber}: set once it was ${state}, TestFlight may have told the testers before`)
  return true
}

const deadline = Date.now() + Number(minutes) * 60_000
for (;;) {
  try {
    if (await quiet()) break
  } catch (error) {
    // A key that may not do this will not be let to later either.
    if (error.status === 401 || error.status === 403) throw error
    say(`not yet: ${error.message}`)
  }
  if (Date.now() > deadline) {
    annotate('error', `Build ${buildNumber} was not set in ${minutes} minutes: TestFlight announces it as usual (${said})`)
    process.exit(1)
  }
  await new Promise((resolve) => setTimeout(resolve, 15_000))
}
