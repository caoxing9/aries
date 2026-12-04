// A build handed to its TestFlight testers without being announced: no
// email, no notification. TestFlight tells a group's testers the moment a
// build reaches the group, so the order is what matters: first the build's
// "notify testers automatically" off (`autoNotifyEnabled`), then, once it is
// through processing, the build into the internal groups.
//
// Not straight after: App Store Connect takes the setting at once but acts on
// it only a while later. Build 1035 was turned quiet and put in its group a
// second after, the moment it was first listed (already processed), and its
// testers were emailed all the same. So the build is handed out only once
// the setting has been off for `settleMs` and is read back off.
//
// That order holds only for a group whose "automatic distribution" is off in
// App Store Connect (TestFlight › the group): one that has it on is given
// every build by Apple the moment it is processed, which this can only race
// (the setting goes in while the build is still processing, when it is seen
// in time). Such a group is left alone and named in a warning.

/** How the race with an automatic group went, by the build's state when its announcement was turned off. */
const RACE = {
  PROCESSING: 'this time it was stopped while the build was processing, likely in time',
  VALID: 'this time it was stopped only once the build was processed, likely too late',
  before: 'this time it was off already',
}

/**
 * Waits for the build `buildNumber` of `bundleId`, turns its announcement
 * off and hands it to the app's internal groups. `api(method, path, body)`
 * is `asc.mjs`'s; `annotate(level, line)` says the outcome, `say(line)` the
 * progress, `pause()` waits between tries. Throws when the build was not
 * handed out in `minutes`, or the key may not do it.
 */
export async function handOutQuietly({
  api,
  bundleId,
  buildNumber,
  minutes = 30,
  annotate,
  say,
  pause,
  now = Date.now,
  settleMs = 120_000,
}) {
  const apps = await api('GET', `apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=200`)
  const app = apps.data.find((a) => a.attributes.bundleId === bundleId)
  if (!app) throw new Error(`no app with the bundle id ${bundleId} in this team`)

  // A build still processing is listed only when asked for by its state.
  const builds =
    `builds?filter[app]=${app.id}&filter[version]=${encodeURIComponent(buildNumber)}` +
    '&filter[processingState]=PROCESSING,FAILED,INVALID,VALID&include=buildBetaDetail&sort=-uploadedDate&limit=1'
  const named = (groups) => groups.map((g) => `"${g.attributes.name}"`).join(', ')
  /** The build's state when its announcement was turned off. */
  let quietSince = ''
  /** When this turned the announcement off (nothing to wait for when it was off already). */
  let quietAt = null

  /** One try: true once there is nothing more to do for the build. */
  async function round() {
    const found = await api('GET', builds)
    const build = found.data[0]
    if (!build) return say(`build ${buildNumber} is not listed yet`)
    const state = build.attributes.processingState
    if (state === 'FAILED' || state === 'INVALID') {
      annotate('notice', `Build ${buildNumber} is ${state}: TestFlight has nothing to hand out`)
      return true
    }
    const id = build.relationships?.buildBetaDetail?.data?.id
    const detail = found.included?.find((i) => i.type === 'buildBetaDetails' && i.id === id)
    if (!detail) return say(`build ${buildNumber} (${state}) has no TestFlight details yet`)
    if (detail.attributes.autoNotifyEnabled !== false) {
      const set = await api('PATCH', `buildBetaDetails/${detail.id}`, {
        data: { type: 'buildBetaDetails', id: detail.id, attributes: { autoNotifyEnabled: false } },
      })
      if (set.data?.attributes?.autoNotifyEnabled !== false) throw new Error('the setting was taken but is not off')
      quietSince = state
      quietAt = now()
      // Read back next round, before anything is handed out.
      return say(`build ${buildNumber} (${state}): TestFlight will not announce it`)
    } else if (!quietSince) {
      quietSince = 'before'
    }
    if (state !== 'VALID') return say(`build ${buildNumber} is ${state}: handed out once it is processed`)
    if (quietAt !== null && now() - quietAt < settleMs) {
      return say(`build ${buildNumber}: handed out once its announcement has been off for ${settleMs / 1000}s`)
    }

    // Its announcement is off: now the testers may have it.
    const groups = (await api('GET', `betaGroups?filter[app]=${app.id}&filter[isInternalGroup]=true&limit=200`)).data
    const auto = groups.filter((g) => g.attributes.hasAccessToAllBuilds)
    const byHand = groups.filter((g) => !g.attributes.hasAccessToAllBuilds)
    if (byHand.length) {
      // By the build alone: App Store Connect takes one relationship filter a request.
      const has = (await api('GET', `betaGroups?filter[builds]=${build.id}&limit=200`)).data
      const missing = byHand.filter((g) => !has.some((h) => h.id === g.id))
      if (missing.length) {
        await api('POST', `builds/${build.id}/relationships/betaGroups`, {
          data: missing.map((g) => ({ type: 'betaGroups', id: g.id })),
        })
      }
      annotate('notice', `Build ${buildNumber}: handed to ${named(byHand)}, not announced by TestFlight`)
    }
    if (auto.length) {
      annotate(
        'warning',
        `Build ${buildNumber}: ${named(auto)} is given every build by TestFlight itself (automatic distribution), ` +
          `which may announce it before this job can stop that (${RACE[quietSince] ?? RACE.VALID}). ` +
          'Turn automatic distribution off for the group in App Store Connect › TestFlight: this job hands each build to it, unannounced.',
      )
    }
    if (!groups.length)
      annotate('notice', `Build ${buildNumber}: no internal group to hand it to; TestFlight does not announce it`)
    return true
  }

  const deadline = now() + Number(minutes) * 60_000
  let last = ''
  for (;;) {
    try {
      if (await round()) return
    } catch (error) {
      // A key that may not do this will not be let to later either.
      if (error.status === 401 || error.status === 403) throw error
      last = error.message
      say(`not yet: ${last}`)
    }
    if (now() > deadline) {
      throw new Error(
        `build ${buildNumber} was not handed out in ${minutes} minutes${last ? ` (${last})` : ''}: ` +
          'add it to the internal group by hand in App Store Connect › TestFlight',
      )
    }
    await pause()
  }
}
