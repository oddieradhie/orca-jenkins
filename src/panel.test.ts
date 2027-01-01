import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const now = Date.now()
const job = {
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

const dashboard = {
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
  assert.ok(shown().includes('1 matching line'), 'search counts matching lines')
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
