#!/usr/bin/env node
// One build handed to its TestFlight testers without the email and the
// notification every build otherwise sends each of them
// (`asc-testflight.mjs`): its "notify testers automatically" turned off,
// then the build put into the app's internal groups.
//
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8="$(cat AuthKey.p8)" \
//     node asc-quiet-build.mjs <bundle id> <build number> [minutes to wait]
//
// Run right after the upload. The internal groups' "automatic distribution"
// has to be off in App Store Connect (TestFlight › the group), or Apple
// hands the build out, announced, before this does; a group that has it on
// is named in a warning. Exits non-zero, saying why, when the build was not
// handed out in time or the key may not do it: the testers then have it
// only once it is added to the group by hand.

import { api, hasKey } from './asc.mjs'
import { handOutQuietly } from './asc-testflight.mjs'

const [bundleId, buildNumber, minutes = '30'] = process.argv.slice(2)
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

try {
  await handOutQuietly({
    api,
    bundleId,
    buildNumber,
    minutes,
    annotate,
    say,
    pause: () => new Promise((resolve) => setTimeout(resolve, 15_000)),
  })
} catch (error) {
  annotate('error', `TestFlight: ${error.message}`)
  process.exit(1)
}
