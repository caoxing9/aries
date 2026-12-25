import { whatToTest } from './whatToTest.mjs'

const ALREADY_SUBMITTED = [
  'WAITING_FOR_BETA_REVIEW',
  'IN_BETA_REVIEW',
  'BETA_APPROVED',
  'READY_FOR_BETA_TESTING',
  'IN_BETA_TESTING',
]
const REACHED_TESTERS = ['BETA_APPROVED', 'READY_FOR_BETA_TESTING', 'IN_BETA_TESTING']

const link = (type, id) => ({ data: { type, id } })

async function findApp(api, bundleId) {
  const apps = await api('GET', `apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=200`)
  const app = apps.data.find((a) => a.attributes.bundleId === bundleId)
  if (!app) throw new Error(`no app with the bundle id ${bundleId} in this team`)
  return app
}

async function findPublicGroup(api, app, publicLink) {
  const groups = await api('GET', `betaGroups?filter[app]=${app.id}&limit=200`)
  const group = groups.data.find((g) => !g.attributes.isInternalGroup && g.attributes.publicLink === publicLink)
  if (!group) throw new Error(`no external group has the public link ${publicLink}`)
  return group
}

async function newestUsableBuilds(api, filter, limit) {
  const found = await api(
    'GET',
    `builds?${filter}&filter[processingState]=VALID&filter[expired]=false&filter[preReleaseVersion.platform]=IOS` +
      `&include=preReleaseVersion,buildBetaDetail&sort=-uploadedDate&limit=${limit}`,
  )
  const included = (build, relationship) => {
    const ref = build.relationships?.[relationship]?.data
    return found.included?.find((i) => i.type === ref?.type && i.id === ref?.id)
  }
  return found.data.map((build) => {
    const detail = included(build, 'buildBetaDetail')
    return {
      id: build.id,
      number: build.attributes.version,
      version: included(build, 'preReleaseVersion')?.attributes.version,
      detailId: detail?.id,
      state: detail?.attributes.externalBuildState,
      notifiesTesters: detail?.attributes.autoNotifyEnabled === true,
    }
  })
}

async function fillEmptyNotes(api, app, build, changes) {
  const appLocales = await api('GET', `apps/${app.id}/betaAppLocalizations?limit=200`)
  const written = await api('GET', `builds/${build.id}/betaBuildLocalizations?limit=200`)
  const locales = new Set([...appLocales.data, ...written.data].map((l) => l.attributes.locale))
  for (const locale of locales) {
    const existing = written.data.find((l) => l.attributes.locale === locale)
    if (existing?.attributes.whatsNew?.trim()) continue
    const whatsNew = whatToTest(locale, changes)
    if (existing) {
      await api('PATCH', `betaBuildLocalizations/${existing.id}`, {
        data: { type: 'betaBuildLocalizations', id: existing.id, attributes: { whatsNew } },
      })
    } else {
      await api('POST', 'betaBuildLocalizations', {
        data: {
          type: 'betaBuildLocalizations',
          attributes: { locale, whatsNew },
          relationships: { build: link('builds', build.id) },
        },
      })
    }
  }
}

async function notifyTestersOnceApproved(api, build) {
  if (build.notifiesTesters) return
  await api('PATCH', `buildBetaDetails/${build.detailId}`, {
    data: { type: 'buildBetaDetails', id: build.detailId, attributes: { autoNotifyEnabled: true } },
  })
}

async function submitForReview(api, build) {
  await api('POST', 'betaAppReviewSubmissions', {
    data: { type: 'betaAppReviewSubmissions', relationships: { build: link('builds', build.id) } },
  })
}

async function addToGroup(api, build, group) {
  await api('POST', `builds/${build.id}/relationships/betaGroups`, { data: [{ type: 'betaGroups', id: group.id }] })
}

export async function submitNewestBuild({ api, bundleId, publicLink, changesBetween }) {
  const app = await findApp(api, bundleId)
  const group = await findPublicGroup(api, app, publicLink)
  const [newest] = await newestUsableBuilds(api, `filter[app]=${app.id}`, 1)
  if (!newest) return 'no processed build to submit'

  const name = `${newest.version} (${newest.number})`
  const submitted = ALREADY_SUBMITTED.includes(newest.state)
  if (!submitted && newest.state !== 'READY_FOR_BETA_SUBMISSION') {
    throw new Error(`${name} cannot be submitted: it is ${newest.state}`)
  }

  const inGroup = await newestUsableBuilds(api, `filter[betaGroups]=${group.id}`, 200)
  const isInGroup = inGroup.some((b) => b.id === newest.id)
  if (submitted && isInGroup) return `${name} is already in "${group.attributes.name}": ${newest.state}`

  if (!submitted) {
    const lastPublic = inGroup.find((b) => REACHED_TESTERS.includes(b.state))
    await fillEmptyNotes(api, app, newest, changesBetween(lastPublic?.version, newest.version))
    await notifyTestersOnceApproved(api, newest)
    await submitForReview(api, newest)
  }
  if (!isInGroup) await addToGroup(api, newest, group)
  return `${name} ${submitted ? 'added to' : 'submitted for review, for'} "${group.attributes.name}"`
}
