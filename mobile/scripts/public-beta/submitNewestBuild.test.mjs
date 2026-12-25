import { describe, expect, it } from 'vitest'
import { submitNewestBuild } from './submitNewestBuild.mjs'

const LINK = 'https://testflight.apple.com/join/abc'

const build = (id, version, state) => ({ id, version, state })

const listed = (builds) => ({
  data: builds.map((b) => ({
    type: 'builds',
    id: b.id,
    attributes: { version: `10${b.id}` },
    relationships: {
      buildBetaDetail: { data: { type: 'buildBetaDetails', id: `d${b.id}` } },
      preReleaseVersion: { data: { type: 'preReleaseVersions', id: `v${b.id}` } },
    },
  })),
  included: builds.flatMap((b) => [
    { type: 'buildBetaDetails', id: `d${b.id}`, attributes: { externalBuildState: b.state, autoNotifyEnabled: false } },
    { type: 'preReleaseVersions', id: `v${b.id}`, attributes: { version: b.version } },
  ]),
})

function appStoreConnect({ newest, inGroup = [], notes = [] }) {
  const writes = []
  const api = async (method, path, body) => {
    if (method !== 'GET') {
      writes.push({ call: `${method} ${path}`, body })
      return {}
    }
    if (path.startsWith('apps?')) return { data: [{ id: 'app', attributes: { bundleId: 'dev.test' } }] }
    if (path.startsWith('betaGroups?')) {
      return {
        data: [
          { id: 'in', attributes: { name: 'Test', isInternalGroup: true } },
          { id: 'out', attributes: { name: 'github', isInternalGroup: false, publicLink: LINK } },
        ],
      }
    }
    if (path.startsWith('builds?filter[app]=app&')) return listed(newest ? [newest] : [])
    if (path.startsWith('builds?filter[betaGroups]=out&')) return listed(inGroup)
    if (path.startsWith('apps/app/betaAppLocalizations')) return { data: [{ attributes: { locale: 'zh-Hans' } }] }
    if (path.includes('/betaBuildLocalizations')) return { data: notes }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const ranges = []
  const run = (publicLink = LINK) =>
    submitNewestBuild({
      api,
      bundleId: 'dev.test',
      publicLink,
      changesBetween: (from, to) => {
        ranges.push([from, to])
        return ['a change']
      },
    })
  return { run, writes, ranges, calls: () => writes.map((w) => w.call) }
}

describe('submitNewestBuild', () => {
  it('writes the notes, submits the build, then adds it to the public group', async () => {
    const asc = appStoreConnect({
      newest: build('3', '0.2.3', 'READY_FOR_BETA_SUBMISSION'),
      inGroup: [build('2', '0.2.2', 'WAITING_FOR_BETA_REVIEW'), build('1', '0.2.1', 'IN_BETA_TESTING')],
    })
    expect(await asc.run()).toBe('0.2.3 (103) submitted for review, for "github"')
    expect(asc.calls()).toEqual([
      'POST betaBuildLocalizations',
      'PATCH buildBetaDetails/d3',
      'POST betaAppReviewSubmissions',
      'POST builds/3/relationships/betaGroups',
    ])
    expect(asc.writes[0].body.data.attributes.whatsNew).toContain('· a change')
    expect(asc.writes[3].body.data).toEqual([{ type: 'betaGroups', id: 'out' }])
    expect(asc.ranges).toEqual([['0.2.1', '0.2.3']])
  })

  it('leaves notes written by hand as they are', async () => {
    const asc = appStoreConnect({
      newest: build('3', '0.2.3', 'READY_FOR_BETA_SUBMISSION'),
      notes: [{ id: 'n', attributes: { locale: 'zh-Hans', whatsNew: 'by hand' } }],
    })
    await asc.run()
    expect(asc.calls().filter((c) => c.includes('betaBuildLocalizations'))).toEqual([])
  })

  it('fills in notes that exist but are empty', async () => {
    const asc = appStoreConnect({
      newest: build('3', '0.2.3', 'READY_FOR_BETA_SUBMISSION'),
      notes: [{ id: 'n', attributes: { locale: 'zh-Hans', whatsNew: null } }],
    })
    await asc.run()
    expect(asc.calls()[0]).toBe('PATCH betaBuildLocalizations/n')
  })

  it('does nothing when the newest build is already with the public group', async () => {
    const newest = build('3', '0.2.3', 'IN_BETA_REVIEW')
    const asc = appStoreConnect({ newest, inGroup: [newest] })
    expect(await asc.run()).toContain('already in "github"')
    expect(asc.calls()).toEqual([])
  })

  it('only adds a build that was submitted but never reached the group', async () => {
    const asc = appStoreConnect({ newest: build('3', '0.2.3', 'BETA_APPROVED') })
    await asc.run()
    expect(asc.calls()).toEqual(['POST builds/3/relationships/betaGroups'])
  })

  it('fails on a rejected build without writing anything', async () => {
    const asc = appStoreConnect({ newest: build('3', '0.2.3', 'BETA_REJECTED') })
    await expect(asc.run()).rejects.toThrow('BETA_REJECTED')
    expect(asc.calls()).toEqual([])
  })

  it('fails when no external group has the link', async () => {
    const asc = appStoreConnect({ newest: build('3', '0.2.3', 'READY_FOR_BETA_SUBMISSION') })
    await expect(asc.run('https://testflight.apple.com/join/other')).rejects.toThrow('no external group')
  })
})
