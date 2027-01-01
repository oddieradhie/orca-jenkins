import { afterEach, assert, mockHost, mount, mountWorker, test, type TestWorker } from 'orca/testing'
import * as panel from './panel'
import type { JenkinsConsoleLog, JenkinsDashboardData, JenkinsJobDetail } from './protocol'
import * as main from './worker'
import { stageLogLimits } from './worker'

const originalFetch = globalThis.fetch
let activeWorker: TestWorker | undefined

afterEach(async () => {
  globalThis.fetch = originalFetch
  await activeWorker?.deactivate()
  activeWorker = undefined
})

test('jobApiPath and flattenJobs handle nested Jenkins folders and statuses', () => {
  assert.equal(main.jobApiPath('platform/backend/api-gateway'), '/job/platform/job/backend/job/api-gateway')
  assert.equal(main.mapJobStatus('blue_anime', false), 'building')
  assert.equal(main.mapJobStatus('red', false), 'failed')
  assert.equal(main.mapJobStatus('yellow', false), 'unstable')
  assert.equal(main.mapJobStatus('blue', false), 'success')

  const jobs = main.flattenJobs(
    [
      {
        name: 'platform',
        fullName: 'platform',
        jobs: [
          {
            name: 'api-gateway',
            fullName: 'platform/api-gateway',
            color: 'red',
            url: 'https://jenkins.example.dev/job/platform/job/api-gateway/',
            buildable: true,
            inQueue: false,
            lastBuild: {
              number: 42,
              result: 'FAILURE',
              building: false,
              timestamp: 1700000000000,
              duration: 15000,
              url: 'https://jenkins.example.dev/job/platform/job/api-gateway/42/'
            }
          }
        ]
      }
    ],
    new Set(['platform/api-gateway'])
  )

  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.fullName, 'platform/api-gateway')
  assert.equal(jobs[0]?.folder, 'platform')
  assert.equal(jobs[0]?.status, 'failed')
  assert.equal(jobs[0]?.isFavorite, true)
})

test('saves config, fetches dashboard, and updates status bar cleanly', async () => {
  const seenUrls: string[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    seenUrls.push(u)
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? ''
    assert.ok(auth.startsWith('Basic '), 'Expected Basic auth header')

    if (u.includes('/me/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'demo', fullName: 'Demo User' })
      } as unknown as Response
    }
    if (u.includes('/queue/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 101,
              why: 'Waiting for next available executor',
              stuck: false,
              blocked: false,
              buildable: true,
              inQueueSince: 1700000000000,
              task: { fullName: 'core/web-app', name: 'web-app' }
            }
          ]
        })
      } as unknown as Response
    }
    if (u.includes('/computer/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ busyExecutors: 1, totalExecutors: 4 })
      } as unknown as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        jobs: [
          {
            name: 'web-app',
            fullName: 'core/web-app',
            color: 'blue_anime',
            url: 'https://jenkins.example.dev/job/core/job/web-app/',
            buildable: true,
            inQueue: true,
            lastBuild: {
              number: 18,
              result: null,
              building: true,
              timestamp: 1700000000000,
              duration: 0,
              estimatedDuration: 60000,
              url: 'https://jenkins.example.dev/job/core/job/web-app/18/'
            }
          },
          {
            name: 'billing-worker',
            fullName: 'core/billing-worker',
            color: 'red',
            url: 'https://jenkins.example.dev/job/core/job/billing-worker/',
            buildable: true,
            inQueue: false,
            lastBuild: {
              number: 9,
              result: 'FAILURE',
              building: false,
              timestamp: 1699999000000,
              duration: 12000,
              url: 'https://jenkins.example.dev/job/core/job/billing-worker/9/'
            }
          }
        ]
      })
    } as unknown as Response
  }) as typeof fetch

  const host = mockHost()
  activeWorker = await mountWorker(main, { host })

  const saved = await activeWorker.request('jenkins.saveConfig', {
    jenkinsUrl: 'https://jenkins.example.dev/',
    username: 'demo',
    apiToken: 'tok_example_123456',
    pollIntervalSec: 30
  })

  assert.equal(saved.ok, true, saved.error)
  assert.equal(saved.userDisplayName, 'Demo User')
  assert.equal(saved.dashboard?.counts.building, 1)
  assert.equal(saved.dashboard?.counts.failed, 1)
  assert.equal(saved.dashboard?.counts.queue, 1)
  assert.equal(saved.dashboard?.executors.busy, 1)
  assert.equal(saved.dashboard?.executors.total, 4)
  assert.ok(seenUrls.some((u) => u.includes('/me/api/json')))
  assert.deepEqual(activeWorker.refusals, [])
})

test('returns fresh dashboard jobs when the cache write is rejected', async () => {
  let jobName = 'synthetic-cached-job'
  globalThis.fetch = (async (url) => Response.json(
    new URL(String(url)).pathname === '/api/json'
      ? { jobs: [{ name: jobName, color: 'blue' }] }
      : {}
  )) as typeof fetch

  const host = mockHost({
    settings: {
      jenkinsUrl: 'https://jenkins.example.invalid',
      username: 'demo',
      apiToken: 'synthetic-token'
    }
  })
  activeWorker = await mountWorker(main, { host })

  await activeWorker.request('jenkins.dashboard', { force: true })
  jobName = 'synthetic-fresh-job'
  const cached = await activeWorker.request('jenkins.dashboard', { force: false })
  assert.deepEqual(cached.jobs.map((job) => job.fullName), ['synthetic-cached-job'])

  host.respond('storage.set', () => {
    throw new Error('Storage value exceeds 256 KiB')
  })
  const fresh = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.deepEqual(fresh.jobs.map((job) => job.fullName), ['synthetic-fresh-job'])
  assert.equal(fresh.fromCache, false)
  assert.equal(fresh.error, undefined)
})

const favoriteTestSettings = {
  jenkinsUrl: 'https://jenkins.example.invalid',
  username: 'demo',
  apiToken: 'x'.repeat(8)
}

function mockLargeDashboard() {
  const jobs = Array.from({ length: 1040 }, (_, i) => {
    const name = `synthetic-job-${String(i).padStart(4, '0')}`
    const url = `${favoriteTestSettings.jenkinsUrl}/job/${name}/`
    return {
      name, fullName: name, url, color: 'blue',
      lastBuild: {
        number: 42, result: 'SUCCESS', building: false, timestamp: 1700000000000,
        duration: 15000, url: `${url}42/`
      }
    }
  })
  const requests: string[] = []
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname
    requests.push(path)
    return Response.json(path === '/api/json' ? { jobs } : {})
  }
  return requests
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

test('toggles favorites on a 1,040-job dashboard without a fetch or push', async () => {
  const requests = mockLargeDashboard()
  const host = mockHost({ settings: favoriteTestSettings })
  activeWorker = await mountWorker(main, { host })
  const dashboard = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.equal(dashboard.jobs.length, 1040)
  assert.ok(jsonBytes(dashboard) > 256 * 1024)

  const fullName = 'synthetic-job-0001'
  requests.length = 0
  const reply = await activeWorker.request('jenkins.toggleFavorite', { fullName })
  assert.deepEqual(reply, { ok: true, favorites: [fullName] })
  assert.ok(jsonBytes(reply) < 1024)
  assert.deepEqual(await activeWorker.request('jenkins.toggleFavorite', { fullName }), {
    ok: true, favorites: []
  })
  assert.deepEqual(requests, [], 'a favorite toggle must not fetch Jenkins')
  assert.deepEqual(activeWorker.posts.map(({ event }) => event), [], 'a toggle must not push a dashboard')
})

test('keeps a 1,040-job panel in sync from favorite replies despite stale data', async (t) => {
  const requests = mockLargeDashboard()
  let dashboard: JenkinsDashboardData
  let finishDashboard!: (data: JenkinsDashboardData) => void
  let finishDetail!: (detail: JenkinsJobDetail) => void
  const staleDashboard = new Promise<JenkinsDashboardData>((resolve) => { finishDashboard = resolve })
  const staleDetail = new Promise<JenkinsJobDetail>((resolve) => { finishDetail = resolve })
  const host = mockHost({
    settings: favoriteTestSettings,
    requests: {
      'jenkins.dashboard': (input) => input?.force ? staleDashboard : dashboard,
      'jenkins.jobDetail': () => staleDetail
    }
  })
  activeWorker = await mountWorker(main, { host })
  dashboard = await activeWorker.request('jenkins.dashboard', { force: true })
  const job = dashboard.jobs.find((job) => job.fullName === 'synthetic-job-0001')!
  const ui = await mount(panel, { host, persisted: { plugin: { defaultViewTab: 'jobs' } } })
  t.after(() => ui.unmount())
  const button = (text: string) => ({ type: 'Button', text })
  const filter = { type: 'Tabs', label: 'Status Filter' }
  const firstStar = ui.findAll(button('☆'))[0]!
  const targetStar = ui.findAll(button('☆'))[1]!
  // activate() schedules a startup refresh 500 ms out; let its fetches and push land before
  // asserting that a favorite toggle does neither.
  const deadline = Date.now() + 5000
  while (
    !['/api/json', '/queue/api/json', '/computer/api/json'].every((path) => requests.includes(path)) ||
    !activeWorker.posts.some(({ event }) => event === 'jenkins.refreshed')
  ) {
    assert.ok(Date.now() < deadline, 'the startup refresh did not finish within 5s')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  requests.length = 0
  const postsBefore = activeWorker.posts.length
  const callCount = host.callsOf('plugin.request').length
  await Promise.all([ui.press(targetStar), ui.press(targetStar), ui.press(firstStar)])
  assert.ok(ui.find(button('★')), 'the row updates without a dashboard event')
  assert.equal(ui.findAll({ type: 'Button', text: /^synthetic-job-/ })[0]?.text, job.name)
  assert.deepEqual(host.callsOf('plugin.request').slice(callCount), [
    { name: 'jenkins.toggleFavorite', input: { fullName: job.fullName } }
  ])
  assert.deepEqual(requests, [])
  assert.deepEqual(activeWorker.posts.slice(postsBefore).map(({ event }) => event), [])

  await ui.post('jenkins.refreshed', dashboard)
  assert.ok(ui.find(button('★')), 'a stale push must not undo a star')
  await ui.select(filter, 'favorites')
  assert.ok(ui.find(button(job.name)))

  const actions = [
    ui.press({ type: 'IconButton', label: 'Refresh Jenkins' }),
    ui.press(button(job.name))
  ]
  const staleJob = { ...job, isFavorite: true }
  try {
    // Actions wait for all host requests, but another settle pass can render pending state.
    await new Promise<void>(setImmediate)
    actions.push(ui.press(button('★ Starred')), ui.settled())
    await new Promise<void>(setImmediate)
    assert.ok(ui.find(button('☆ Star')), 'the detail star updates before either read completes')
  } finally {
    finishDetail({ job: staleJob, builds: [], parameters: [] })
    finishDashboard({
      ...dashboard, fromCache: true,
      jobs: dashboard.jobs.map((entry) => entry === job ? staleJob : entry)
    })
    await Promise.all(actions)
  }
  assert.ok(ui.find(button('☆ Star')), 'a late detail response must not restore a removed star')
  await ui.press(button('← Back'))
  assert.ok(ui.find({ type: 'Badge', text: 'Cached' }))
  assert.equal(ui.find(button(job.name)), null, 'the late cached dashboard must not restore the favorite')
  assert.deepEqual(ui.errors, [])
})

test('shows favorite failures without changing the saved star and permits retry', async (t) => {
  const job = {
    name: 'synthetic-job', fullName: 'synthetic-job', url: 'https://jenkins.example.invalid/job/synthetic-job/',
    status: 'success' as const, color: 'blue', building: false, buildable: true, inQueue: false
  }
  const host = mockHost({ requests: {
    'jenkins.dashboard': {
      jobs: [job], queue: [], activeBuilds: [], executors: { busy: 0, total: 0 },
      counts: { building: 0, failed: 0, unstable: 0, success: 1, total: 1, queue: 0 }, fetchedAt: 0
    }
  } })
  const ui = await mount(panel, { host, persisted: { plugin: { defaultViewTab: 'jobs' } } })
  t.after(() => ui.unmount())
  const star = { type: 'Button', text: '☆' }
  let failWrite!: (error: Error) => void
  const failedWrite = new Promise<never>((_, reject) => { failWrite = reject })
  host.respond('plugin.request', () => failedWrite)
  const pressing = ui.press(star)
  try {
    await new Promise<void>(setImmediate)
    assert.equal(ui.find(star)?.disabled, true)
  } finally {
    failWrite(new Error('Storage unavailable'))
    await pressing
  }
  assert.ok(ui.find({ type: 'Callout', label: 'Failed to update favorite' }))
  assert.ok(ui.find({ type: 'Text', text: 'Storage unavailable' }))
  assert.equal(ui.find(star)?.disabled, false)

  host.respond('plugin.request', { output: { ok: false, favorites: [job.fullName] } })
  await ui.press(star)
  assert.ok(ui.find({ type: 'Callout', label: 'Failed to update favorite' }))
  assert.equal(ui.find(star)?.disabled, false)

  host.respond('plugin.request', { output: { ok: true, favorites: [job.fullName] } })
  await ui.press(star)
  assert.ok(ui.find({ type: 'Button', text: '★' }))
  assert.equal(ui.find({ type: 'Callout', label: 'Failed to update favorite' }), null)
})

test('fetches jobDetail, triggers parameterized build with crumb, and reads consoleLog', async () => {
  let triggeredBody = ''
  let triggeredCrumb = ''

  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/crumbIssuer/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ crumbRequestField: 'Jenkins-Crumb', crumb: 'crumb-abc' })
      } as unknown as Response
    }
    if (u.includes('/buildWithParameters')) {
      triggeredBody = String(init?.body ?? '')
      triggeredCrumb = (init?.headers as Record<string, string>)['Jenkins-Crumb'] ?? ''
      return {
        ok: true,
        status: 201,
        headers: new Headers({ Location: 'https://jenkins.example.dev/queue/item/55/' })
      } as unknown as Response
    }
    if (u.includes('/logText/progressiveText')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'X-Text-Size': '25', 'X-More-Data': 'false' }),
        arrayBuffer: async () => new TextEncoder().encode('Started by user Demo\nOK\n').buffer
      } as unknown as Response
    }
    if (u.includes('/42/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ number: 42, building: false, result: 'SUCCESS' })
      } as unknown as Response
    }
    if (u.includes('/job/deploy-prod/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'deploy-prod',
          fullName: 'deploy-prod',
          color: 'blue',
          url: 'https://jenkins.example.dev/job/deploy-prod/',
          buildable: true,
          inQueue: false,
          property: [
            {
              parameterDefinitions: [
                {
                  name: 'ENV',
                  type: 'ChoiceParameterDefinition',
                  choices: ['staging', 'production'],
                  defaultParameterValue: { value: 'staging' }
                },
                {
                  name: 'DRY_RUN',
                  type: 'BooleanParameterDefinition',
                  defaultParameterValue: { value: true }
                }
              ]
            }
          ],
          builds: [
            {
              number: 42,
              result: 'SUCCESS',
              building: false,
              timestamp: 1700000000000,
              duration: 45000,
              url: 'https://jenkins.example.dev/job/deploy-prod/42/',
              actions: [
                { causes: [{ shortDescription: 'Started by user Demo' }] },
                { parameters: [{ name: 'VERSION', value: '1.2.9' }] }
              ]
            }
          ]
        })
      } as unknown as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jobs: [], items: [], busyExecutors: 0, totalExecutors: 2 })
    } as unknown as Response
  }) as typeof fetch

  const host = mockHost({
    settings: {
      jenkinsUrl: 'https://jenkins.example.dev',
      username: 'demo',
      apiToken: 'tok_example_123456'
    }
  })
  activeWorker = await mountWorker(main, { host })

  const detail = await activeWorker.request('jenkins.jobDetail', { fullName: 'deploy-prod' })
  assert.equal(detail.parameters.length, 2)
  assert.equal(detail.builds[0]?.cause, 'Started by user Demo')
  assert.equal(detail.builds[0]?.version, '1.2.9')
  assert.equal(detail.builds[0]?.parameters?.VERSION, '1.2.9')
  assert.equal(main.incrementVersion('1.2.9'), '1.2.10')
  assert.equal(main.incrementVersion('v2.0.05'), 'v2.0.06')
  assert.equal(main.incrementVersion('1.0.3-rc.1'), '1.0.3-rc.2')

  const trigger = await activeWorker.request('jenkins.triggerBuild', {
    fullName: 'deploy-prod',
    parameters: { ENV: 'production', DRY_RUN: false }
  })
  assert.equal(trigger.ok, true)
  assert.equal(triggeredCrumb, 'crumb-abc')
  assert.ok(triggeredBody.includes('ENV=production'))
  assert.ok(triggeredBody.includes('DRY_RUN=false'))

  const log = await activeWorker.request('jenkins.consoleLog', {
    fullName: 'deploy-prod',
    buildNumber: 42,
    start: 0
  })
  assert.equal(log.buildNumber, 42)
  assert.equal(log.result, 'SUCCESS')
  assert.ok(log.text.includes('Started by user Demo'))
})

// ---- v1.1.0: stage view, live log, build details -------------------------

function jsonResp(status: number, body: unknown): Response {
  const text = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: new Headers(),
    json: async () => JSON.parse(text),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer
  } as unknown as Response
}

function bytesResp(bytes: Uint8Array, headers: Record<string, string>): Response {
  return {
    ok: true,
    status: 200,
    statusText: '',
    headers: new Headers(headers),
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  } as unknown as Response
}

function jenkinsHost() {
  return mockHost({
    settings: {
      jenkinsUrl: 'https://jenkins.example.invalid',
      username: 'demo',
      apiToken: 'tok_example_123456'
    }
  })
}

const defaultRoute = () => jsonResp(200, { jobs: [], items: [], busyExecutors: 0, totalExecutors: 2 })

test('stage runs keep the first five runs, map stages, and hide a 404 stage view', async () => {
  const runs = Array.from({ length: 6 }, (_, i) => ({
    id: String(50 - i),
    name: `#${50 - i}`,
    status: i === 0 ? 'IN_PROGRESS' : 'FAILED',
    durationMillis: 1000 * i,
    stages: [
      { id: '7', name: 'Build', status: 'SUCCESS', startTimeMillis: 1700000000000, durationMillis: 5000 },
      { id: '9', name: 'Deploy', status: 'UNSTABLE', startTimeMillis: 1700000005000, durationMillis: 800 }
    ]
  }))
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    if (u.includes('/job/pipeline-app/wfapi/runs')) return jsonResp(200, runs)
    if (u.includes('/job/freestyle-job/wfapi/runs')) return jsonResp(404, 'Not Found')
    if (u.includes('/job/broken-job/wfapi/runs')) return jsonResp(500, 'boom')
    return defaultRoute()
  }) as typeof fetch

  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const stages = await activeWorker.request('jenkins.stages', { fullName: 'pipeline-app' })
  assert.equal(stages.runs.length, 5)
  assert.equal(stages.runs[0]?.buildNumber, 50)
  assert.equal(stages.runs[0]?.status, 'IN_PROGRESS')
  assert.equal(stages.runs[0]?.stages[1]?.status, 'UNSTABLE')
  assert.equal(stages.unavailable, undefined)
  assert.equal(stages.error, undefined)

  const freestyle = await activeWorker.request('jenkins.stages', { fullName: 'freestyle-job' })
  assert.equal(freestyle.unavailable, true, '404 means no stage view')
  assert.equal(freestyle.error, undefined, '404 must not show an error')
  assert.deepEqual(freestyle.runs, [])

  const broken = await activeWorker.request('jenkins.stages', { fullName: 'broken-job' })
  assert.equal(broken.unavailable, undefined)
  assert.ok(broken.error?.includes('Jenkins API error (500)'))
  assert.deepEqual(broken.runs, [])
  assert.equal(main.CURRENT_VERSION, '1.1.0')
})

test('consoleLog loads only the tail of a big log, keeps line and UTF-8 boundaries, and follows by offset', async () => {
  const lines = Array.from({ length: 200000 }, (_, i) => `log line ${i}\n`).join('')
  let log = new TextEncoder().encode(lines)
  const seen: string[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    seen.push(`${init?.method ?? 'GET'} ${u}`)
    if (u.includes('/42/logText/progressiveText')) {
      const start = Number(new URL(u).searchParams.get('start') ?? '0')
      const method = init?.method ?? 'GET'
      const headers = { 'X-Text-Size': String(log.length), 'X-More-Data': 'false' }
      if (method === 'HEAD') return bytesResp(new Uint8Array(), headers)
      return bytesResp(log.subarray(start), headers)
    }
    if (u.includes('/42/api/json')) return jsonResp(200, { number: 42, building: true, result: null })
    return defaultRoute()
  }) as typeof fetch

  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const first = await activeWorker.request('jenkins.consoleLog', { fullName: 'deploy-prod', buildNumber: 42 })
  assert.ok(seen.some((s) => s.startsWith('HEAD ') && s.includes('start=0')), 'size probe is a HEAD request')
  assert.equal(first.cut, true, 'a big log says it was cut')
  assert.ok(first.text.length <= 1024 * 1024, 'tail is at most 1 MiB')
  assert.ok(first.text.startsWith('log line '), 'the partial first line is dropped')
  assert.ok(first.text.endsWith('log line 199999\n'))
  assert.equal(first.textSize, log.length)

  // The build writes more; the next poll asks only for the new bytes.
  log = new TextEncoder().encode(`${lines}tail line\n`)
  const next = await activeWorker.request('jenkins.consoleLog', {
    fullName: 'deploy-prod',
    buildNumber: 42,
    start: first.textSize
  })
  assert.equal(next.text, 'tail line\n')
  assert.equal(next.cut, undefined)
  assert.equal(next.serverSize, log.length)
})

test('consoleLog never splits a UTF-8 character at a start offset or at the end of the log', async () => {
  // "é" is C3 A9 in UTF-8. Offset 1 lands on the continuation byte A9.
  const log = new TextEncoder().encode('é'.repeat(10) + '\nok\n')
  let served = log.subarray(0, 0)
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/7/logText/progressiveText')) {
      const start = Number(new URL(u).searchParams.get('start') ?? '0')
      return bytesResp(served.subarray(start), { 'X-Text-Size': String(served.length), 'X-More-Data': 'false' })
    }
    if (u.includes('/7/api/json')) return jsonResp(200, { number: 7, building: true, result: null })
    void init
    return defaultRoute()
  }) as typeof fetch

  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  served = log
  const midChar = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 7, start: 1 })
  assert.equal(midChar.text, 'é'.repeat(9) + '\nok\n')
  assert.ok(!midChar.text.includes('\uFFFD'))

  // A log still being written ends with half of "é": hold it back until the next poll.
  served = new Uint8Array([0x61, 0x62, 0xc3])
  const partial = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 7, start: 0 })
  assert.equal(partial.text, 'ab')
  assert.equal(partial.textSize, 2)

  served = new Uint8Array([0x61, 0x62, 0xc3, 0xa9])
  const rest = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 7, start: partial.textSize })
  assert.equal(rest.text, 'é')
})

test('consoleLog refuses a build number that is not a positive integer', async () => {
  const seen: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    seen.push(String(url))
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const log = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: -1, start: 0 })
  assert.equal(log.error, 'Invalid build number.')
  assert.equal(seen.length, 0, 'no request for an invalid id')
})

test('stage log turns Jenkins HTML into plain text, bounds nodes, and refuses invalid ids', async () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ id: String(20 + i), name: `step ${i}`, status: 'SUCCESS' }))
  const requested: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    requested.push(u)
    if (u.includes('/42/execution/node/7/wfapi/describe')) return jsonResp(200, { stageFlowNodes: nodes })
    if (u.includes('/42/execution/node/22/wfapi/log')) {
      return jsonResp(200, {
        text:
          '<span class="timestamp"><b>02:11:06</b> </span><span style="display: none">[2026-12-31T19:11:06.828Z]</span>' +
          'echo &lt;script&gt;alert(1)&lt;/script&gt; &amp;lt;',
        length: 90,
        hasMore: true
      })
    }
    if (u.includes('/execution/node/')) return jsonResp(200, { text: 'step ok', length: 7, hasMore: false })
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const log = await activeWorker.request('jenkins.stageLog', { fullName: 'pipeline-app', buildNumber: 42, stageId: '7' })
  assert.equal(log.error, undefined)
  assert.equal(log.nodes.length, 10, 'at most 10 flow nodes are read')
  assert.equal(log.nodesHidden, 2)
  assert.equal(log.nodes[0]?.id, '22', 'the last 10 steps are kept, the failing one is usually last')
  assert.equal(log.nodes[9]?.id, '31')
  assert.equal(log.nodes[0]?.text, '02:11:06 echo <script>alert(1)</script> &lt;')
  assert.equal(log.nodes[0]?.hasMore, true)
  assert.equal(log.nodes[1]?.text, 'step ok')
  assert.equal(requested.filter((u) => u.includes('/wfapi/log')).length, 10)

  const bad = await activeWorker.request('jenkins.stageLog', { fullName: 'pipeline-app', buildNumber: 42, stageId: '7/../8' })
  assert.equal(bad.error, 'Invalid build number or stage id.')
  const badBuild = await activeWorker.request('jenkins.stageLog', { fullName: 'pipeline-app', buildNumber: 0, stageId: '7' })
  assert.equal(badBuild.error, 'Invalid build number or stage id.')
  assert.ok(!requested.some((u) => u.includes('..')), 'no invalid id reached a path')
})

test('build details read both changeSet shapes, hide password values, and encode artifact paths', async () => {
  const commitItems = Array.from({ length: 25 }, (_, i) => ({
    commitId: `abcdef${String(i).padStart(4, '0')}0000`,
    msg: `fix ${i}\nlong body`,
    author: { fullName: 'Demo Dev' }
  }))
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    if (u.includes('/job/pipeline-app/42/api/json')) {
      return jsonResp(200, {
        url: 'https://other-origin.example.invalid/job/pipeline-app/42/',
        changeSets: [{ items: commitItems }],
        actions: [{ parameters: [{ name: 'VERSION', value: '1.2.9' }, { name: 'DB_PASSWORD' }] }],
        artifacts: [{ fileName: 'unit report.txt', relativePath: 'reports/unit test #1.txt' }, { fileName: 'bad', relativePath: '../secret' }]
      })
    }
    if (u.includes('/job/freestyle-job/9/api/json')) {
      return jsonResp(200, {
        changeSet: { items: [{ commitId: '0123456789abcdef', msg: 'single shape', author: { fullName: 'Ana' } }] },
        actions: [],
        artifacts: []
      })
    }
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const pipeline = await activeWorker.request('jenkins.buildDetail', { fullName: 'pipeline-app', buildNumber: 42 })
  assert.equal(pipeline.commits.length, 20)
  assert.equal(pipeline.commitsHidden, 5)
  assert.equal(pipeline.commits[0]?.id, 'abcdef00')
  assert.equal(pipeline.commits[0]?.message, 'fix 0')
  assert.equal(pipeline.commits[0]?.author, 'Demo Dev')
  assert.deepEqual(pipeline.parameters, [
    { name: 'VERSION', value: '1.2.9', hidden: false },
    { name: 'DB_PASSWORD', hidden: true }
  ])
  assert.deepEqual(pipeline.artifacts, [
    {
      name: 'unit report.txt',
      href: 'https://jenkins.example.invalid/job/pipeline-app/42/artifact/reports/unit%20test%20%231.txt'
    }
  ])
  assert.equal(pipeline.url, 'https://jenkins.example.invalid/job/pipeline-app/42/', 'links use the configured origin')

  const freestyle = await activeWorker.request('jenkins.buildDetail', { fullName: 'freestyle-job', buildNumber: 9 })
  assert.equal(freestyle.commits[0]?.id, '01234567')
  assert.equal(freestyle.commits[0]?.author, 'Ana')
  assert.equal(freestyle.commitsHidden, 0)
})

test('build detail and stage log refuse invalid ids before any request', async () => {
  const requested: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    requested.push(String(url))
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const detail = await activeWorker.request('jenkins.buildDetail', { fullName: 'pipeline-app', buildNumber: -3 })
  assert.equal(detail.error, 'Invalid build number.')
  const detailText = await activeWorker.request('jenkins.buildDetail', { fullName: 'pipeline-app', buildNumber: 1.5 })
  assert.equal(detailText.error, 'Invalid build number.')
  assert.equal(requested.length, 0)
})

// Jenkins-like file: its X-Text-Size is the file's byte count, but the body it sends is
// changed (CRLF, or console notes stripped), so body length and byte count differ.
for (const variant of ['crlf', 'strip'] as const) {
  test(`consoleLog follows Jenkins byte offsets when the body is ${variant === 'crlf' ? 'longer' : 'shorter'} than the byte count`, async () => {
    const state = { file: 'start of the build\n' }
    const transform = (part: string) =>
      variant === 'crlf'
        ? part.replace(/\n/g, '\r\n')
        : part.replace(/<!--note-->[^\n]*\n/g, '')
    const starts: number[] = []
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/9/logText/progressiveText')) {
        const start = Number(new URL(u).searchParams.get('start') ?? '0')
        const headers = { 'X-Text-Size': String(new TextEncoder().encode(state.file).length), 'X-More-Data': 'false' }
        if ((init?.method ?? 'GET') === 'HEAD') return bytesResp(new Uint8Array(), headers)
        starts.push(start)
        const bytes = new TextEncoder().encode(state.file)
        // Like Jenkins: an offset past the end gets the whole log again.
        const from = start <= bytes.length ? start : 0
        const body = transform(new TextDecoder().decode(bytes.subarray(from)))
        return bytesResp(new TextEncoder().encode(body), headers)
      }
      if (u.includes('/9/api/json')) return jsonResp(200, { number: 9, building: true, result: null })
      return defaultRoute()
    }) as typeof fetch
    activeWorker = await mountWorker(main, { host: jenkinsHost() })

    const first = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 9 })
    let seen = first.text
    let size = first.textSize
    assert.equal(size, state.file.length, 'first answer ends at Jenkins byte count')

    for (let i = 0; i < 13; i += 1) {
      state.file += variant === 'strip' ? `<!--note-->hidden ${i}\nline ${i}\n` : `line ${i} "q" \u001b[32mok\u001b[0m\n`
      const next: JenkinsConsoleLog = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 9, start: size })
      assert.equal(next.textSize, new TextEncoder().encode(state.file).length, `poll ${i} ends at byte count`)
      assert.equal(next.serverSize, next.textSize)
      assert.equal(next.skipped, undefined, 'no text was skipped')
      seen += next.text
      size = next.textSize
    }
    assert.equal(starts.every((st, idx) => idx === 0 || st <= new TextEncoder().encode(state.file).length), true)
    // Every poll started at the previous end: no full reload.
    assert.equal(starts.filter((st, idx) => idx > 0 && st === 0).length, 0, 'no poll restarted from 0')
    assert.ok(!seen.includes('hidden') || variant === 'crlf', 'stripped notes never show up')
    assert.ok(seen.includes('line 12'))
  })
}

test('a log answer stays under 512 KiB of JSON, even for a 3 MB log full of quotes and ANSI codes', async () => {
  const line = '"quoted" \u001b[31mred\u001b[0m \u00e9 output line\n'
  const state = { file: line.repeat(30000) }
  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/11/logText/progressiveText')) {
      const start = Number(new URL(u).searchParams.get('start') ?? '0')
      const bytes = new TextEncoder().encode(state.file)
      const headers = { 'X-Text-Size': String(bytes.length), 'X-More-Data': 'false' }
      if ((init?.method ?? 'GET') === 'HEAD') return bytesResp(new Uint8Array(), headers)
      return bytesResp(bytes.subarray(start > bytes.length ? 0 : start), headers)
    }
    if (u.includes('/11/api/json')) return jsonResp(200, { number: 11, building: true, result: null })
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const first = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 11 })
  assert.ok(json(first) <= 512 * 1024, `first answer is ${json(first)} bytes`)
  assert.equal(first.cut, true)
  assert.equal(first.textSize, new TextEncoder().encode(state.file).length)

  // The log grows by 3 MB while the panel was paused: one answer, bounded, and it says so.
  state.file += line.repeat(30000)
  const grown = await activeWorker.request('jenkins.consoleLog', { fullName: 'j', buildNumber: 11, start: first.textSize })
  assert.ok(json(grown) <= 512 * 1024, `delta answer is ${json(grown)} bytes`)
  assert.equal(grown.skipped, true, 'the answer says that output was skipped')
  assert.equal(grown.textSize, new TextEncoder().encode(state.file).length)
  assert.ok(grown.text.endsWith(line))
  assert.ok(json(first.text) >= 0.9 * 400 * 1024, `first answer keeps ${json(first.text)} bytes of text, not a fraction of the cap`)
})

test('Jenkins text over 2000 characters is cut and marked, so the host never refuses the panel', async () => {
  const long = 'x'.repeat(20000)
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    if (u.includes('/job/pipeline-app/42/api/json')) {
      return jsonResp(200, {
        changeSet: { items: [{ commitId: 'abcdef123456', msg: 'fix', author: { fullName: long } }] },
        actions: [{ parameters: [{ name: long, value: long }] }],
        artifacts: [{ fileName: long, relativePath: 'out/report.txt' }]
      })
    }
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })

  const detail = await activeWorker.request('jenkins.buildDetail', { fullName: 'pipeline-app', buildNumber: 42 })
  const marked = (t: string) => t.length <= 2000 + '… (cut)'.length && t.endsWith('… (cut)')
  assert.ok(marked(detail.commits[0]?.author ?? ''), 'commit author is cut')
  assert.ok(marked(detail.parameters[0]?.name ?? ''), 'parameter name is cut')
  assert.ok(marked(detail.parameters[0]?.value ?? ''), 'parameter value is cut')
  assert.ok(marked(detail.artifacts[0]?.name ?? ''), 'artifact name is cut')
  assert.equal(detail.commits[0]?.message, 'fix', 'short text is kept as it is')
})

test('stage log deadline: the newest steps are read first, and the answer keeps their order', async () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ id: String(20 + i), name: `step ${i}`, status: 'SUCCESS' }))
  const readNodes: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    if (u.includes('/42/execution/node/7/wfapi/describe')) return jsonResp(200, { stageFlowNodes: nodes })
    const m = /\/execution\/node\/(\d+)\/wfapi\/log/.exec(u)
    if (m) {
      readNodes.push(m[1] ?? '')
      await new Promise((resolve) => setTimeout(resolve, 100))
      return jsonResp(200, { text: `step ${m[1]}`, hasMore: false })
    }
    return defaultRoute()
  }) as typeof fetch
  stageLogLimits.deadlineMs = 250
  try {
    activeWorker = await mountWorker(main, { host: jenkinsHost() })
    const log = await activeWorker.request('jenkins.stageLog', { fullName: 'pipeline-app', buildNumber: 42, stageId: '7' })
    assert.equal(readNodes[0], '31', 'the newest step is read first')
    assert.ok(!readNodes.includes('22') || readNodes.indexOf('22') > readNodes.indexOf('31'))
    assert.ok(log.nodes.length >= 2 && log.nodes.length < 10, `read ${log.nodes.length} steps before the deadline`)
    const ids = log.nodes.map((n) => Number(n.id))
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'the answer is in step order')
    assert.equal(ids.at(-1), 31, 'the newest step is kept')
    assert.equal(log.nodesHidden, 12 - log.nodes.length, 'steps not read are counted')
  } finally {
    stageLogLimits.deadlineMs = 20000
  }
})

// Starter and canceller (synthetic names only).
const CAUSE_ACTION = (causes: Array<Record<string, unknown>>) => ({ _class: 'hudson.model.CauseAction', causes })
const INTERRUPT_ACTION = (causes: Array<Record<string, unknown>>) => ({
  _class: 'jenkins.model.InterruptedBuildAction',
  causes
})
const USER_INTERRUPT = { _class: 'jenkins.model.CauseOfInterruption$UserInterruption', shortDescription: 'Aborted by Alex Example' }
const buildOf = (result: string | null, actions: unknown[]) =>
  main.normalizeBuild({ number: 7, result, building: false, timestamp: 1000, duration: 5, url: 'u', actions: actions as never })

test('a GitLab push build names the person who pushed, not the branch event', () => {
  const b = buildOf('SUCCESS', [
    CAUSE_ACTION([{ _class: 'jenkins.branch.BranchEventCause', shortDescription: 'Push event to branch main' }]),
    CAUSE_ACTION([{ _class: 'com.dabsquared.gitlab.GitLabWebHookCause', shortDescription: 'Started by GitLab push by Sam Example' }])
  ])
  assert.equal(b.cause, 'Started by GitLab push by Sam Example')
  assert.equal(b.abortedBy, undefined)
})

test('a user start keeps the person, a timer start and branch indexing keep their text', () => {
  assert.equal(
    buildOf('SUCCESS', [CAUSE_ACTION([{ shortDescription: 'Started by user Sam Example', userName: 'Sam Example' }])]).cause,
    'Started by user Sam Example'
  )
  assert.equal(
    buildOf('SUCCESS', [CAUSE_ACTION([{ shortDescription: 'Started by user Alex Example' }])]).cause,
    'Started by user Alex Example'
  )
  assert.equal(buildOf('SUCCESS', [CAUSE_ACTION([{ shortDescription: 'Started by timer' }])]).cause, 'Started by timer')
  assert.equal(
    buildOf('SUCCESS', [CAUSE_ACTION([{ shortDescription: 'Branch indexing' }])]).cause,
    'Branch indexing'
  )
  assert.equal(
    buildOf('SUCCESS', [CAUSE_ACTION([{ shortDescription: 'Started by remote host' }])]).cause,
    'Started by remote host'
  )
})

test('a user cancel names the canceller, and the starter stays the starter', () => {
  const b = buildOf('ABORTED', [
    CAUSE_ACTION([{ shortDescription: 'Started by user Sam Example', userName: 'Sam Example' }]),
    INTERRUPT_ACTION([USER_INTERRUPT])
  ])
  assert.equal(b.cause, 'Started by user Sam Example')
  assert.equal(b.abortedBy, 'Alex Example')
})

test('a timeout or a superseded build names nobody, and a successful build shows no cancel', () => {
  const timeout = buildOf('ABORTED', [
    CAUSE_ACTION([{ shortDescription: 'Started by timer' }]),
    INTERRUPT_ACTION([{ _class: 'jenkins.model.CauseOfInterruption$TimeoutCause', shortDescription: 'Aborted by timeout' }])
  ])
  assert.equal(timeout.abortedBy, undefined)
  assert.equal(timeout.cause, 'Started by timer')

  const success = buildOf('SUCCESS', [
    CAUSE_ACTION([{ shortDescription: 'Started by user Sam Example', userName: 'Sam Example' }]),
    INTERRUPT_ACTION([USER_INTERRUPT])
  ])
  assert.equal(success.abortedBy, undefined, 'an interruption on a successful build is not a cancel')
  assert.equal(success.cause, 'Started by user Sam Example', 'an interruption is never the start cause')

  const onlyInterrupt = buildOf('ABORTED', [INTERRUPT_ACTION([USER_INTERRUPT])])
  assert.equal(onlyInterrupt.cause, undefined)
  assert.equal(onlyInterrupt.abortedBy, 'Alex Example')
})

// Recent Builds (dashboard). Main tree and lean tree are told apart by the `causes[` in the lean one.
const recentBuildJob = (fullName: string, timestamp: number, number = 3) => ({
  fullName,
  url: `https://jenkins.example.invalid/job/${fullName}/`,
  lastBuild: {
    number,
    result: 'SUCCESS',
    building: false,
    timestamp,
    duration: 1000,
    url: `https://jenkins.example.invalid/job/${fullName}/${number}/`,
    actions: [CAUSE_ACTION([{ _class: 'hudson.triggers.TimerTrigger$TimerTriggerCause', shortDescription: 'Started by timer' }])]
  }
})

function dashboardRoutes(leanJobs: unknown[] | 'fail' | 'slow', mainJobs: unknown[] = []) {
  globalThis.fetch = (async (url: unknown) => {
    const u = decodeURIComponent(String(url))
    if (u.includes('causes[')) {
      if (leanJobs === 'fail') return jsonResp(500, {})
      if (leanJobs === 'slow') return new Promise(() => {}) as never
      return jsonResp(200, { jobs: leanJobs })
    }
    if (u.includes('/api/json?tree=jobs[')) return jsonResp(200, { jobs: mainJobs })
    return defaultRoute()
  }) as typeof fetch
}

test('Recent Builds shows the newest builds of every level, newest first, at most 20', async () => {
  const deep = (levels: number, leaf: unknown): unknown => {
    let node: Record<string, unknown> = leaf as Record<string, unknown>
    for (let i = 1; i < levels; i++) node = { fullName: `demo/l${i}`, url: '', jobs: [node] }
    return node
  }
  const flat = Array.from({ length: 25 }, (_, i) => recentBuildJob(`demo-${String(i).padStart(2, '0')}`, 1000 + i))
  const newestDeep = deep(6, recentBuildJob('demo/l1/l2/l3/l4/l5/deep-job', 9000))
  dashboardRoutes([...flat, newestDeep])
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  const rows = data.recentBuilds ?? []
  assert.equal(rows.length, 20, 'at most 20 rows')
  assert.equal(rows[0]?.jobFullName, 'demo/l1/l2/l3/l4/l5/deep-job', 'the newest build, at level 6, is first')
  const times = rows.map((r) => r.timestamp)
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first')
})

test('Recent Builds keeps a stable order for equal timestamps and skips entries without a timestamp', async () => {
  dashboardRoutes([
    recentBuildJob('demo-b', 5000),
    recentBuildJob('demo-a', 5000),
    recentBuildJob('demo-none', 0)
  ])
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.deepEqual(
    (data.recentBuilds ?? []).map((r) => r.jobFullName),
    ['demo-a', 'demo-b'],
    'equal times sort by job name, and the entry without a time is skipped'
  )
})

test('Recent Builds carries the starter and the canceller of each build', async () => {
  const cancelled = recentBuildJob('demo-app', 7000, 12)
  cancelled.lastBuild.result = 'ABORTED'
  ;(cancelled.lastBuild.actions as unknown[]).push(INTERRUPT_ACTION([USER_INTERRUPT]))
  dashboardRoutes([cancelled])
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.equal(data.recentBuilds?.[0]?.cause, 'Started by timer')
  assert.equal(data.recentBuilds?.[0]?.abortedBy, 'Alex Example')
})

test('a failed lean read still loads the dashboard, with Recent Builds from the jobs tree', async () => {
  dashboardRoutes('fail', [recentBuildJob('demo-app', 4000, 7)])
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.equal(data.error, undefined, 'the dashboard is not an error')
  assert.equal(data.jobs.length, 1)
  assert.equal(data.recentBuilds?.[0]?.jobFullName, 'demo-app')
  assert.equal(data.recentBuilds?.[0]?.number, 7)
})

test('the lean read uses six jobs levels, the jobs tree stays at three', () => {
  const lean = main.deepJobsTree('fullName', 6)
  assert.equal((lean.match(/jobs\[/g) ?? []).length, 6)
  const main3 = main.deepJobsTree('fullName', 3)
  assert.equal((main3.match(/jobs\[/g) ?? []).length, 3)
})

test('a 425-job dashboard keeps Recent Builds at 20 rows and well under the push limit', async () => {
  const jobs = Array.from({ length: 425 }, (_, i) =>
    recentBuildJob(`team-${i % 7}/repo-${i}`, 10000 + i, i + 1)
  )
  dashboardRoutes(jobs, jobs.slice(0, 50))
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.equal(data.recentBuilds?.length, 20)
  const kib = Math.round(new TextEncoder().encode(JSON.stringify(data)).length / 1024)
  console.log(`dashboard with 425 jobs: ${kib} KiB`)
  assert.ok(kib < 256, `dashboard is ${kib} KiB`)
})

test('an encoded multibranch job name is requested raw, so the path carries %252F', async () => {
  const seen: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    seen.push(u)
    if (u.includes('/job/group%252Frepo/api/json')) return jsonResp(200, { name: 'repo', fullName: 'group%2Frepo', builds: [], parameters: [] })
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  await activeWorker.request('jenkins.jobDetail', { fullName: 'group%2Frepo' })
  assert.ok(seen.some((u) => u.includes('/job/group%252Frepo/')), 'the raw name is encoded once more: %252F')
})

test('a lean read that hangs is dropped after 10 s, and the dashboard loads from the jobs tree', async () => {
  dashboardRoutes('slow', [recentBuildJob('demo-app', 4000, 7)])
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const started = Date.now()
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.ok(Date.now() - started < 12000, 'the dashboard does not wait past the lean limit')
  assert.equal(data.error, undefined)
  assert.equal(data.recentBuilds?.[0]?.jobFullName, 'demo-app')
})

test('an upstream project named "deploy by night" is not a person', () => {
  const b = buildOf('SUCCESS', [
    CAUSE_ACTION([{ shortDescription: 'Started by timer' }, { shortDescription: 'Started by upstream project deploy by night' }])
  ])
  assert.equal(b.cause, 'Started by timer', 'no person in either cause, so the first start cause stays')
})

test('a job listed twice in the jobs tree, or twice in the lean read, appears once', async () => {
  const twice = [recentBuildJob('demo-app', 4000, 7), recentBuildJob('demo-app', 5000, 8)]
  dashboardRoutes(twice, twice)
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const data = await activeWorker.request('jenkins.dashboard', { force: true })
  assert.equal(data.jobs.length, 1, 'the jobs tree keeps one job')
  assert.equal(data.recentBuilds?.length, 1, 'Recent Builds keeps one row for it')
  assert.equal(data.recentBuilds?.[0]?.number, 8, 'the newest row is kept')
})

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const until = Date.now() + ms
  while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
}

test('aborting a refresh aborts the lean read too', async () => {
  let leanSignal: AbortSignal | undefined
  let leanStarted = false
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = decodeURIComponent(String(url))
    if (u.includes('causes[')) {
      leanSignal = init?.signal ?? undefined
      leanStarted = true
      return new Promise(() => {}) as never
    }
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  void activeWorker.command('jenkins.refresh').catch(() => {})
  await waitFor(() => leanStarted)
  assert.ok(leanStarted, 'the lean read started')
  await activeWorker.deactivate()
  assert.ok(leanSignal?.aborted, 'the lean read is aborted with the refresh')
})

test('a refresh stopped by a disconnect writes no cache and posts nothing', async () => {
  let jobsStarted = false
  let release: () => void = () => {}
  globalThis.fetch = (async (url: unknown) => {
    const u = decodeURIComponent(String(url))
    if (u.includes('causes[')) return defaultRoute()
    if (u.includes('/api/json?tree=jobs[')) {
      jobsStarted = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return jsonResp(200, { jobs: [] })
    }
    return defaultRoute()
  }) as typeof fetch
  activeWorker = await mountWorker(main, { host: jenkinsHost() })
  const before = activeWorker.posts.length
  void activeWorker.command('jenkins.refresh').catch(() => {})
  await waitFor(() => jobsStarted)
  await activeWorker.deactivate()
  release()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(activeWorker.posts.length, before, 'no jenkins.refreshed after the disconnect')
  assert.equal(activeWorker.host.data().storage['cachedDashboard'], undefined, 'no cache written')
})
