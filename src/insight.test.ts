import { assert, test } from 'orca/testing'
import {
  appendLogText,
  boundLogText,
  displayJobName,
  displaySplit,
  newestBuilds,
  artifactHref,
  logHtmlToText,
  matchLogLines,
  positiveInt,
  skipLeadingContinuation,
  splitForView,
  stageStatusInfo,
  trimIncompleteUtf8
} from './insight'
import { type FollowView, LogFollower, type LogChunk } from './logFollow'

test('stage statuses map to text and glyph, and unknown values keep a label', () => {
  assert.equal(stageStatusInfo('SUCCESS').label, 'Success')
  assert.equal(stageStatusInfo('FAILED').tone, 'danger')
  assert.equal(stageStatusInfo('IN_PROGRESS').label, 'Running')
  assert.equal(stageStatusInfo('ABORTED').label, 'Aborted')
  assert.equal(stageStatusInfo('UNSTABLE').glyph, '!')
  assert.equal(stageStatusInfo('NOT_EXECUTED').label, 'Skipped')
  assert.equal(stageStatusInfo('PAUSED_PENDING_INPUT').label, 'Waiting for input')
  assert.equal(stageStatusInfo('failed').label, 'Failed', 'case-insensitive')
  assert.equal(stageStatusInfo('SOMETHING_NEW').label, 'Unknown')
  assert.equal(stageStatusInfo('').glyph, '?')
})

test('positive ids: integers and decimal strings only', () => {
  assert.equal(positiveInt(7), 7)
  assert.equal(positiveInt('12'), 12)
  for (const bad of [0, -1, 1.5, NaN, 1e21, '', ' 2', '2x', '0', '07', '7/../8', null, undefined]) {
    assert.equal(positiveInt(bad), null, `refuses ${String(bad)}`)
  }
})

test('Jenkins log HTML becomes plain text; entities decode once', () => {
  const html =
    '<span class="timestamp"><b>02:11:06</b> </span><span style="display: none">[2026-12-31T19:11:06.828Z]</span>' +
    'Run &lt;script&gt;x&lt;/script&gt; &amp;lt; &#65;&#x42;<br/>next'
  assert.equal(logHtmlToText(html), '02:11:06 Run <script>x</script> &lt; AB\nnext')
  assert.equal(logHtmlToText('<a href="x">link</a>'), 'link')
  assert.equal(logHtmlToText('&#x110000;'), '&#x110000;', 'invalid code point is kept as text')
})

test('UTF-8 helpers: skip a leading partial character, hold back a trailing one', () => {
  assert.equal(skipLeadingContinuation(new Uint8Array([0xa9, 0x61])), 1)
  assert.equal(skipLeadingContinuation(new Uint8Array([0x61, 0xa9])), 0)
  assert.equal(trimIncompleteUtf8(new Uint8Array([0x61, 0xc3])), 1, 'lead byte without its continuation')
  assert.equal(trimIncompleteUtf8(new Uint8Array([0x61, 0xe2, 0x82])), 1, 'three-byte character cut')
  assert.equal(trimIncompleteUtf8(new Uint8Array([0x61, 0xe2, 0x82, 0xac])), 4, 'complete character kept')
  assert.equal(trimIncompleteUtf8(new Uint8Array([0x61, 0x62])), 2)
})

test('appendLogText keeps a bounded tail and cuts at a line', () => {
  assert.deepEqual(appendLogText('ab', 'cd', 10), { text: 'abcd', cut: false })
  const out = appendLogText('aaaa\nbbbb\n', 'cccc\n', 10)
  assert.equal(out.cut, true)
  assert.equal(out.text, 'cccc\n', 'starts on a whole line')
  assert.ok(out.text.length <= 10)
})

test('splitForView keeps blocks under the render limit and says when it cut', () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')
  const small = splitForView('one\ntwo')
  assert.deepEqual(small, { blocks: ['one\ntwo'], cut: false })

  const big = splitForView(text, 100, 3)
  assert.equal(big.cut, true)
  assert.ok(big.blocks.every((b) => b.length <= 100))
  assert.ok(big.blocks.join('\n').endsWith('line 4999'))
  assert.ok(!big.blocks.join('\n').startsWith('line 4999\n'))
})

test('matchLogLines searches plain text case-insensitively and counts lines', () => {
  const log = 'Compile OK\nERROR: missing file\nerror again\nDone'
  const found = matchLogLines(log, 'error')
  assert.equal(found.matches, 2)
  assert.equal(found.text, 'ERROR: missing file\nerror again')
  assert.equal(matchLogLines(log, 'a.c').matches, 0, 'regex characters are plain text')
  const long = matchLogLines(`x${'y'.repeat(5000)}`, 'x')
  assert.ok(long.text.length < 2100, 'long lines are cut for display')
})

test('artifact links encode every segment and refuse traversal', () => {
  assert.equal(
    artifactHref('https://jenkins.example.invalid', '/job/demo-app/7', 'out/a b/c?d#e.txt'),
    'https://jenkins.example.invalid/job/demo-app/7/artifact/out/a%20b/c%3Fd%23e.txt'
  )
  assert.equal(artifactHref('https://jenkins.example.invalid', '/job/demo-app/7', '../x'), null)
  assert.equal(artifactHref('https://jenkins.example.invalid', '/job/demo-app/7', 'a//b'), null)
})

// ---- live log follower ----------------------------------------------------

function chunk(o: Partial<LogChunk>): LogChunk {
  return { text: '', textSize: 0, hasMore: false, building: true, result: null, buildNumber: 42, ...o }
}

function harness(): {
  follower: LogFollower
  timers: Array<{ id: number; fn: () => void; ms: number }>
  requests: Array<{ start: number | undefined; resolve: (c: LogChunk) => void; reject: (e: Error) => void }>
  views: FollowView[]
  setVisible: (v: boolean) => void
  fireTimer: () => void
} {
  const timers: Array<{ id: number; fn: () => void; ms: number }> = []
  const requests: Array<{ start: number | undefined; resolve: (c: LogChunk) => void; reject: (e: Error) => void }> = []
  const views: FollowView[] = []
  let visible = true
  let nextId = 1
  const follower = new LogFollower({
    fetchChunk: (start) =>
      new Promise<LogChunk>((resolve, reject) => {
        requests.push({ start, resolve, reject })
      }),
    isVisible: () => visible,
    onChange: (v) => views.push(v),
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.push({ id, fn, ms })
      return id
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h)
      if (i >= 0) timers.splice(i, 1)
    }
  })
  return {
    follower,
    timers,
    requests,
    views,
    setVisible: (v) => {
      visible = v
    },
    fireTimer: () => {
      const t = timers.shift()
      t?.fn()
    }
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

test('follower appends only new text from the last offset, every 3 seconds', async () => {
  const h = harness()
  h.follower.start()
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.start, undefined, 'first load is the tail')

  h.requests[0]?.resolve(chunk({ text: 'a\n', textSize: 2 }))
  await flush()
  assert.equal(h.views.at(-1)?.text, 'a\n')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0]?.ms, 3000)

  h.fireTimer()
  assert.equal(h.requests[1]?.start, 2)
  h.requests[1]?.resolve(chunk({ text: 'b\n', textSize: 4 }))
  await flush()
  assert.equal(h.views.at(-1)?.text, 'a\nb\n')
  assert.equal(h.views.at(-1)?.loading, false)
})

test('follower ignores a late reply after another log opened', async () => {
  const first = harness()
  first.follower.start()
  first.follower.close()
  const before = first.views.length

  first.requests[0]?.resolve(chunk({ text: 'OLD BUILD\n', textSize: 10 }))
  await flush()
  assert.equal(first.views.length, before, 'a closed follower emits nothing')
  assert.equal(first.timers.length, 0)
})

test('close stops polling; nothing is requested afterwards', async () => {
  const h = harness()
  h.follower.start()
  h.requests[0]?.resolve(chunk({ text: 'x', textSize: 1 }))
  await flush()
  assert.equal(h.timers.length, 1)

  h.follower.close()
  assert.equal(h.timers.length, 0, 'timer cleared')
  assert.equal(h.follower.isClosed, true)
  h.follower.resumeIfVisible()
  assert.equal(h.timers.length, 0)
  assert.equal(h.requests.length, 1)
})

test('hidden panel sends no request; visible again resumes once', async () => {
  const h = harness()
  h.follower.start()
  h.requests[0]?.resolve(chunk({ text: 'x', textSize: 1 }))
  await flush()

  h.setVisible(false)
  h.fireTimer()
  assert.equal(h.requests.length, 1, 'no request while hidden')
  assert.equal(h.timers.length, 0, 'no timer while hidden')

  h.setVisible(true)
  h.follower.resumeIfVisible()
  h.follower.resumeIfVisible()
  assert.equal(h.timers.length, 1, 'resume is idempotent')
  h.fireTimer()
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[1]?.start, 1)
})

test('a failed poll keeps the text, shows the error, and waits longer each time', async () => {
  const h = harness()
  h.follower.start()
  h.requests[0]?.resolve(chunk({ text: 'kept\n', textSize: 5 }))
  await flush()

  h.fireTimer()
  h.requests[1]?.reject(new Error('Failed to fetch console log (503)'))
  await flush()
  const failed = h.views.at(-1)
  assert.equal(failed?.text, 'kept\n', 'text kept')
  assert.equal(failed?.error, 'Failed to fetch console log (503)')
  assert.equal(h.timers[0]?.ms, 6000)

  h.fireTimer()
  h.requests[2]?.reject(new Error('timeout'))
  await flush()
  assert.equal(h.timers[0]?.ms, 12000, 'backoff grows')

  h.fireTimer()
  h.requests[3]?.resolve(chunk({ text: 'more', textSize: 9 }))
  await flush()
  assert.equal(h.views.at(-1)?.error, null, 'success clears the error')
  assert.equal(h.timers[0]?.ms, 3000, 'back to the normal interval')
})

test('a log that shrank starts over from the tail', async () => {
  const h = harness()
  h.follower.start()
  h.requests[0]?.resolve(chunk({ text: 'old text\n', textSize: 100 }))
  await flush()
  h.fireTimer()
  h.requests[1]?.resolve(chunk({ text: '', textSize: 10, serverSize: 10 }))
  await flush()
  assert.equal(h.views.at(-1)?.text, '', 'text cleared')
  h.fireTimer()
  assert.equal(h.requests[2]?.start, undefined, 'next request is a tail load')
})

test('polling stops when the build ends, and never overlaps a poll in flight', async () => {
  const h = harness()
  h.follower.start()
  h.follower.start()
  assert.equal(h.requests.length, 1, 'no second request while one is in flight')
  h.follower.resumeIfVisible()
  assert.equal(h.timers.length, 0, 'no timer while a poll is in flight')

  h.requests[0]?.resolve(chunk({ text: 'done\n', textSize: 5, building: false, result: 'SUCCESS' }))
  await flush()
  assert.equal(h.views.at(-1)?.building, false)
  assert.equal(h.views.at(-1)?.result, 'SUCCESS')
  assert.equal(h.timers.length, 0, 'no more polling after the build ended')
  h.follower.resumeIfVisible()
  assert.equal(h.timers.length, 0)
})

test('boundLogText keeps the largest tail that fits, not a fraction of the limit', () => {
  const limit = 400 * 1024
  const json = (t: string) => new TextEncoder().encode(JSON.stringify(t)).length
  const line = 'plain log line with no escapes, just words 0123456789\n'
  const plain = line.repeat(Math.ceil((420 * 1024) / line.length))
  const bounded = boundLogText(plain, limit)
  assert.equal(bounded.trimmed, true)
  assert.ok(json(bounded.text) <= limit, 'never above the limit')
  assert.ok(json(bounded.text) >= limit * 0.9, `keeps ${json(bounded.text)} of ${limit} bytes`)
  assert.ok(bounded.text.endsWith(line), 'keeps the end of the log')
  assert.ok(boundLogText('short', limit).text === 'short' && !boundLogText('short', limit).trimmed)
})

const recentRow = (jobFullName: string, timestamp: number, number: number) => ({
  jobFullName,
  url: '',
  number,
  result: 'SUCCESS',
  building: false,
  timestamp,
  duration: 1
})

test('newestBuilds keeps one row per job, the newest, so a job listed twice is not shown twice', () => {
  const rows = newestBuilds([recentRow('demo-a', 100, 1), recentRow('demo-a', 300, 3), recentRow('demo-b', 200, 2)])
  assert.deepEqual(
    rows.map((r) => [r.jobFullName, r.number]),
    [
      ['demo-a', 3],
      ['demo-b', 2]
    ]
  )
})

test('a multibranch name is split before it is decoded, so the branch keeps its slash', () => {
  assert.deepEqual(displaySplit('team/feature%2FDEMO-1'), { shortName: 'feature/DEMO-1', folder: 'team' })
  assert.deepEqual(displaySplit('feature%2FDEMO-1'), { shortName: 'feature/DEMO-1', folder: '' })
  assert.equal(displayJobName('team/feature%2FDEMO-1'), 'team/feature/DEMO-1')
  assert.deepEqual(displaySplit('team/100%'), { shortName: '100%', folder: 'team' }, 'a bad escape shows as it is')
})
