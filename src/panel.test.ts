import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { JenkinsDashboardData, JenkinsJob } from './protocol'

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
