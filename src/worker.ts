import type { Disposable, JsonValue, OrcaWorkerApi, Tone } from 'orca/worker'
import type {
  JenkinsActiveBuild,
  JenkinsBuildDetail,
  JenkinsBuildSummary,
  JenkinsConfigSummary,
  JenkinsConsoleLog,
  JenkinsDashboardData,
  JenkinsExecutorSummary,
  JenkinsJob,
  JenkinsJobDetail,
  JenkinsJobStatus,
  JenkinsParameterDef,
  JenkinsQueueItem,
  JenkinsRecentBuild,
  JenkinsStageLog,
  JenkinsStageLogNode,
  JenkinsStageRun,
  JenkinsStageRuns
} from './protocol'
import { compareJobs } from './protocol'
import {
  artifactHref,
  boundLogText,
  LOG_TAIL_BYTES,
  logHtmlToText,
  MAX_ARTIFACTS,
  MAX_COMMITS,
  MAX_PARAMETERS,
  MAX_STAGE_NODES,
  MAX_STAGE_RUNS,
  newestBuilds,
  positiveInt,
  uniqueJobs,
  recentFromJobs,
  skipLeadingContinuation,
  trimIncompleteUtf8
} from './insight'

export const CURRENT_VERSION = '1.1.0'
const CACHE_KEY = 'cachedDashboard'
const CONFIG_STORAGE_KEY = 'jenkinsConfig'
const FAVORITES_STORAGE_KEY = 'jenkinsFavorites'
const SECRET_TOKEN_KEY = 'apiToken'
const DEFAULT_POLL_INTERVAL_SEC = 30
const MIN_POLL_INTERVAL_SEC = 10
const MAX_POLL_INTERVAL_SEC = 3600
const REQUEST_TIMEOUT_MS = 12000
// The lean Recent Builds read; past this the dashboard loads from the jobs list.
const LEAN_READ_TIMEOUT_MS = 10000
const STAGE_LOG_DEADLINE_MS = 20000
// Tests set `deadlineMs` to a short value; production keeps the default.
export const stageLogLimits = { deadlineMs: STAGE_LOG_DEADLINE_MS }
// The host refuses a panel with a text over 16384 characters, so Jenkins names, values and errors are cut here.
const DISPLAY_TEXT_CHARS = 2000
export function displayText(text: string): string {
  return text.length > DISPLAY_TEXT_CHARS ? `${text.slice(0, DISPLAY_TEXT_CHARS)}… (cut)` : text
}
// Text part of one console answer (JSON-encoded). The panel result limit is 1 MiB; keep well under it.
const LOG_ANSWER_TEXT_JSON_BYTES = 400 * 1024

type JenkinsConfig = {
  jenkinsUrl: string
  username: string
  apiToken: string
  pollIntervalSec: number
  viewName: string
}

type RawJenkinsBuild = {
  number?: number
  result?: string | null
  building?: boolean
  timestamp?: number
  duration?: number
  estimatedDuration?: number
  url?: string
  displayName?: string
  actions?: Array<{
    _class?: string
    causes?: RawCause[]
    parameters?: Array<{ name?: string; value?: unknown }>
  }>
}

type RawCause = { _class?: string; shortDescription?: string; userName?: string }

type RawJenkinsJob = {
  name?: string
  fullName?: string
  url?: string
  color?: string
  buildable?: boolean
  inQueue?: boolean
  healthReport?: Array<{ score?: number }>
  lastBuild?: RawJenkinsBuild | null
  jobs?: RawJenkinsJob[]
}

type RawJenkinsQueueItem = {
  id?: number
  why?: string
  stuck?: boolean
  blocked?: boolean
  buildable?: boolean
  inQueueSince?: number
  url?: string
  task?: { name?: string; fullName?: string; url?: string; nextBuildNumber?: number }
  executable?: { number?: number }
}

type RawJenkinsParameterDef = {
  name?: string
  type?: string
  description?: string
  defaultParameterValue?: { value?: unknown }
  choices?: string[]
}

let startupTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let activeAbort: AbortController | null = null
let currentPollSec = DEFAULT_POLL_INTERVAL_SEC
let suppressSettingsReload = false
let isDeactivated = false
let hasCompletedInitialPoll = false
const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
const previousBuildStates = new Map<string, { number: number; building: boolean; result: string | null }>()
const disposables: Disposable[] = []

function scheduleTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(() => {
    pendingTimers.delete(t)
    if (!isDeactivated) fn()
  }, ms)
  pendingTimers.add(t)
  return t
}

function cleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return displayText(err.message)
  return displayText(String(err))
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function clampPollInterval(sec: unknown): number {
  const num = typeof sec === 'number' ? sec : Number(sec)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_POLL_INTERVAL_SEC
  return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, Math.round(num)))
}

function maskToken(token: string): string {
  if (!token) return ''
  if (token.length <= 10) return '••••••••'
  return `${token.slice(0, 4)}••••${token.slice(-4)}`
}

function encodeBasicAuth(username: string, token: string): string {
  const raw = `${username}:${token}`
  if (typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(raw)
    let binary = ''
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i] ?? 0)
    }
    return `Basic ${btoa(binary)}`
  }
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

export function jobApiPath(fullName: string): string {
  const parts = fullName
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return ''
  return parts.map((p) => `/job/${encodeURIComponent(p)}`).join('')
}

export function mapJobStatus(color: string | undefined, building: boolean | undefined): JenkinsJobStatus {
  const c = (color ?? '').toLowerCase()
  if (building || c.endsWith('_anime')) return 'building'
  if (c === 'blue') return 'success'
  if (c === 'red') return 'failed'
  if (c === 'yellow') return 'unstable'
  if (c === 'aborted') return 'aborted'
  if (c === 'disabled') return 'disabled'
  return 'not_built'
}

export function incrementVersion(version: string): string {
  const trimmed = version.trim()
  if (!trimmed) return trimmed
  const match = /^(.*?)(\d+)([^\d]*)$/.exec(trimmed)
  if (!match) return trimmed
  const [, prefix, numStr, suffix] = match
  const nextNum = parseInt(numStr, 10) + 1
  const padded =
    numStr.length > 1 && numStr.startsWith('0')
      ? String(nextNum).padStart(numStr.length, '0')
      : String(nextNum)
  return `${prefix}${padded}${suffix}`
}

function extractVersionFromParams(params: Record<string, string>): string | undefined {
  const entries = Object.entries(params).filter(([, v]) => v.trim().length > 0)
  if (entries.length === 0) return undefined

  const exactOrder = [
    'version',
    'app_version',
    'release_version',
    'build_version',
    'image_version',
    'tag',
    'image_tag',
    'ver'
  ]
  for (const key of exactOrder) {
    const found = entries.find(([k]) => k.toLowerCase() === key)
    if (found) return found[1].trim()
  }

  const containsVersion = entries.find(([k]) => /version/i.test(k))
  if (containsVersion) return containsVersion[1].trim()

  const suffixMatch = entries.find(([k]) => /(^|[_-])(ver|tag)$/i.test(k))
  if (suffixMatch) return suffixMatch[1].trim()

  return undefined
}

// Start causes: the first that names a person, else the first one (timer, branch indexing, remote host).
// Interruption causes never start a build; a user's cancel is read from them as `abortedBy`.
const INTERRUPTED_ACTION = /InterruptedBuildAction/
const INTERRUPTION_CAUSE = /CauseOfInterruption/
const USER_INTERRUPTION_CAUSE = /CauseOfInterruption\$UserInterruption/
const STARTED_BY_PERSON = /^Started by (?:user |.+? push by )(.+)$/
const ABORTED_BY_TEXT = /^Aborted by (.+)$/

function nameOf(c: RawCause | undefined, pattern: RegExp): string | undefined {
  const user = typeof c?.userName === 'string' ? c.userName.trim() : ''
  if (user) return user
  const text = typeof c?.shortDescription === 'string' ? c.shortDescription.trim() : ''
  return pattern.exec(text)?.[1]?.trim() || undefined
}

export function normalizeBuild(raw: RawJenkinsBuild): JenkinsBuildSummary {
  const starts: Array<{ text: string; person: boolean }> = []
  let abortedBy: string | undefined
  const parameters: Record<string, string> = {}
  if (Array.isArray(raw.actions)) {
    for (const action of raw.actions) {
      const inInterruptedAction = INTERRUPTED_ACTION.test(action?._class ?? '')
      for (const c of Array.isArray(action?.causes) ? action.causes : []) {
        const cls = c?._class ?? ''
        if (inInterruptedAction || INTERRUPTION_CAUSE.test(cls)) {
          if (!abortedBy && raw.result === 'ABORTED' && USER_INTERRUPTION_CAUSE.test(cls)) {
            abortedBy = nameOf(c, ABORTED_BY_TEXT)
          }
          continue
        }
        const text = typeof c?.shortDescription === 'string' ? c.shortDescription.trim() : ''
        if (text) starts.push({ text, person: Boolean(nameOf(c, STARTED_BY_PERSON)) })
      }
      if (Array.isArray(action?.parameters)) {
        for (const p of action.parameters) {
          if (!p?.name || p.value === undefined || p.value === null) continue
          if (typeof p.value === 'string' || typeof p.value === 'number' || typeof p.value === 'boolean') {
            parameters[p.name] = String(p.value)
          }
        }
      }
    }
  }
  const cause = (starts.find((c) => c.person) ?? starts[0])?.text

  const version = extractVersionFromParams(parameters)
  const hasParams = Object.keys(parameters).length > 0

  return {
    number: Number(raw.number ?? 0),
    result: raw.result ?? null,
    building: Boolean(raw.building),
    timestamp: Number(raw.timestamp ?? 0),
    duration: Number(raw.duration ?? 0),
    ...(typeof raw.estimatedDuration === 'number' ? { estimatedDuration: raw.estimatedDuration } : {}),
    url: String(raw.url ?? ''),
    ...(typeof raw.displayName === 'string' && raw.displayName ? { displayName: raw.displayName } : {}),
    ...(cause ? { cause } : {}),
    ...(abortedBy ? { abortedBy } : {}),
    ...(version ? { version } : {}),
    ...(hasParams ? { parameters } : {})
  }
}

// Six `jobs` levels for Recent Builds. Kept apart from the jobs tree, which stays at three levels.
const LEAN_BUILD_LEAF =
  'fullName,url,lastBuild[number,result,building,timestamp,duration,url,actions[_class,causes[_class,shortDescription,userName]]]'
export function deepJobsTree(leaf: string, levels: number): string {
  let inner = leaf
  for (let i = 1; i < levels; i++) inner = `${leaf},jobs[${inner}]`
  return `jobs[${inner}]`
}

// The latest build of every job at any depth the lean read returned, newest first.
export function recentFromRawJobs(rawJobs: RawJenkinsJob[]): JenkinsRecentBuild[] {
  const rows: JenkinsRecentBuild[] = []
  const walk = (items: RawJenkinsJob[]) => {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const fullName = String(item.fullName ?? item.name ?? '')
      if (item.lastBuild && fullName) {
        const b = normalizeBuild(item.lastBuild)
        rows.push({
          jobFullName: fullName,
          url: b.url || String(item.url ?? ''),
          number: b.number,
          result: b.result,
          building: b.building,
          timestamp: b.timestamp,
          duration: b.duration,
          ...(b.cause ? { cause: b.cause } : {}),
          ...(b.abortedBy ? { abortedBy: b.abortedBy } : {})
        })
      }
      if (Array.isArray(item.jobs)) walk(item.jobs)
    }
  }
  walk(rawJobs)
  return newestBuilds(rows)
}

export function flattenJobs(
  rawJobs: RawJenkinsJob[],
  favorites: Set<string>,
  parentPath = ''
): JenkinsJob[] {
  const result: JenkinsJob[] = []
  for (const item of rawJobs) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '')
    const fullName = String(item.fullName ?? (parentPath ? `${parentPath}/${name}` : name))

    if (Array.isArray(item.jobs) && item.jobs.length > 0 && !item.color) {
      result.push(...flattenJobs(item.jobs, favorites, fullName))
      continue
    }

    if (Array.isArray(item.jobs) && !item.color) {
      // Empty folder
      continue
    }

    const lastBuild = item.lastBuild ? normalizeBuild(item.lastBuild) : null
    const building = Boolean(lastBuild?.building || (item.color ?? '').endsWith('_anime'))
    const status = mapJobStatus(item.color, building)
    const slashIdx = fullName.lastIndexOf('/')
    const folder = slashIdx > 0 ? fullName.slice(0, slashIdx) : undefined
    const healthScore =
      Array.isArray(item.healthReport) && typeof item.healthReport[0]?.score === 'number'
        ? item.healthReport[0].score
        : null

    result.push({
      fullName,
      name: name || fullName,
      ...(folder ? { folder } : {}),
      color: String(item.color ?? 'notbuilt'),
      status,
      building,
      url: String(item.url ?? ''),
      buildable: item.buildable !== false,
      inQueue: Boolean(item.inQueue),
      lastBuild,
      healthScore,
      isFavorite: favorites.has(fullName)
    })
  }
  return uniqueJobs(result)
}

function summarizeConfig(config: JenkinsConfig): JenkinsConfigSummary {
  return {
    jenkinsUrl: config.jenkinsUrl,
    username: config.username,
    hasToken: Boolean(config.apiToken),
    tokenPreview: maskToken(config.apiToken),
    pollIntervalSec: config.pollIntervalSec,
    viewName: config.viewName
  }
}

async function readFavorites(orca: OrcaWorkerApi): Promise<Set<string>> {
  try {
    const raw = await orca.storage.get(FAVORITES_STORAGE_KEY)
    if (Array.isArray(raw)) {
      return new Set(raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
    }
  } catch {
    // Ignore storage read error
  }
  return new Set()
}

async function readConfig(orca: OrcaWorkerApi): Promise<JenkinsConfig> {
  const [urlSetting, userSetting, tokenSetting, pollSetting, viewSetting, secretToken, storedRaw] =
    await Promise.all([
      orca.settings.get('jenkinsUrl'),
      orca.settings.get('username'),
      orca.settings.get('apiToken'),
      orca.settings.get('pollIntervalSec'),
      orca.settings.get('viewName'),
      orca.secrets.get(SECRET_TOKEN_KEY),
      orca.storage.get(CONFIG_STORAGE_KEY)
    ])

  const stored =
    storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw)
      ? (storedRaw as Record<string, unknown>)
      : {}

  const jenkinsUrl = normalizeUrl(
    String(urlSetting ?? '') || (typeof stored.jenkinsUrl === 'string' ? stored.jenkinsUrl : '')
  )
  const username = (
    String(userSetting ?? '') || (typeof stored.username === 'string' ? stored.username : '')
  ).trim()
  const apiToken = (
    secretToken ||
    String(tokenSetting ?? '') ||
    (typeof stored.apiToken === 'string' ? stored.apiToken : '')
  ).trim()
  const pollIntervalSec = clampPollInterval(pollSetting ?? stored.pollIntervalSec)
  const viewName = (
    String(viewSetting ?? '') || (typeof stored.viewName === 'string' ? stored.viewName : '')
  ).trim()

  return { jenkinsUrl, username, apiToken, pollIntervalSec, viewName }
}

function isConfigured(config: JenkinsConfig): boolean {
  return Boolean(config.jenkinsUrl && config.username && config.apiToken)
}

async function jenkinsFetch(
  config: JenkinsConfig,
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'HEAD'
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  } = {}
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort()
    } else {
      options.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
  }

  try {
    const url = `${config.jenkinsUrl}${path.startsWith('/') ? path : `/${path}`}`
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      signal: controller.signal,
      headers: {
        Authorization: encodeBasicAuth(config.username, config.apiToken),
        Accept: 'application/json, text/plain, */*',
        ...(options.headers ?? {})
      },
      ...(options.body !== undefined ? { body: options.body } : {})
    })
    return res
  } finally {
    clearTimeout(timer)
  }
}

class JenkinsHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

async function jenkinsJson<T>(
  config: JenkinsConfig,
  path: string,
  signal?: AbortSignal
): Promise<T> {
  const res = await jenkinsFetch(config, path, { signal })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new JenkinsHttpError(
        res.status,
        `Authentication failed (${res.status}). Check your username and API token.`
      )
    }
    const text = await res.text().catch(() => '')
    throw new JenkinsHttpError(
      res.status,
      `Jenkins API error (${res.status}): ${text.slice(0, 160) || res.statusText}`
    )
  }
  return (await res.json()) as T
}

// Resolves to null on failure or after `ms`, even if the request ignores its abort signal.
function boundedRead<T>(read: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([read.catch(() => null), limit]).finally(() => clearTimeout(timer))
}

// jenkinsFetch clears its timer before the body is read. This one covers the body too,
// so a hanging body cannot hang a poll.
async function withTimeout<T>(
  parent: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<T> {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (parent) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener('abort', onParentAbort, { once: true })
  }
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', onParentAbort)
  }
}

function parseSize(value: string | null): number | undefined {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

async function headLogSize(
  config: JenkinsConfig,
  logPath: string,
  signal: AbortSignal
): Promise<number | undefined> {
  try {
    const res = await jenkinsFetch(config, `${logPath}?start=0`, { method: 'HEAD', signal })
    return res.ok ? parseSize(res.headers.get('X-Text-Size')) : undefined
  } catch {
    return undefined
  }
}

type LogChunk = {
  text: string
  textSize: number
  hasMore: boolean
  cut: boolean
  skipped: boolean
  serverSize?: number
}

// from undefined = first load: the last LOG_TAIL_BYTES of the log.
// The returned textSize is the byte offset to start the next poll from.
async function readLogChunk(
  config: JenkinsConfig,
  logPath: string,
  from: number | undefined,
  signal: AbortSignal
): Promise<LogChunk> {
  const sizeHint = from === undefined ? await headLogSize(config, logPath, signal) : undefined
  let offset =
    from ?? (sizeHint !== undefined && sizeHint > LOG_TAIL_BYTES ? sizeHint - LOG_TAIL_BYTES : 0)
  const res = await jenkinsFetch(config, `${logPath}?start=${offset}`, { signal })
  if (!res.ok) {
    throw new Error(`Failed to fetch console log (${res.status})`)
  }
  let bytes = new Uint8Array(await res.arrayBuffer())
  let cut = false
  if (from === undefined) {
    // No size hint, or the log grew past it: keep only the tail.
    const extra = Math.max(0, bytes.length - LOG_TAIL_BYTES)
    offset += extra
    bytes = bytes.subarray(extra)
    cut = offset > 0
  }
  let head = offset > 0 ? skipLeadingContinuation(bytes) : 0
  if (cut) {
    // The first line of a cut tail is partial: drop it.
    const nl = bytes.indexOf(10, head)
    if (nl >= 0) head = nl + 1
  }
  const keep = trimIncompleteUtf8(bytes)
  const serverSize = parseSize(res.headers.get('X-Text-Size'))
  // The next start is Jenkins' byte count, not our body length: progressiveText changes the
  // body (CRLF, stripped console notes). Only an incomplete trailing character is read again.
  const textSize =
    serverSize !== undefined ? serverSize - (bytes.length - keep) : offset + keep
  const decoded = new TextDecoder().decode(bytes.subarray(head, keep))
  // Bound the JSON answer. For a poll this drops the oldest part of the new output.
  const bounded = boundLogText(decoded, LOG_ANSWER_TEXT_JSON_BYTES)
  return {
    text: bounded.text,
    textSize,
    hasMore: res.headers.get('X-More-Data') === 'true',
    cut: cut || (from === undefined && bounded.trimmed),
    skipped: from !== undefined && bounded.trimmed,
    ...(serverSize !== undefined ? { serverSize } : {})
  }
}

type RawStageRun = { id?: unknown; name?: unknown; status?: unknown; durationMillis?: unknown; stages?: unknown }
type RawStage = { id?: unknown; name?: unknown; status?: unknown; startTimeMillis?: unknown; durationMillis?: unknown }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// wfapi returns newest first. Keep the first MAX_STAGE_RUNS.
export function normalizeStageRuns(raw: unknown): JenkinsStageRun[] {
  if (!Array.isArray(raw)) return []
  const runs: JenkinsStageRun[] = []
  for (const item of raw.slice(0, MAX_STAGE_RUNS)) {
    if (!isObject(item)) continue
    const r = item as RawStageRun
    const buildNumber = positiveInt(r.id)
    if (buildNumber === null) continue
    const stages = Array.isArray(r.stages) ? r.stages.filter(isObject) : []
    runs.push({
      buildNumber,
      name: displayText(String(r.name ?? '')),
      status: String(r.status ?? 'UNKNOWN'),
      durationMillis: Number(r.durationMillis) || 0,
      stages: stages.map((stage) => {
        const s = stage as RawStage
        return {
          id: String(s.id ?? ''),
          name: displayText(String(s.name ?? '')),
          status: String(s.status ?? 'UNKNOWN'),
          startTimeMillis: Number(s.startTimeMillis) || 0,
          durationMillis: Number(s.durationMillis) || 0
        }
      })
    })
  }
  return runs
}

const BUILD_DETAIL_TREE =
  'changeSets[items[commitId,msg,author[fullName]]],changeSet[items[commitId,msg,author[fullName]]],actions[parameters[name,value]],artifacts[fileName,relativePath]'

type RawChangeItem = { commitId?: unknown; msg?: unknown; author?: { fullName?: unknown } | null }
type RawBuildDetail = {
  changeSets?: Array<{ items?: RawChangeItem[] } | null>
  changeSet?: { items?: RawChangeItem[] } | null
  actions?: Array<{ parameters?: Array<{ name?: unknown; value?: unknown }> } | null>
  artifacts?: Array<{ fileName?: unknown; relativePath?: unknown } | null>
}

// Links use the configured base URL (`jenkinsUrl`), never the `url` Jenkins returns.
export function normalizeBuildDetail(
  raw: RawBuildDetail,
  base: { fullName: string; buildNumber: number; jenkinsUrl: string; buildPath: string }
): JenkinsBuildDetail {
  const multi = (Array.isArray(raw.changeSets) ? raw.changeSets : []).flatMap((cs) =>
    Array.isArray(cs?.items) ? cs.items : []
  )
  const singleItems = raw.changeSet?.items
  const single = Array.isArray(singleItems) ? singleItems : []
  const changes = [...multi, ...single].filter(
    (c): c is RawChangeItem & { commitId: string } => typeof c?.commitId === 'string' && c.commitId.length > 0
  )
  const commits = changes.slice(0, MAX_COMMITS).map((c) => ({
    id: c.commitId.slice(0, 8),
    message: String(c.msg ?? '').split('\n')[0]?.trim().slice(0, 200) ?? '',
    author: displayText(String(c.author?.fullName ?? ''))
  }))

  const params: JenkinsBuildDetail['parameters'] = []
  for (const action of raw.actions ?? []) {
    for (const p of Array.isArray(action?.parameters) ? action.parameters : []) {
      if (typeof p?.name !== 'string' || p.name === '') continue
      const name = displayText(p.name)
      const v = p.value
      // A value that is not a plain scalar (password parameters) is shown as hidden, never guessed.
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        params.push({ name, value: displayText(String(v)), hidden: false })
      } else {
        params.push({ name, hidden: true })
      }
    }
  }

  const artifacts: JenkinsBuildDetail['artifacts'] = []
  for (const a of raw.artifacts ?? []) {
    const rel = typeof a?.relativePath === 'string' ? a.relativePath : ''
    const href = rel ? artifactHref(base.jenkinsUrl, base.buildPath, rel) : null
    if (href) artifacts.push({ name: displayText(String(a?.fileName || rel)), href })
  }

  return {
    fullName: base.fullName,
    buildNumber: base.buildNumber,
    url: `${base.jenkinsUrl}${base.buildPath}/`,
    commits,
    commitsHidden: changes.length - commits.length,
    parameters: params.slice(0, MAX_PARAMETERS),
    parametersHidden: Math.max(0, params.length - MAX_PARAMETERS),
    artifacts: artifacts.slice(0, MAX_ARTIFACTS),
    artifactsHidden: Math.max(0, artifacts.length - MAX_ARTIFACTS)
  }
}

async function fetchCrumb(
  config: JenkinsConfig,
  signal?: AbortSignal
): Promise<Record<string, string>> {
  try {
    const res = await jenkinsFetch(config, '/crumbIssuer/api/json', { signal })
    if (!res.ok) return {}
    const data = (await res.json()) as { crumbRequestField?: string; crumb?: string }
    if (data.crumbRequestField && data.crumb) {
      return { [data.crumbRequestField]: data.crumb }
    }
  } catch {
    // CSRF protection may be disabled on the Jenkins instance
  }
  return {}
}

function computeCounts(jobs: JenkinsJob[], queue: JenkinsQueueItem[]) {
  let building = 0
  let failed = 0
  let unstable = 0
  let success = 0
  for (const job of jobs) {
    if (job.status === 'building') building += 1
    else if (job.status === 'failed') failed += 1
    else if (job.status === 'unstable') unstable += 1
    else if (job.status === 'success') success += 1
  }
  return {
    building,
    failed,
    unstable,
    success,
    total: jobs.length,
    queue: queue.length
  }
}

type RawJenkinsExecutable = {
  url?: string
  fullDisplayName?: string
  number?: number
  timestamp?: number
  estimatedDuration?: number
}

type RawJenkinsComputerRes = {
  busyExecutors?: number
  totalExecutors?: number
  computer?: Array<{
    displayName?: string
    executors?: Array<{ currentExecutable?: RawJenkinsExecutable | null }>
    oneOffExecutors?: Array<{ currentExecutable?: RawJenkinsExecutable | null }>
  }>
}

function extractJobFullNameFromUrl(url: string): string {
  const matches = Array.from(url.matchAll(/\/job\/([^/]+)/g))
  if (matches.length === 0) return ''
  return matches.map((m) => decodeURIComponent(m[1] ?? '')).filter(Boolean).join('/')
}

function extractActiveBuilds(res: RawJenkinsComputerRes): JenkinsActiveBuild[] {
  const active: JenkinsActiveBuild[] = []
  const seen = new Set<string>()
  for (const node of res.computer ?? []) {
    const executorName = node?.displayName || 'Executor'
    const allExecs = [...(node?.executors ?? []), ...(node?.oneOffExecutors ?? [])]
    for (const ex of allExecs) {
      const cur = ex?.currentExecutable
      if (!cur || !cur.url) continue
      const url = String(cur.url)
      if (seen.has(url)) continue
      seen.add(url)
      const jobFullName = extractJobFullNameFromUrl(url)
      const number = Number(cur.number ?? 0)
      active.push({
        jobFullName: jobFullName || String(cur.fullDisplayName ?? 'Running Build'),
        displayName: String(cur.fullDisplayName ?? (jobFullName ? `${jobFullName} #${number}` : `#${number}`)),
        number,
        building: true,
        result: null,
        timestamp: Number(cur.timestamp ?? Date.now()),
        duration: Math.max(0, Date.now() - Number(cur.timestamp ?? Date.now())),
        ...(typeof cur.estimatedDuration === 'number'
          ? { estimatedDuration: cur.estimatedDuration }
          : {}),
        url,
        executor: executorName
      })
    }
  }
  return active
}

function emptyDashboard(config: JenkinsConfig, extra?: Partial<JenkinsDashboardData>): JenkinsDashboardData {
  return cleanJson({
    jobs: [],
    queue: [],
    activeBuilds: [],
    executors: { busy: 0, total: 0 },
    counts: { building: 0, failed: 0, unstable: 0, success: 0, total: 0, queue: 0 },
    fetchedAt: Date.now(),
    needsSetup: !isConfigured(config),
    config: summarizeConfig(config),
    currentVersion: CURRENT_VERSION,
    ...extra
  })
}

async function notifyStatusTransitions(orca: OrcaWorkerApi, jobs: JenkinsJob[]): Promise<void> {
  if (!hasCompletedInitialPoll) {
    for (const job of jobs) {
      if (job.lastBuild) {
        previousBuildStates.set(job.fullName, {
          number: job.lastBuild.number,
          building: job.lastBuild.building,
          result: job.lastBuild.result
        })
      }
    }
    hasCompletedInitialPoll = true
    return
  }

  for (const job of jobs) {
    const current = job.lastBuild
    if (!current) continue
    const prev = previousBuildStates.get(job.fullName)
    previousBuildStates.set(job.fullName, {
      number: current.number,
      building: current.building,
      result: current.result
    })

    if (!prev) continue
    const finishedNow =
      !current.building &&
      (prev.building || current.number > prev.number) &&
      current.result !== null

    if (!finishedNow) continue

    if (current.result === 'FAILURE' || current.result === 'UNSTABLE') {
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: `Jenkins Build ${current.result}`,
            body: `${job.fullName} #${current.number}`
          })
        } catch {
          // Optional notification
        }
      }
    } else if (current.result === 'SUCCESS' && prev.building) {
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: 'Jenkins Build Succeeded',
            body: `${job.fullName} #${current.number}`
          })
        } catch {
          // Optional notification
        }
      }
    }
  }
}

function updateStatusBar(orca: OrcaWorkerApi, data: JenkinsDashboardData): void {
  if (!orca.statusBar) return
  if (data.needsSetup) {
    orca.statusBar.set('jenkins-status', {
      text: 'Jenkins: Setup',
      tone: 'neutral',
      tooltip: 'Configure Jenkins URL and API Token'
    })
    return
  }

  if (data.error && data.jobs.length === 0) {
    orca.statusBar.set('jenkins-status', {
      text: 'Jenkins: Error',
      tone: 'warning',
      tooltip: data.error
    })
    return
  }

  const { building, failed, unstable, success, total } = data.counts
  const parts: string[] = []
  if (building > 0) parts.push(`⚡${building}`)
  if (failed > 0) parts.push(`✕${failed}`)
  if (unstable > 0) parts.push(`⚠${unstable}`)
  if (parts.length === 0) {
    parts.push(success > 0 ? `✓${success}` : `${total}`)
  }

  let tone: Tone = 'neutral'
  if (building > 0) tone = 'accent'
  else if (failed > 0) tone = 'danger'
  else if (unstable > 0) tone = 'warning'
  else if (success > 0) tone = 'success'

  orca.statusBar.set('jenkins-status', {
    text: `Jenkins ${parts.join(' ')}`,
    tone,
    tooltip: `${building} building · ${failed} failed · ${unstable} unstable · ${success} success (${total} total)`
  })
}

export async function fetchDashboard(
  orca: OrcaWorkerApi,
  signal?: AbortSignal
): Promise<JenkinsDashboardData> {
  const config = await readConfig(orca)
  if (!isConfigured(config)) {
    const empty = emptyDashboard(config, { needsSetup: true })
    updateStatusBar(orca, empty)
    return empty
  }

  const jobFields =
    'name,fullName,url,color,buildable,inQueue,healthReport[score],lastBuild[number,result,building,timestamp,duration,estimatedDuration,url,displayName,actions[parameters[name,value]]]'
  const tree = `jobs[${jobFields},jobs[${jobFields},jobs[${jobFields}]]]`
  const rootEndpoint = (t: string) =>
    config.viewName
      ? `/view/${encodeURIComponent(config.viewName)}/api/json?tree=${encodeURIComponent(t)}`
      : `/api/json?tree=${encodeURIComponent(t)}`
  const jobsEndpoint = rootEndpoint(tree)
  const leanEndpoint = rootEndpoint(deepJobsTree(LEAN_BUILD_LEAF, 6))

  const startedAt = Date.now()

  try {
    const [jobsRes, queueRes, computerRes, favorites, leanRes] = await Promise.all([
      jenkinsJson<{ jobs?: RawJenkinsJob[] }>(config, jobsEndpoint, signal),
      jenkinsJson<{ items?: RawJenkinsQueueItem[] }>(
        config,
        '/queue/api/json?tree=items[id,why,stuck,blocked,buildable,inQueueSince,url,task[name,fullName,url,nextBuildNumber],executable[number]]',
        signal
      ).catch(() => ({ items: [] })),
      jenkinsJson<RawJenkinsComputerRes>(
        config,
        '/computer/api/json?tree=busyExecutors,totalExecutors,computer[displayName,executors[currentExecutable[url,fullDisplayName,number,timestamp,estimatedDuration]],oneOffExecutors[currentExecutable[url,fullDisplayName,number,timestamp,estimatedDuration]]]',
        signal
      ).catch(() => ({ busyExecutors: 0, totalExecutors: 0, computer: [] })),
      readFavorites(orca),
      // A failed or slow lean read does not fail the dashboard; the main request's abort still applies.
      boundedRead(
        withTimeout(signal, (s) => jenkinsJson<{ jobs?: RawJenkinsJob[] }>(config, leanEndpoint, s), LEAN_READ_TIMEOUT_MS),
        LEAN_READ_TIMEOUT_MS
      )
    ])

    const jobs = flattenJobs(jobsRes.jobs ?? [], favorites).sort(compareJobs)
    const recentBuilds = leanRes ? recentFromRawJobs(leanRes.jobs ?? []) : recentFromJobs(jobs)

    const queue: JenkinsQueueItem[] = (queueRes.items ?? []).map((item) => {
      const rawBuildNum = item.executable?.number ?? item.task?.nextBuildNumber
      const buildNumber = typeof rawBuildNum === 'number' && rawBuildNum > 0 ? rawBuildNum : null
      return {
        id: Number(item.id ?? 0),
        jobName: String(item.task?.fullName ?? item.task?.name ?? 'Unknown Job'),
        ...(buildNumber !== null ? { buildNumber } : {}),
        why: String(item.why ?? ''),
        stuck: Boolean(item.stuck),
        blocked: Boolean(item.blocked),
        buildable: Boolean(item.buildable),
        inQueueSince: Number(item.inQueueSince ?? 0),
        ...(item.url ? { url: String(item.url) } : {})
      }
    })

    const activeBuilds = extractActiveBuilds(computerRes)
    const executors: JenkinsExecutorSummary = {
      busy: Number(computerRes.busyExecutors ?? 0),
      total: Number(computerRes.totalExecutors ?? 0)
    }

    const counts = computeCounts(jobs, queue)
    if (activeBuilds.length > counts.building) {
      counts.building = activeBuilds.length
    }

    // An aborted refresh (disconnect or a newer refresh) writes nothing and posts nothing.
    if (signal?.aborted) return emptyDashboard(config, { needsSetup: false, error: 'Refresh stopped' })
    const data: JenkinsDashboardData = cleanJson({
      jobs,
      queue,
      activeBuilds,
      recentBuilds,
      executors,
      counts,
      fetchedAt: Date.now(),
      fromCache: false,
      needsSetup: false,
      config: summarizeConfig(config),
      currentVersion: CURRENT_VERSION
    })

    try {
      await orca.storage.set(CACHE_KEY, data as unknown as JsonValue)
    } catch {
      orca.log('Jenkins dashboard cache write failed')
    }
    await notifyStatusTransitions(orca, jobs)
    updateStatusBar(orca, data)
    void startedAt
    return data
  } catch (err) {
    const message = errorMessage(err)
    if (signal?.aborted) return emptyDashboard(config, { needsSetup: false, error: 'Refresh stopped' })
    orca.log(`Jenkins fetchDashboard failed: ${message}`)

    const cached = (await orca.storage.get(CACHE_KEY)) as JenkinsDashboardData | null
    if (cached && Array.isArray(cached.jobs)) {
      const fallback = cleanJson({
        ...cached,
        fromCache: true,
        needsSetup: false,
        config: summarizeConfig(config),
        error: message,
        currentVersion: CURRENT_VERSION
      })
      updateStatusBar(orca, fallback)
      return fallback
    }

    const failedData = emptyDashboard(config, { needsSetup: false, error: message })
    updateStatusBar(orca, failedData)
    return failedData
  }
}

async function refreshAndBroadcast(orca: OrcaWorkerApi): Promise<JenkinsDashboardData> {
  activeAbort?.abort()
  const abort = new AbortController()
  activeAbort = abort
  const data = await fetchDashboard(orca, abort.signal)
  if (abort.signal.aborted) return data
  orca.panels.post('jenkins.refreshed', data)
  return data
}

function restartPolling(orca: OrcaWorkerApi, pollIntervalSec: number): void {
  const clamped = clampPollInterval(pollIntervalSec)
  if (pollTimer && currentPollSec === clamped) return
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  currentPollSec = clamped
  pollTimer = setInterval(() => {
    void (async () => {
      const cfg = await readConfig(orca)
      if (!isConfigured(cfg)) return
      await refreshAndBroadcast(orca)
    })()
  }, clamped * 1000)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  isDeactivated = false
  const initialConfig = await readConfig(orca)
  currentPollSec = initialConfig.pollIntervalSec

  disposables.push(
    orca.commands.register('jenkins.refresh', async () => {
      await refreshAndBroadcast(orca)
    })
  )

  disposables.push(
    orca.settings.onDidChange(async () => {
      if (suppressSettingsReload) return
      const cfg = await readConfig(orca)
      restartPolling(orca, cfg.pollIntervalSec)
      await refreshAndBroadcast(orca)
    })
  )

  orca.panels.handle('jenkins.dashboard', async (input, { signal }) => {
    if (!input?.force) {
      const config = await readConfig(orca)
      if (!isConfigured(config)) {
        return emptyDashboard(config, { needsSetup: true })
      }
      const cached = (await orca.storage.get(CACHE_KEY)) as JenkinsDashboardData | null
      if (cached && Array.isArray(cached.jobs)) {
        if (Date.now() - cached.fetchedAt > 15_000) {
          scheduleTimeout(() => {
            void refreshAndBroadcast(orca)
          }, 50)
        }
        return cleanJson({
          ...cached,
          activeBuilds: Array.isArray(cached.activeBuilds) ? cached.activeBuilds : [],
          fromCache: Date.now() - cached.fetchedAt > 15_000,
          config: summarizeConfig(config),
          currentVersion: CURRENT_VERSION
        })
      }
    }
    const data = await fetchDashboard(orca, signal)
    return data
  })

  orca.panels.handle('jenkins.saveConfig', async (input, { signal }) => {
    const jenkinsUrl = normalizeUrl(input.jenkinsUrl)
    const username = input.username.trim()
    const existing = await readConfig(orca)
    const apiToken = (input.apiToken ?? '').trim() || existing.apiToken
    const pollIntervalSec = clampPollInterval(input.pollIntervalSec ?? existing.pollIntervalSec)
    const viewName = (input.viewName ?? existing.viewName).trim()

    if (!jenkinsUrl || !username || !apiToken) {
      return cleanJson({
        ok: false,
        error: 'Jenkins URL, Username, and API Token are required.'
      })
    }

    const candidate: JenkinsConfig = {
      jenkinsUrl,
      username,
      apiToken,
      pollIntervalSec,
      viewName
    }

    try {
      orca.log(`Jenkins saveConfig: verifying ${jenkinsUrl} as ${username}`)
      const me = await jenkinsJson<{ fullName?: string; id?: string }>(
        candidate,
        '/me/api/json?tree=id,fullName',
        signal
      )
      orca.log(`Jenkins saveConfig: authenticated as ${me.fullName || me.id || username}`)

      let secretsSaved = false
      try {
        if (orca.secrets) {
          await orca.secrets.set(SECRET_TOKEN_KEY, apiToken)
          secretsSaved = true
        }
      } catch {
        // OS keyring may be unavailable in headless or test environments.
      }

      try {
        await orca.storage.set(CONFIG_STORAGE_KEY, {
          jenkinsUrl,
          username,
          pollIntervalSec,
          viewName,
          ...(secretsSaved ? {} : { apiToken })
        })
      } catch {
        // Storage persistence is best-effort.
      }

      suppressSettingsReload = true
      try {
        await Promise.all([
          orca.settings.set('jenkinsUrl', jenkinsUrl),
          orca.settings.set('username', username),
          orca.settings.set('apiToken', ''),
          orca.settings.set('pollIntervalSec', pollIntervalSec),
          orca.settings.set('viewName', viewName)
        ])
      } catch {
        // Optional in mock environments.
      } finally {
        suppressSettingsReload = false
      }

      hasCompletedInitialPoll = false
      previousBuildStates.clear()
      restartPolling(orca, pollIntervalSec)

      const dashboard = await fetchDashboard(orca, signal)

      return cleanJson({
        ok: true,
        userDisplayName: me.fullName || me.id || username,
        dashboard
      })
    } catch (err) {
      const msg = errorMessage(err)
      orca.log(`Jenkins saveConfig failed: ${msg}`)
      return cleanJson({
        ok: false,
        error: msg
      })
    }
  })

  orca.panels.handle('jenkins.clearConfig', async () => {
    suppressSettingsReload = true
    try {
      try {
        await orca.secrets?.delete(SECRET_TOKEN_KEY)
      } catch {
        // Optional in mock environments
      }
      try {
        await orca.storage?.delete(CONFIG_STORAGE_KEY)
        await orca.storage?.delete(CACHE_KEY)
      } catch {
        // Optional in mock environments
      }
      try {
        await orca.settings?.set('jenkinsUrl', '')
        await orca.settings?.set('username', '')
        await orca.settings?.set('apiToken', '')
        await orca.settings?.set('viewName', '')
      } catch {
        // Optional in mock environments
      }
    } finally {
      suppressSettingsReload = false
    }
    hasCompletedInitialPoll = false
    previousBuildStates.clear()
    const cfg = await readConfig(orca)
    const dashboard = emptyDashboard(cfg, { needsSetup: true })
    updateStatusBar(orca, dashboard)
    orca.panels.post('jenkins.refreshed', dashboard)
    return cleanJson({ ok: true, dashboard })
  })

  orca.panels.handle('jenkins.jobDetail', async ({ fullName }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) {
      return cleanJson({
        job: {
          fullName,
          name: fullName,
          color: 'notbuilt',
          status: 'not_built' as JenkinsJobStatus,
          building: false,
          url: '',
          buildable: false,
          inQueue: false
        },
        builds: [],
        parameters: [],
        error: 'Jenkins is not configured.'
      } satisfies JenkinsJobDetail)
    }

    try {
      const tree =
        'name,fullName,url,color,buildable,inQueue,healthReport[score],property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]],builds[number,result,building,timestamp,duration,estimatedDuration,url,displayName,actions[_class,causes[_class,shortDescription,userName],parameters[name,value]]]{0,20}'
      const raw = await jenkinsJson<
        RawJenkinsJob & {
          property?: Array<{ parameterDefinitions?: RawJenkinsParameterDef[] }>
          builds?: RawJenkinsBuild[]
        }
      >(config, `${path}/api/json?tree=${encodeURIComponent(tree)}`, signal)

      const favorites = await readFavorites(orca)
      const builds = (raw.builds ?? []).map(normalizeBuild)
      const lastBuild = builds[0] ?? null
      const building = Boolean(lastBuild?.building || (raw.color ?? '').endsWith('_anime'))
      const slashIdx = fullName.lastIndexOf('/')
      const folder = slashIdx > 0 ? fullName.slice(0, slashIdx) : undefined

      const job: JenkinsJob = {
        fullName: raw.fullName || fullName,
        name: raw.name || fullName,
        ...(folder ? { folder } : {}),
        color: String(raw.color ?? 'notbuilt'),
        status: mapJobStatus(raw.color, building),
        building,
        url: String(raw.url ?? ''),
        buildable: raw.buildable !== false,
        inQueue: Boolean(raw.inQueue),
        lastBuild,
        healthScore:
          Array.isArray(raw.healthReport) && typeof raw.healthReport[0]?.score === 'number'
            ? raw.healthReport[0].score
            : null,
        isFavorite: favorites.has(raw.fullName || fullName)
      }

      const parameters: JenkinsParameterDef[] = []
      for (const prop of raw.property ?? []) {
        for (const p of prop?.parameterDefinitions ?? []) {
          if (!p?.name) continue
          const defVal = p.defaultParameterValue?.value
          parameters.push({
            name: p.name,
            type: String(p.type ?? 'StringParameterDefinition'),
            ...(typeof defVal === 'string' || typeof defVal === 'boolean'
              ? { defaultValue: defVal }
              : defVal !== undefined && defVal !== null
                ? { defaultValue: String(defVal) }
                : {}),
            ...(Array.isArray(p.choices) ? { choices: p.choices.map(String) } : {}),
            ...(typeof p.description === 'string' && p.description ? { description: p.description } : {})
          })
        }
      }

      return cleanJson({ job, builds, parameters })
    } catch (err) {
      return cleanJson({
        job: {
          fullName,
          name: fullName,
          color: 'notbuilt',
          status: 'not_built' as JenkinsJobStatus,
          building: false,
          url: '',
          buildable: false,
          inQueue: false
        },
        builds: [],
        parameters: [],
        error: errorMessage(err)
      })
    }
  })

  orca.panels.handle('jenkins.consoleLog', async ({ fullName, buildNumber, start }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    const build = positiveInt(buildNumber)
    // undefined = the latest build. Any other value that is not a positive integer is refused.
    if (buildNumber !== undefined && buildNumber !== null && build === null) {
      return cleanJson({
        fullName,
        buildNumber: 0,
        text: '',
        hasMore: false,
        textSize: 0,
        building: false,
        result: null,
        error: 'Invalid build number.'
      } satisfies JenkinsConsoleLog)
    }
    const buildSegment = build ? String(build) : 'lastBuild'
    const logPath = `${path}/${buildSegment}/logText/progressiveText`
    const from = typeof start === 'number' && start >= 0 ? start : undefined

    try {
      const [chunk, metaRes] = await Promise.all([
        withTimeout(signal, (s) => readLogChunk(config, logPath, from, s)),
        withTimeout(signal, (s) =>
          jenkinsJson<{ number?: number; building?: boolean; result?: string | null }>(
            config,
            `${path}/${buildSegment}/api/json?tree=number,building,result`,
            s
          )
        ).catch(() => ({ number: build ?? 0, building: false, result: null }))
      ])

      return cleanJson({
        fullName,
        buildNumber: Number(metaRes.number ?? build ?? 0),
        text: chunk.text,
        hasMore: chunk.hasMore,
        textSize: chunk.textSize,
        building: Boolean(metaRes.building || chunk.hasMore),
        result: metaRes.result ?? null,
        ...(chunk.cut ? { cut: true } : {}),
        ...(chunk.skipped ? { skipped: true } : {}),
        ...(chunk.serverSize !== undefined ? { serverSize: chunk.serverSize } : {})
      } satisfies JenkinsConsoleLog)
    } catch (err) {
      return cleanJson({
        fullName,
        buildNumber: build ?? 0,
        text: '',
        hasMore: false,
        textSize: from ?? 0,
        building: false,
        result: null,
        error: errorMessage(err)
      })
    }
  })

  orca.panels.handle('jenkins.stages', async ({ fullName }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) {
      return cleanJson({ fullName, runs: [], error: 'Jenkins is not configured.' } satisfies JenkinsStageRuns)
    }
    try {
      const raw = await withTimeout(signal, (s) => jenkinsJson<unknown>(config, `${path}/wfapi/runs`, s))
      return cleanJson({ fullName, runs: normalizeStageRuns(raw) } satisfies JenkinsStageRuns)
    } catch (err) {
      if (err instanceof JenkinsHttpError && err.status === 404) {
        return cleanJson({ fullName, runs: [], unavailable: true } satisfies JenkinsStageRuns)
      }
      return cleanJson({ fullName, runs: [], error: errorMessage(err) } satisfies JenkinsStageRuns)
    }
  })

  orca.panels.handle('jenkins.stageLog', async ({ fullName, buildNumber, stageId }, { signal }) => {
    const build = positiveInt(buildNumber)
    const stage = positiveInt(stageId)
    const fail = (error: string) =>
      cleanJson({
        fullName,
        buildNumber: build ?? 0,
        stageId: String(stageId ?? ''),
        nodes: [],
        nodesHidden: 0,
        error
      } satisfies JenkinsStageLog)
    if (!build || !stage) return fail('Invalid build number or stage id.')

    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) return fail('Jenkins is not configured.')

    // One deadline for the whole answer, below the panel's 30 s request limit.
    const deadline = Date.now() + stageLogLimits.deadlineMs
    const remaining = () => Math.max(0, deadline - Date.now())
    const buildPath = `${path}/${build}`
    try {
      const described = await withTimeout(
        signal,
        (s) =>
          jenkinsJson<{ stageFlowNodes?: unknown }>(config, `${buildPath}/execution/node/${stage}/wfapi/describe`, s),
        Math.min(REQUEST_TIMEOUT_MS, remaining())
      )
      const flowNodes = (Array.isArray(described.stageFlowNodes) ? described.stageFlowNodes : [])
        .filter(isObject)
        .map((n) => ({
          id: positiveInt(n.id),
          name: displayText(String(n.name ?? '')),
          status: String(n.status ?? 'UNKNOWN')
        }))
        .filter((n): n is { id: number; name: string; status: string } => n.id !== null)

      // The last steps are the ones that matter: read the newest first, so the deadline cuts the oldest.
      const read: JenkinsStageLogNode[] = []
      for (const node of flowNodes.slice(-MAX_STAGE_NODES).reverse()) {
        if (signal?.aborted || remaining() <= 0) break
        try {
          const log = await withTimeout(
            signal,
            (s) =>
              jenkinsJson<{ text?: unknown; hasMore?: unknown }>(config, `${buildPath}/execution/node/${node.id}/wfapi/log`, s),
            Math.min(REQUEST_TIMEOUT_MS, remaining())
          )
          read.push({
            id: String(node.id),
            name: node.name,
            status: node.status,
            text: logHtmlToText(String(log.text ?? '')),
            hasMore: log.hasMore === true
          })
        } catch (err) {
          // A read that ran into the deadline is not shown; the step counts as not read.
          if (remaining() <= 0) break
          read.push({ id: String(node.id), name: node.name, status: node.status, text: '', hasMore: false, error: errorMessage(err) })
        }
      }
      const nodes = read.reverse()
      return cleanJson({
        fullName,
        buildNumber: build,
        stageId: String(stage),
        nodes,
        // Steps not read: earlier ones, and any cut off by the deadline.
        nodesHidden: flowNodes.length - nodes.length
      } satisfies JenkinsStageLog)
    } catch (err) {
      return fail(errorMessage(err))
    }
  })

  orca.panels.handle('jenkins.buildDetail', async ({ fullName, buildNumber }, { signal }) => {
    const build = positiveInt(buildNumber)
    const empty = {
      fullName,
      buildNumber: build ?? 0,
      url: '',
      commits: [],
      commitsHidden: 0,
      parameters: [],
      parametersHidden: 0,
      artifacts: [],
      artifactsHidden: 0
    }
    if (!build) return cleanJson({ ...empty, error: 'Invalid build number.' } satisfies JenkinsBuildDetail)

    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) {
      return cleanJson({ ...empty, error: 'Jenkins is not configured.' } satisfies JenkinsBuildDetail)
    }

    const buildPath = `${path}/${build}`
    try {
      const raw = await withTimeout(signal, (s) =>
        jenkinsJson<RawBuildDetail>(config, `${buildPath}/api/json?tree=${encodeURIComponent(BUILD_DETAIL_TREE)}`, s)
      )
      return cleanJson(
        normalizeBuildDetail(raw, { fullName, buildNumber: build, jenkinsUrl: config.jenkinsUrl, buildPath })
      )
    } catch (err) {
      return cleanJson({ ...empty, error: errorMessage(err) } satisfies JenkinsBuildDetail)
    }
  })

  orca.panels.handle('jenkins.triggerBuild', async ({ fullName, parameters }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const hasParams = parameters && Object.keys(parameters).length > 0
      const endpoint = hasParams ? `${path}/buildWithParameters` : `${path}/build`
      const body = hasParams
        ? new URLSearchParams(
            Object.entries(parameters).map(([k, v]) => [k, String(v)])
          ).toString()
        : undefined

      const res = await jenkinsFetch(config, endpoint, {
        method: 'POST',
        headers: {
          ...crumbHeaders,
          ...(hasParams ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
        },
        body,
        signal
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`Trigger build failed (${res.status}): ${text.slice(0, 140) || res.statusText}`)
      }

      const queueUrl = res.headers.get('Location') ?? undefined
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: 'Jenkins Build Triggered',
            body: fullName
          })
        } catch {
          // Optional notification
        }
      }
      scheduleTimeout(() => {
        void refreshAndBroadcast(orca)
      }, 1500)

      return cleanJson({ ok: true, ...(queueUrl ? { queueUrl } : {}) })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.stopBuild', async ({ fullName, buildNumber }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const res = await jenkinsFetch(config, `${path}/${buildNumber}/stop`, {
        method: 'POST',
        headers: crumbHeaders,
        signal
      })
      if (!res.ok && res.status !== 302) {
        throw new Error(`Stop build failed (${res.status})`)
      }
      scheduleTimeout(() => {
        void refreshAndBroadcast(orca)
      }, 1000)
      return cleanJson({ ok: true })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.cancelQueue', async ({ id }, { signal }) => {
    const config = await readConfig(orca)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const res = await jenkinsFetch(config, `/queue/cancelItem?id=${encodeURIComponent(String(id))}`, {
        method: 'POST',
        headers: crumbHeaders,
        signal
      })
      if (!res.ok && res.status !== 204 && res.status !== 302) {
        throw new Error(`Cancel queue failed (${res.status})`)
      }
      const dashboard = await fetchDashboard(orca, signal)
      orca.panels.post('jenkins.refreshed', dashboard)
      return cleanJson({ ok: true })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.toggleFavorite', async ({ fullName }) => {
    const favorites = await readFavorites(orca)
    if (favorites.has(fullName)) {
      favorites.delete(fullName)
    } else {
      favorites.add(fullName)
    }
    const list = Array.from(favorites)
    await orca.storage.set(FAVORITES_STORAGE_KEY, list)
    return cleanJson({ ok: true, favorites: list })
  })

  startupTimer = scheduleTimeout(() => {
    void refreshAndBroadcast(orca)
  }, 500)

  restartPolling(orca, initialConfig.pollIntervalSec)
}

export async function deactivate(): Promise<void> {
  isDeactivated = true
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
  for (const t of pendingTimers) {
    clearTimeout(t)
  }
  pendingTimers.clear()
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  activeAbort?.abort()
  activeAbort = null
  for (const d of disposables) {
    d.dispose()
  }
  disposables.length = 0
}
