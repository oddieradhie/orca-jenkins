// Pure helpers shared by the worker and the panel. No Orca imports.
import type { JenkinsJob, JenkinsRecentBuild } from './protocol'

export const MAX_STAGE_RUNS = 5
export const MAX_STAGE_NODES = 10
export const MAX_COMMITS = 20
export const MAX_PARAMETERS = 30
export const MAX_ARTIFACTS = 50
export const LOG_TAIL_BYTES = 1024 * 1024
export const LOG_TEXT_MAX_CHARS = 1024 * 1024
export const VIEW_BLOCK_CHARS = 4000
export const VIEW_MAX_BLOCKS = 12
const VIEW_LINE_MAX_CHARS = 2000

export type StageTone = 'success' | 'danger' | 'warning' | 'accent' | 'neutral'
export type StageStatusInfo = { label: string; glyph: string; tone: StageTone }

const STAGE_STATUS: Record<string, StageStatusInfo> = {
  SUCCESS: { label: 'Success', glyph: '✓', tone: 'success' },
  FAILED: { label: 'Failed', glyph: '✕', tone: 'danger' },
  UNSTABLE: { label: 'Unstable', glyph: '!', tone: 'warning' },
  IN_PROGRESS: { label: 'Running', glyph: '●', tone: 'accent' },
  ABORTED: { label: 'Aborted', glyph: '■', tone: 'neutral' },
  NOT_EXECUTED: { label: 'Skipped', glyph: '–', tone: 'neutral' },
  PAUSED_PENDING_INPUT: { label: 'Waiting for input', glyph: '⏸', tone: 'warning' }
}

export function stageStatusInfo(status: string): StageStatusInfo {
  return STAGE_STATUS[status.toUpperCase()] ?? { label: 'Unknown', glyph: '?', tone: 'neutral' }
}

// Accepts a positive integer as a number or as a decimal string. Anything else is null.
export function positiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const n = Number(value)
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

// Jenkins wraps each log line in HTML. Drop the hidden copy of the timestamp,
// keep the visible text, and decode entities in one pass (so &amp;lt; stays &lt;).
export function logHtmlToText(html: string): string {
  const withoutHidden = html.replace(/<span[^>]*display:\s*none[^>]*>[\s\S]*?<\/span>/gi, '')
  const withBreaks = withoutHidden.replace(/<br\s*\/?>/gi, '\n')
  const withoutTags = withBreaks.replace(/<[^>]*>/g, '')
  return withoutTags.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

// X-Text-Size counts bytes. A start offset can land inside a multi-byte character:
// skip its continuation bytes (at most 3).
export function skipLeadingContinuation(bytes: Uint8Array): number {
  let i = 0
  while (i < bytes.length && i < 3 && (bytes[i] & 0xc0) === 0x80) i += 1
  return i
}

// Length to keep so that the last character is not cut in half. The rest is read again next poll.
export function trimIncompleteUtf8(bytes: Uint8Array): number {
  const n = bytes.length
  for (let back = 1; back <= Math.min(4, n); back += 1) {
    const b = bytes[n - back]
    if ((b & 0xc0) === 0x80) continue
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
    return need > back ? n - back : n
  }
  return n
}

// Keeps the end of `text` so that its JSON encoding fits in `maxJsonBytes`. Returns trimmed=true when text was dropped from the front.
export function boundLogText(text: string, maxJsonBytes: number): { text: string; trimmed: boolean } {
  const enc = new TextEncoder()
  const jsonBytes = (t: string) => enc.encode(JSON.stringify(t)).length
  if (jsonBytes(text) <= maxJsonBytes) return { text, trimmed: false }
  // Smallest start index whose tail fits: the JSON size of a tail only shrinks as the start moves on.
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (jsonBytes(text.slice(mid)) <= maxJsonBytes) hi = mid
    else lo = mid + 1
  }
  let tail = text.slice(lo)
  const nl = tail.indexOf('\n')
  if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  const code = tail.charCodeAt(0)
  if (code >= 0xdc00 && code <= 0xdfff) tail = tail.slice(1)
  return { text: tail, trimmed: true }
}

// Adds new text to the loaded text and keeps only the last `max` characters, cut at a line.
export function appendLogText(prev: string, next: string, max: number): { text: string; cut: boolean } {
  const joined = prev + next
  if (joined.length <= max) return { text: joined, cut: false }
  let tail = joined.slice(joined.length - max)
  const nl = tail.indexOf('\n')
  if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  return { text: tail, cut: true }
}

// Splits text into blocks under the per-text render limit, keeping the last budget.
export function splitForView(
  text: string,
  blockChars = VIEW_BLOCK_CHARS,
  maxBlocks = VIEW_MAX_BLOCKS
): { blocks: string[]; cut: boolean } {
  const budget = blockChars * maxBlocks
  const cut = text.length > budget
  let rest = cut ? text.slice(text.length - budget) : text
  if (cut) {
    const nl = rest.indexOf('\n')
    if (nl >= 0) rest = rest.slice(nl + 1)
  }
  const blocks: string[] = []
  while (rest.length > 0) {
    if (rest.length <= blockChars) {
      blocks.push(rest)
      break
    }
    let at = rest.lastIndexOf('\n', blockChars)
    if (at <= 0) at = blockChars
    blocks.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\n/, '')
  }
  return { blocks, cut }
}

// Plain, case-insensitive search. Returns the matching lines (long ones cut).
export function matchLogLines(text: string, query: string): { text: string; matches: number } {
  const q = query.toLowerCase()
  const lines: string[] = []
  for (const line of text.split('\n')) {
    if (!line.toLowerCase().includes(q)) continue
    lines.push(line.length > VIEW_LINE_MAX_CHARS ? `${line.slice(0, VIEW_LINE_MAX_CHARS)} …` : line)
  }
  return { text: lines.join('\n'), matches: lines.length }
}

// Artifact link: every segment encoded, no empty, '.' or '..' segment.
export function artifactHref(jenkinsUrl: string, buildPath: string, relativePath: string): string | null {
  const segments = relativePath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  return `${jenkinsUrl}${buildPath}/artifact/${segments.map((s) => encodeURIComponent(s)).join('/')}`
}

export const RECENT_BUILDS_MAX = 20

// Multibranch names arrive encoded (`group%2Frepo`). Display only; a bad escape shows as it is.
export function decodeSegment(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

// The raw name is split on "/" first, then each part is decoded: `feature%2FDEMO-1` is one part.
export function displayJobName(fullName: string): string {
  return fullName.split('/').map(decodeSegment).join('/')
}

export function displaySplit(fullName: string): { shortName: string; folder: string } {
  const parts = fullName.split('/')
  return {
    shortName: decodeSegment(parts[parts.length - 1] ?? fullName),
    folder: parts.slice(0, -1).map(decodeSegment).join('/')
  }
}

// One row per job: the first of its rows after the newest-first sort is kept.
function onePerJob(rows: JenkinsRecentBuild[]): JenkinsRecentBuild[] {
  const seen = new Set<string>()
  return rows.filter((r) => (seen.has(r.jobFullName) ? false : (seen.add(r.jobFullName), true)))
}

export function uniqueJobs<T extends { fullName: string }>(jobs: T[]): T[] {
  const seen = new Set<string>()
  return jobs.filter((j) => (seen.has(j.fullName) ? false : (seen.add(j.fullName), true)))
}

// Newest first by timestamp, then by job name so equal times keep their order between polls.
// Entries without a timestamp are skipped.
export function newestBuilds(rows: JenkinsRecentBuild[], max = RECENT_BUILDS_MAX): JenkinsRecentBuild[] {
  const sorted = rows
    .filter((r) => r.timestamp > 0)
    .slice()
    .sort((a, b) => b.timestamp - a.timestamp || (a.jobFullName < b.jobFullName ? -1 : a.jobFullName > b.jobFullName ? 1 : 0))
  return onePerJob(sorted).slice(0, max)
}

// The list built from the jobs tree, used when the lean read is not there.
export function recentFromJobs(jobs: JenkinsJob[]): JenkinsRecentBuild[] {
  return newestBuilds(
    jobs.flatMap((j) => {
      const b = j.lastBuild
      if (!b) return []
      return [
        {
          jobFullName: j.fullName,
          url: b.url || j.url,
          number: b.number,
          result: b.result,
          building: b.building,
          timestamp: b.timestamp,
          duration: b.duration,
          ...(b.cause ? { cause: b.cause } : {})
        }
      ]
    })
  )
}
