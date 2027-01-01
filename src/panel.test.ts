import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { JenkinsDashboardData, JenkinsJob, JenkinsRecentBuild } from './protocol'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const now = Date.now()
const job: JenkinsJob = {
  fullName: 'pipeline-app',
  name: 'pipeline-app',
  color: 'blue',
  status: 'success',
  building: false,
  url: 'https://jenkins.example.invalid/job/pipeline-app/',
  buildable: true,
  inQueue: false,
  lastBuild: { number: 42, result: 'SUCCESS', building: false, timestamp: now - 60000, duration: 9000, url: '' }
}

const dashboard: JenkinsDashboardData = {
  jobs: [job],
  queue: [],
  activeBuilds: [],
  executors: { busy: 0, total: 2 },
  counts: { building: 0, failed: 0, unstable: 0, success: 1, total: 1, queue: 0 },
  fetchedAt: now,
  needsSetup: false,
  config: {
    jenkinsUrl: 'https://jenkins.example.invalid',
    username: 'demo',
    hasToken: true,
    tokenPreview: 'tok_••••3456',
    pollIntervalSec: 30,
    viewName: ''
  }
}

test('job detail shows stages, a stage log, build details, and a live log', async () => {
  let consoleCalls = 0
  const host = mockHost({
    requests: {
      'jenkins.dashboard': dashboard,
      'jenkins.jobDetail': {
        job,
        builds: [{ number: 42, result: 'SUCCESS', building: false, timestamp: now - 60000, duration: 9000, url: '' }],
        parameters: []
      },
      'jenkins.stages': {
        fullName: 'pipeline-app',
        runs: [
          {
            buildNumber: 42,
            name: '#42',
            status: 'SUCCESS',
            durationMillis: 9000,
            stages: [
              { id: '7', name: 'Build', status: 'SUCCESS', startTimeMillis: 0, durationMillis: 5000 },
              { id: '9', name: 'Deploy', status: 'FAILED', startTimeMillis: 0, durationMillis: 4000 }
            ]
          }
        ]
      },
      'jenkins.stageLog': {
        fullName: 'pipeline-app',
        buildNumber: 42,
        stageId: '9',
        nodes: [{ id: '11', name: 'sh deploy', status: 'FAILED', text: 'exit <1>', hasMore: true }],
        nodesHidden: 0
      },
      'jenkins.buildDetail': {
        fullName: 'pipeline-app',
        buildNumber: 42,
        url: 'https://jenkins.example.invalid/job/pipeline-app/42/',
        commits: [{ id: 'abcdef12', message: 'fix deploy', author: 'Demo Dev' }],
        commitsHidden: 0,
        parameters: [{ name: 'DB_PASSWORD', hidden: true }],
        parametersHidden: 0,
        artifacts: [{ name: 'report.txt', href: 'https://jenkins.example.invalid/job/pipeline-app/42/artifact/report.txt' }],
        artifactsHidden: 0
      },
      'jenkins.consoleLog': () => {
        consoleCalls += 1
        if (consoleCalls === 1) {
          return { fullName: 'pipeline-app', buildNumber: 42, text: 'Started\n', hasMore: false, textSize: 8, building: true, result: null }
        }
        return { fullName: 'pipeline-app', buildNumber: 42, text: 'Done\n', hasMore: false, textSize: 13, building: false, result: 'SUCCESS' }
      }
    }
  })

  const p = await mount(panel, { host })
  const shown = () => JSON.stringify(p.tree())

  await p.press({ type: 'Button', text: 'pipeline-app' })
  assert.ok(shown().includes('Stages · last 1 build'), 'stage view above recent builds')
  assert.ok(shown().includes('Deploy'), 'stage rows are drawn')

  await p.toggle({ type: 'Collapsible', label: 'Details' })
  assert.ok(shown().includes('Demo Dev'), 'build details load on open')
  assert.ok(shown().includes('hidden'), 'password parameter is hidden')
  assert.ok(shown().includes('report.txt'), 'artifact link is drawn')

  await p.press({ type: 'Button', text: 'Deploy' })
  assert.ok(shown().includes('exit <1>'), 'stage log shows plain text')
  assert.ok(shown().includes('Open full build log'), 'cut stage log offers the full log')

  await p.press({ type: 'Button', text: 'Open full build log' })
  assert.ok(shown().includes('Started'), 'live log shows the first chunk')
  assert.ok(shown().includes('Live · updates every 3 s'), 'live log says it is following')

  await p.type({ type: 'Input', label: 'Search log' }, 'started')
  await sleep(350)
  p.rerender()
  assert.ok(shown().includes('1 matching line'), 'search counts matching lines after typing pauses')
  assert.ok(shown().includes('Save log'), 'the host offers files.saveAs, so Save log is drawn')

  p.unmount()
})

test('a job without a stage view shows no stage section, and a stage error shows a small message', async () => {
  const stageResponses = [
    { fullName: 'pipeline-app', runs: [], unavailable: true },
    { fullName: 'pipeline-app', runs: [], error: 'Jenkins API error (500): boom' }
  ]
  let index = 0
  const host = mockHost({
    requests: {
      'jenkins.dashboard': dashboard,
      'jenkins.jobDetail': { job, builds: [], parameters: [] },
      'jenkins.stages': () => stageResponses[Math.min(index++, stageResponses.length - 1)]
    }
  })
  const p = await mount(panel, { host })
  const shown = () => JSON.stringify(p.tree())

  await p.press({ type: 'Button', text: 'pipeline-app' })
  assert.ok(!shown().includes('Stages ·'), '404 hides the stage section')
  assert.ok(!shown().includes('Stage view unavailable'), '404 is not an error')

  await p.press({ type: 'IconButton', label: 'Refresh Job' })
  assert.ok(shown().includes('Stage view unavailable: Jenkins API error (500): boom'), 'other errors show a small message')
  assert.ok(shown().includes('Recent Builds'), 'job detail still renders')
  p.unmount()
})

// ---- wiring: visibility, leaving, unmount, refresh, stale replies -------
// The harness redraws after each act. Updates that arrive on their own (timers, late replies)
// show up after p.rerender().

const liveFrame = (n: number) => ({
  fullName: 'pipeline-app',
  buildNumber: 42,
  text: `line ${n}\n`,
  hasMore: false,
  textSize: 7 * n,
  building: true,
  result: null
})

const runningStages = (stageCalls?: () => void) => () => {
  stageCalls?.()
  return {
    fullName: 'pipeline-app',
    runs: [{ buildNumber: 42, name: '#42', status: 'IN_PROGRESS', durationMillis: 0, stages: [{ id: '7', name: 'Compile', status: 'IN_PROGRESS', startTimeMillis: 0, durationMillis: 0 }] }]
  }
}

function wiringHost(extra: Record<string, unknown>) {
  return mockHost({
    requests: {
      'jenkins.dashboard': dashboard,
      'jenkins.jobDetail': {
        job,
        builds: [{ number: 42, result: null, building: true, timestamp: now - 1000, duration: 0, url: '' }],
        parameters: []
      },
      'jenkins.stages': runningStages(),
      ...extra
    }
  })
}

test('a hidden panel sends no live-log requests; showing it again resumes them', async () => {
  let logCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.consoleLog': () => liveFrame(++logCalls) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  assert.equal(logCalls, 1)

  p.setVisible(false)
  await sleep(3400)
  assert.equal(logCalls, 1, 'no request while hidden, even after the 3 s timer')

  p.setVisible(true)
  await sleep(100)
  assert.equal(logCalls, 2, 'visible again resumes the follow')
  p.unmount()
})

test('leaving a job stops its stage refresh', async () => {
  let stageCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.stages': runningStages(() => (stageCalls += 1)) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: '← Back' })
  const before = stageCalls
  await sleep(5600)
  assert.equal(stageCalls, before, 'no stage refresh after leaving the job')
  p.unmount()
})

test('closing a live log stops its requests', async () => {
  let logCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.consoleLog': () => liveFrame(++logCalls) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  await p.press({ type: 'Button', text: '← Back to Job' })
  const before = logCalls
  await sleep(3400)
  assert.equal(logCalls, before, 'no log requests after the log closed')
  p.unmount()
})

test('unmounting the panel ends the live log', async () => {
  let logCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.consoleLog': () => liveFrame(++logCalls) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  p.unmount()
  const before = logCalls
  await sleep(3400)
  assert.equal(logCalls, before, 'no requests after the panel closed')
})

test('the stage list refreshes by itself while the latest build runs', async () => {
  let stageCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.stages': runningStages(() => (stageCalls += 1)) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  const first = stageCalls
  await sleep(5400)
  assert.ok(stageCalls > first, 'a second stage request arrived without any press')
  p.unmount()
})

test('a failed stage refresh keeps the stages shown and says so', async () => {
  let stageCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.stages': () => {
        stageCalls += 1
        return stageCalls === 1
          ? runningStages()()
          : { fullName: 'pipeline-app', runs: [], error: 'Jenkins API error (503)' }
      }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(5400)
  p.rerender()
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('Compile'), 'the last stages stay on screen')
  assert.ok(shown.includes('Jenkins API error (503)'), 'the failure is shown')
  p.unmount()
})

test('a late stage-log reply for a stage that is no longer open is ignored', async () => {
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.stageLog': (input: { stageId: string }) =>
        input.stageId === '7'
          ? new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    fullName: 'pipeline-app',
                    buildNumber: 42,
                    stageId: '7',
                    nodes: [{ id: '30', name: 'sh', status: 'SUCCESS', text: 'OLD STAGE OUTPUT', hasMore: false }],
                    nodesHidden: 0
                  }),
                400
              )
            )
          : { fullName: 'pipeline-app', buildNumber: 42, stageId: '9', nodes: [], nodesHidden: 0 }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  // The slow reply lands while the panel is settling after Back, so Back is pressed first.
  const openStage = p.press({ type: 'Button', text: 'Compile' })
  await sleep(50)
  await p.press({ type: 'Button', text: '← Back to Job' })
  await openStage
  p.rerender()
  assert.ok(!JSON.stringify(p.tree()).includes('OLD STAGE OUTPUT'), 'a reply for a closed stage is not drawn')
  p.unmount()
})

const old42 = { number: 42, result: 'SUCCESS', building: false, timestamp: now - 60000, duration: 9000, url: '' }
const stagesWith = (stageName: string, status = 'SUCCESS') => ({
  fullName: 'pipeline-app',
  runs: [
    {
      buildNumber: 42,
      name: '#42',
      status,
      durationMillis: 0,
      stages: [{ id: '7', name: stageName, status, startTimeMillis: 0, durationMillis: 0 }]
    }
  ]
})
const buildBody = (commit: string, buildNumber = 42) => ({
  fullName: 'pipeline-app',
  buildNumber,
  url: 'https://jenkins.example.invalid/job/pipeline-app/',
  commits: [{ id: 'abcdef12', message: commit, author: 'Demo Dev' }],
  commitsHidden: 0,
  parameters: [],
  parametersHidden: 0,
  artifacts: [],
  artifactsHidden: 0
})

test('a failed job refresh while a build is queued keeps the recent builds', async () => {
  let detailCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': () => {
        detailCalls += 1
        return detailCalls === 1
          ? { job: { ...job, inQueue: true }, builds: [old42], parameters: [] }
          : { job, builds: [], parameters: [], error: 'Jenkins API error (500)' }
      },
      'jenkins.stages': () => stagesWith('Compile')
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(200)
  p.rerender()
  assert.ok(detailCalls >= 2, 'the job flags were reloaded')
  // 'Triggered' is the cause text of the build row; the heading alone stays drawn with an empty list.
  assert.ok(JSON.stringify(p.tree()).includes('Triggered'), 'recent builds stay when the reload fails')
  p.unmount()
})

test('the log search waits for typing to pause, and a new log opens with an empty search', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n'
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.consoleLog': { fullName: 'pipeline-app', buildNumber: 42, text: lines, hasMore: false, textSize: lines.length, building: false, result: 'SUCCESS' }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  await p.type({ type: 'Input', label: 'Search log' }, 'line 1')
  await sleep(350)
  p.rerender()
  assert.ok(JSON.stringify(p.tree()).includes('matching'), 'the filter applies once typing pauses')

  await p.press({ type: 'Button', text: '← Back to Job' })
  await p.press({ type: 'Button', text: 'Console' })
  p.rerender()
  assert.ok(!JSON.stringify(p.tree()).includes('matching'), 'another log opens with an empty search')
  p.unmount()
})

test('Refresh Job keeps the open details of a finished build', async () => {
  let buildCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': { job, builds: [old42], parameters: [] },
      'jenkins.buildDetail': () => {
        buildCalls += 1
        return buildBody('fix deploy')
      }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.toggle({ type: 'Collapsible', label: 'Details' })
  assert.equal(buildCalls, 1)
  await p.press({ type: 'IconButton', label: 'Refresh Job' })
  await sleep(100)
  p.rerender()
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('fix deploy'), 'the details are still shown')
  assert.ok(!shown.includes('Loading build details'), 'no endless spinner')
  assert.equal(buildCalls, 1, 'a finished build is not loaded again')
  p.unmount()
})

test('Refresh Job reloads the open details of a build that was still running', async () => {
  let buildCalls = 0
  const running = { ...old42, number: 43, result: null, building: true }
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': { job, builds: [running], parameters: [] },
      'jenkins.buildDetail': () => {
        buildCalls += 1
        return buildBody(`commit ${buildCalls}`, 43)
      }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.toggle({ type: 'Collapsible', label: 'Details' })
  await p.press({ type: 'IconButton', label: 'Refresh Job' })
  await sleep(100)
  p.rerender()
  const shown = JSON.stringify(p.tree())
  assert.equal(buildCalls, 2, 'the running build loads again')
  assert.ok(shown.includes('commit 2'), 'the fresh details are shown')
  p.unmount()
})

test('a hidden job view resumes its stage refresh when it is shown again', async () => {
  let stageCalls = 0
  const p = await mount(panel, { host: wiringHost({ 'jenkins.stages': runningStages(() => (stageCalls += 1)) }) })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  p.setVisible(false)
  await sleep(5400)
  const before = stageCalls
  p.setVisible(true)
  await sleep(200)
  assert.ok(stageCalls > before, 'showing the panel again restarts the stage refresh')
  p.unmount()
})

// Requests reach the host one at a time, and a press waits for requests in flight. So Back and the new
// visit are pressed without waiting, and the screen is read between the stale reply (600 ms) and the
// fresh one (900 ms).
test('a stage reply from an earlier visit is not drawn when the job is opened again', async () => {
  let calls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.stages': () => {
        calls += 1
        if (calls === 1) return new Promise((resolve) => setTimeout(() => resolve(stagesWith('STALE stage')), 600))
        return new Promise((resolve) => setTimeout(() => resolve(stagesWith('FRESH stage')), 300))
      }
    })
  })
  const firstVisit = p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(50)
  const back = p.press({ type: 'Button', text: '← Back' })
  await sleep(30)
  void p.rerender()
  await sleep(30)
  const reopen = p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(700)
  p.rerender()
  assert.ok(!JSON.stringify(p.tree()).includes('STALE stage'), 'the old reply is not drawn')
  await Promise.all([firstVisit, back, reopen])
  p.unmount()
})

test('a job-detail reply from an earlier visit is not drawn when the job is opened again', async () => {
  let calls = 0
  const body = (name: string) => ({ job: { ...job, name }, builds: [old42], parameters: [] })
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': () => {
        calls += 1
        if (calls === 1) return new Promise((resolve) => setTimeout(() => resolve(body('STALE job')), 600))
        return new Promise((resolve) => setTimeout(() => resolve(body('pipeline-app')), 300))
      }
    })
  })
  const firstVisit = p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(50)
  const back = p.press({ type: 'Button', text: '← Back' })
  await sleep(30)
  void p.rerender()
  await sleep(30)
  const reopen = p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(700)
  p.rerender()
  assert.ok(!JSON.stringify(p.tree()).includes('STALE job'), 'the old job detail is not drawn')
  await Promise.all([firstVisit, back, reopen])
  p.unmount()
})

test('a build-detail reply from an earlier visit is not drawn when the job is opened again', async () => {
  let calls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.buildDetail': () => {
        calls += 1
        if (calls === 1) return new Promise((resolve) => setTimeout(() => resolve(buildBody('STALE commit')), 600))
        return new Promise((resolve) => setTimeout(() => resolve(buildBody('FRESH commit')), 300))
      }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  const firstOpen = p.toggle({ type: 'Collapsible', label: 'Details' })
  await sleep(50)
  const back = p.press({ type: 'Button', text: '← Back' })
  await sleep(30)
  void p.rerender()
  await sleep(30)
  const reopen = p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(100)
  const reopenDetails = p.toggle({ type: 'Collapsible', label: 'Details' })
  await sleep(600)
  p.rerender()
  assert.ok(!JSON.stringify(p.tree()).includes('STALE commit'), 'the old reply is not drawn')
  await Promise.all([firstOpen, back, reopen, reopenDetails])
  p.unmount()
})

test('a paused build counts as running, so the stage list keeps refreshing', async () => {
  let stageCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.stages': () => {
        stageCalls += 1
        return stagesWith('Approve', 'PAUSED_PENDING_INPUT')
      }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  const first = stageCalls
  await sleep(5400)
  assert.ok(stageCalls > first, 'a second stage request arrived for a paused build')
  p.unmount()
})

test('a build queued after the job was opened is picked up by the stage list', async () => {
  let detailCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': () => {
        detailCalls += 1
        if (detailCalls === 1) return { job: { ...job, inQueue: true }, builds: [old42], parameters: [] }
        const building = { number: 43, result: null, building: true, timestamp: now - 1000, duration: 0, url: '' }
        return { job: { ...job, building: true }, builds: [building, old42], parameters: [] }
      },
      'jenkins.stages': () => stagesWith('Compile')
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await sleep(200)
  p.rerender()
  assert.ok(detailCalls >= 2, 'the job flags were reloaded once the stages showed nothing running')
  assert.ok(JSON.stringify(p.tree()).includes('Building'), 'the queued build is now listed as building')
  p.unmount()
})

test('Back to Job after a list Log button loads the job detail and its stages', async () => {
  let detailCalls = 0
  let stageCalls = 0
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.jobDetail': () => {
        detailCalls += 1
        return { job, builds: [old42], parameters: [] }
      },
      'jenkins.stages': runningStages(() => (stageCalls += 1))
    })
  })
  await p.press({ type: 'Button', text: 'Console' })
  await p.press({ type: 'Button', text: '← Back to Job' })
  await sleep(100)
  p.rerender()
  assert.ok(detailCalls >= 1, 'the job detail loads')
  assert.ok(stageCalls >= 1, 'the stages load')
  p.unmount()
})

// The field and the filter must agree: a filled field filters the log, an empty one does not.
const fieldAndFilterAgree = (field: unknown, filtered: boolean) => (field !== '' && field !== undefined) === filtered

test('Refresh Console Log keeps the search field and the filter in step', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n'
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.consoleLog': { fullName: 'pipeline-app', buildNumber: 42, text: lines, hasMore: false, textSize: lines.length, building: false, result: 'SUCCESS' }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  await p.type({ type: 'Input', label: 'Search log' }, 'line 1')
  await sleep(350)
  p.rerender()
  assert.ok(JSON.stringify(p.tree()).includes('matching'), 'the filter applies before the refresh')

  await p.press({ type: 'IconButton', label: 'Refresh Console Log' })
  await sleep(50)
  p.rerender()
  const filtered = JSON.stringify(p.tree()).includes('matching')
  assert.ok(fieldAndFilterAgree(p.valueOf({ type: 'Input', label: 'Search log' }), filtered), 'the field and the filter agree after a refresh')
  p.unmount()
})

test('opening and closing Jenkins Settings keeps the search field and the filter in step', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n'
  const p = await mount(panel, {
    host: wiringHost({
      'jenkins.consoleLog': { fullName: 'pipeline-app', buildNumber: 42, text: lines, hasMore: false, textSize: lines.length, building: false, result: 'SUCCESS' }
    })
  })
  await p.press({ type: 'Button', text: 'pipeline-app' })
  await p.press({ type: 'Button', text: 'Console' })
  await p.type({ type: 'Input', label: 'Search log' }, 'line 1')
  await sleep(350)
  p.rerender()
  await p.press({ type: 'IconButton', label: 'Jenkins Settings' })
  await p.press({ type: 'IconButton', label: 'Jenkins Settings' })
  p.rerender()
  const filtered = JSON.stringify(p.tree()).includes('matching')
  assert.ok(fieldAndFilterAgree(p.valueOf({ type: 'Input', label: 'Search log' }), filtered), 'the field and the filter agree after Settings')
  p.unmount()
})

// Recent Builds (synthetic names only).
const recentRow = (over: Partial<JenkinsRecentBuild> = {}): JenkinsRecentBuild => ({
  jobFullName: 'demo/app',
  url: 'https://jenkins.example.invalid/job/demo/job/app/12/',
  number: 12,
  result: 'SUCCESS',
  building: false,
  timestamp: now - 60000,
  duration: 9000,
  ...over
})
const recentHost = (
  recent: JenkinsRecentBuild[] | undefined,
  extra: Record<string, unknown> = {},
  jobs: JenkinsJob[] = []
) =>
  mockHost({
    requests: {
      'jenkins.dashboard': { ...dashboard, jobs, ...(recent === undefined ? {} : { recentBuilds: recent }) },
      ...extra
    }
  })

test('Recent Builds shows who started a build and who cancelled it', async () => {
  const p = await mount(panel, {
    host: recentHost([
      recentRow({ result: 'ABORTED', cause: 'Started by GitLab push by Sam Example', abortedBy: 'Alex Example' })
    ])
  })
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('Started by GitLab push by Sam Example'), 'the starter is shown')
  assert.ok(shown.includes('Aborted by Alex Example'), 'the canceller is shown')
  p.unmount()
})

test('a Recent Builds row for a job not in the jobs list opens with its decoded name, raw request, and the log', async () => {
  const seen: string[] = []
  const p = await mount(panel, {
    host: recentHost([recentRow({ jobFullName: 'group%2Frepo', number: 5 })], {
      'jenkins.jobDetail': (input: { fullName: string }) => {
        seen.push(`detail:${input.fullName}`)
        return { job: { ...job, fullName: input.fullName, name: 'repo' }, builds: [], parameters: [] }
      },
      'jenkins.consoleLog': (input: { fullName: string; buildNumber: number }) => {
        seen.push(`log:${input.fullName}`)
        return { fullName: input.fullName, buildNumber: input.buildNumber, text: 'ok\n', hasMore: false, textSize: 3, building: false, result: 'SUCCESS' }
      }
    })
  })
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('repo'), 'the decoded short name is shown')
  assert.ok(!shown.includes('%2F'), 'the encoded name is not shown')

  await p.press({ type: 'Button', text: 'Console' })
  assert.ok(seen.includes('log:group%2Frepo'), 'the console log asks for the raw name')
  await p.press({ type: 'Button', text: '← Back to Job' })
  assert.ok(seen.includes('detail:group%2Frepo'), 'the job detail asks for the raw name')
  p.unmount()
})

test('a job opened from Recent Builds shows the build status while its detail loads, not Building', async () => {
  const p = await mount(panel, {
    host: recentHost([recentRow({ jobFullName: 'demo/app', result: 'FAILURE', number: 9 })], {
      'jenkins.jobDetail': () => new Promise((resolve) => setTimeout(() => resolve({ job, builds: [], parameters: [] }), 600))
    })
  })
  const opening = p.press({ type: 'Button', text: 'app' })
  await sleep(100)
  const shown = JSON.stringify(p.tree())
  assert.ok(!shown.includes('Building'), 'the stub does not claim the build is running')
  await opening
  p.unmount()
})

test('an old cache without recentBuilds still draws Recent Builds from the jobs list', async () => {
  const p = await mount(panel, { host: recentHost(undefined, {}) })
  p.rerender()
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('Recent Builds'), 'the section is drawn')
  p.unmount()
})

test('a long Recent Builds name is cut at 32 characters like the other rows', async () => {
  const long = `team/${'x'.repeat(80)}`
  const p = await mount(panel, { host: recentHost([recentRow({ jobFullName: long })]) })
  const shown = JSON.stringify(p.tree())
  // The full name stays in the tooltip prop only; the drawn text is cut to 32 characters.
  const texts: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') texts.push(node)
    else if (Array.isArray(node)) node.forEach(walk)
    else if (node && typeof node === 'object' && 'children' in node) walk((node as { children: unknown }).children)
  }
  walk(p.tree())
  assert.ok(texts.includes(`${'x'.repeat(31)}…`), 'the label is cut with an ellipsis')
  assert.ok(texts.every((t) => !t.includes('x'.repeat(32))), 'no drawn text is longer than 32 characters')
  assert.ok(shown.includes('"tooltip"'), 'the full name stays in the tooltip')
  p.unmount()
})

test('a Recent Builds row shows the version of the same build from the jobs list only', async () => {
  const withVersion = (number: number): JenkinsJob => ({
    ...job,
    fullName: 'demo/app',
    name: 'app',
    lastBuild: { number, result: 'SUCCESS', building: false, timestamp: now - 1000, duration: 1, url: '', version: '2.4.1' }
  })
  const same = await mount(panel, { host: recentHost([recentRow({ jobFullName: 'demo/app', number: 12 })], {}, [withVersion(12)]) })
  assert.ok(JSON.stringify(same.tree()).includes('2.4.1'), 'the version of the matching build is shown')
  same.unmount()

  const other = await mount(panel, { host: recentHost([recentRow({ jobFullName: 'demo/app', number: 11 })], {}, [withVersion(12)]) })
  assert.ok(!JSON.stringify(other.tree()).includes('2.4.1'), 'a different build has no version badge')
  other.unmount()
})

test('a Recent Builds row labels its result in words, and a build with no result is Pending', async () => {
  const ok = await mount(panel, { host: recentHost([recentRow({ number: 12, result: 'SUCCESS' })]) })
  assert.ok(JSON.stringify(ok.tree()).includes('#12 Success'), 'SUCCESS reads as Success')
  ok.unmount()

  const aborted = await mount(panel, { host: recentHost([recentRow({ number: 13, result: 'ABORTED' })]) })
  assert.ok(JSON.stringify(aborted.tree()).includes('#13 Aborted'), 'ABORTED reads as Aborted')
  aborted.unmount()

  const pending = await mount(panel, { host: recentHost([recentRow({ number: 14, result: null, building: false })]) })
  assert.ok(JSON.stringify(pending.tree()).includes('#14 Pending'), 'no result and not building is Pending')
  pending.unmount()
})

test('a multibranch branch name keeps its slash in Running Now and Recent Builds', async () => {
  const p = await mount(panel, {
    host: mockHost({
      requests: {
        'jenkins.dashboard': {
          ...dashboard,
          jobs: [],
          activeBuilds: [
            { jobFullName: 'team/feature%2FDEMO-1', displayName: 'x', number: 4, building: true, result: null, timestamp: now - 1000, duration: 0, url: '' }
          ],
          recentBuilds: [recentRow({ jobFullName: 'team/feature%2FDEMO-1', number: 4 })]
        }
      }
    })
  })
  const texts: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') texts.push(node)
    else if (Array.isArray(node)) node.forEach(walk)
    else if (node && typeof node === 'object' && 'children' in node) walk((node as { children: unknown }).children)
  }
  walk(p.tree())
  assert.ok(texts.includes('feature/DEMO-1'), `the branch reads feature/DEMO-1: ${JSON.stringify(texts)}`)
  assert.ok(texts.includes('team'), 'the folder is the part before the first slash')
  assert.ok(!texts.some((t) => t === 'DEMO-1'), 'the branch is not cut at its encoded slash')
  p.unmount()
})

test('the job heading shows the decoded name of a multibranch job', async () => {
  const richJob = { ...job, fullName: 'team/feature%2FDEMO-1', name: 'feature%2FDEMO-1' }
  const p = await mount(panel, {
    host: recentHost([recentRow({ jobFullName: 'team/feature%2FDEMO-1', number: 4 })], {
      'jenkins.jobDetail': { job: richJob, builds: [], parameters: [] },
      'jenkins.stages': { fullName: 'team/feature%2FDEMO-1', runs: [] }
    }, [richJob])
  })
  await p.press({ type: 'Button', text: 'feature/DEMO-1' })
  p.rerender()
  const shown = JSON.stringify(p.tree())
  assert.ok(shown.includes('"Heading"') && shown.includes('feature/DEMO-1'), 'the heading shows the decoded name')
  assert.ok(!shown.includes('feature%2FDEMO-1'), 'the encoded name is not drawn')
  p.unmount()
})
