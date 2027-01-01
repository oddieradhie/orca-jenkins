import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  derived,
  EmptyState,
  Heading,
  host,
  IconButton,
  Image,
  Input,
  Link,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext,
  type ReadonlyAtom,
  type Tone
} from 'orca'
import type {
  JenkinsActiveBuild,
  JenkinsBuildDetail,
  JenkinsBuildSummary,
  JenkinsConsoleLog,
  JenkinsDashboardData,
  JenkinsJob,
  JenkinsJobDetail,
  JenkinsJobStatus,
  JenkinsParameterDef,
  JenkinsQueueItem,
  JenkinsRecentBuild,
  JenkinsStageLog,
  JenkinsStageRuns
} from './protocol'
import { compareJobs } from './protocol'
import {
  displayJobName,
  matchLogLines,
  recentFromJobs,
  splitForView,
  stageStatusInfo,
  VIEW_BLOCK_CHARS,
  VIEW_MAX_BLOCKS
} from './insight'
import { type LogChunk, LogFollower } from './logFollow'

type FeedbackState = {
  tone: Tone
  title: string
  message: string
} | null

type MainTab = 'builds' | 'queue' | 'jobs'
type StatusFilter = 'all' | 'building' | 'failed' | 'success' | 'favorites'

const dashboardAtom = atom<JenkinsDashboardData | null>(null)
// Keep acknowledged favorites authoritative over stale dashboard and detail snapshots.
const favoritesAtom = atom<ReadonlySet<string> | null>(null)
const favoritePendingAtom = atom(false)
const jobsAtom = derived(() => {
  const jobs = read(dashboardAtom)?.jobs ?? []
  const favorites = read(favoritesAtom)
  if (!favorites) return jobs
  return jobs.map((job) => {
    const isFavorite = favorites.has(job.fullName)
    return job.isFavorite === isFavorite ? job : { ...job, isFavorite }
  }).sort(compareJobs)
})
const loadingAtom = atom<boolean>(true)
const mainTabAtom = atom<MainTab>('defaultViewTab', 'builds', { persist: 'plugin' })
const statusFilterAtom = atom<StatusFilter>('statusFilter', 'all', { persist: 'plugin' })
const currentFolderAtom = atom<string>('')
const searchAtom = atom<string>('')
const visibleLimitAtom = atom<number>(40)
const busyActionAtom = atom<string | null>(null)
const feedbackAtom = atom<FeedbackState>(null)

const showSettingsAtom = atom<boolean>(false)
const configUrlAtom = atom<string>('')
const configUserAtom = atom<string>('')
const configTokenAtom = atom<string>('')
const configPollAtom = atom<string>('30')
const configViewAtom = atom<string>('')

const selectedJobAtom = atom<JenkinsJob | null>(null)
const jobDetailAtom = atom<JenkinsJobDetail | null>(null)
const detailLoadingAtom = atom<boolean>(false)

const showParamsFormAtom = atom<boolean>(false)
const paramValuesAtom = atom<Record<string, string | boolean>>({})

const consoleLogAtom = atom<JenkinsConsoleLog | null>(null)
const consoleLoadingAtom = atom<boolean>(false)
const logSearchAtom = atom<string>('')
// Counts opens of a console log; the search field remounts on each, so it shows the filter in force.
const logOpensAtom = atom<number>(0)
const SEARCH_DEBOUNCE_MS = 250
const STAGE_MAX_DELAY_MS = 30000
let searchTimer: ReturnType<typeof setTimeout> | null = null
let stageErrors = 0
let stageLogController: AbortController | null = null
// Bumped when the person leaves a job; replies from before are dropped.
let detailGen = 0
const stagesAtom = atom<{ fullName: string; result: JenkinsStageRuns } | null>(null)
const stagesLoadingAtom = atom<boolean>(false)
const stageLogAtom = atom<{
  fullName: string
  buildNumber: number
  stageName: string
  log: JenkinsStageLog | null
} | null>(null)
type BuildDetailState = {
  loading: boolean
  detail: JenkinsBuildDetail | null
  error?: string
  // Whether the build was still running when its detail was loaded.
  building?: boolean
}
// Details sections the person has open, by `${fullName}#${buildNumber}`.
const openDetailKeys = new Set<string>()
const buildDetailsAtom = atom<Record<string, BuildDetailState>>({})

// Live log and stage refresh run outside render. Neither sends requests while the panel is hidden.
let panelVisible: ReadonlyAtom<boolean> | null = null
let activeFollower: LogFollower | null = null
let stageTimer: ReturnType<typeof setTimeout> | null = null
let stageInFlight = false
let stageJob = ''
const STAGE_REFRESH_MS = 5000

function isVisible(): boolean {
  return panelVisible ? Boolean(read(panelVisible)) : true
}

let activeSignal: AbortSignal | null = null

function isAborted(): boolean {
  return Boolean(activeSignal?.aborted)
}

function statusTone(status: JenkinsJobStatus | string | null | undefined): Tone {
  const s = String(status ?? '').toLowerCase()
  if (s === 'building') return 'accent'
  if (s === 'success') return 'success'
  if (s === 'failed' || s === 'failure') return 'danger'
  if (s === 'unstable') return 'warning'
  return 'neutral'
}

function statusLabel(status: JenkinsJobStatus | string | null | undefined): string {
  const s = String(status ?? '').toLowerCase()
  if (s === 'building') return 'Building'
  if (s === 'success') return 'Success'
  if (s === 'failed' || s === 'failure') return 'Failed'
  if (s === 'unstable') return 'Unstable'
  if (s === 'aborted') return 'Aborted'
  if (s === 'disabled') return 'Disabled'
  if (s === 'not_built') return 'Not Built'
  return s ? s.toUpperCase() : 'Unknown'
}

function formatDuration(ms: number | undefined): string {
  if (!ms || ms <= 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

function formatRelativeTime(ts: number | undefined): string {
  if (!ts || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return 'just now'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  return `${day}d ago`
}

function buildProgressPercent(build: JenkinsBuildSummary | null | undefined): number {
  if (!build || !build.building || !build.estimatedDuration || build.estimatedDuration <= 0) {
    return 0
  }
  const elapsed = Math.max(0, Date.now() - build.timestamp)
  return Math.min(95, Math.max(5, Math.round((elapsed / build.estimatedDuration) * 100)))
}

function populateSettingsForm(data: JenkinsDashboardData | null): void {
  const cfg = data?.config
  set(configUrlAtom, cfg?.jenkinsUrl ?? '')
  set(configUserAtom, cfg?.username ?? '')
  set(configTokenAtom, '')
  set(configPollAtom, String(cfg?.pollIntervalSec ?? 30))
  set(configViewAtom, cfg?.viewName ?? '')
}

async function loadDashboard(force = false): Promise<void> {
  if (isAborted()) return
  set(loadingAtom, true)
  try {
    const prevData = read(dashboardAtom)
    const data = await plugin.request('jenkins.dashboard', { force })
    if (isAborted()) return
    set(dashboardAtom, data)
    if (data.needsSetup && prevData === null) {
      populateSettingsForm(data)
    }
  } catch (err) {
    if (isAborted()) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load Jenkins',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted()) {
      set(loadingAtom, false)
    }
  }
}

function isVersionParamName(name: string): boolean {
  const n = name.trim()
  return /^(.*[_-])?(version|ver|tag|release)$/i.test(n) || /version/i.test(n)
}

function incrementVersion(version: string): string {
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

// Keeps the details of finished builds. Running builds reload when their Details section is open.
function pruneBuildDetails(fullName: string, detail: JenkinsJobDetail): void {
  const prefix = `${fullName}#`
  const finished = new Set(detail.builds.filter((b) => !b.building).map((b) => `${prefix}${b.number}`))
  const kept: Record<string, BuildDetailState> = {}
  for (const [key, st] of Object.entries(read(buildDetailsAtom))) {
    if (finished.has(key) && st.detail && st.building === false) kept[key] = st
  }
  set(buildDetailsAtom, kept)
  for (const key of openDetailKeys) {
    if (!key.startsWith(prefix) || key in kept) continue
    const number = Number(key.slice(prefix.length))
    const build = detail.builds.find((b) => b.number === number)
    if (build) void loadBuildDetail(fullName, number, build.building)
  }
}

async function openJobDetail(job: JenkinsJob): Promise<void> {
  const sameJob = read(selectedJobAtom)?.fullName === job.fullName
  set(selectedJobAtom, job)
  closeLiveLog()
  stopStageRefresh()
  set(stagesAtom, null)
  closeStageLog()
  if (!sameJob) {
    set(buildDetailsAtom, {})
    openDetailKeys.clear()
  }
  detailGen += 1
  const gen = detailGen
  set(showParamsFormAtom, false)
  set(detailLoadingAtom, true)
  void loadStages(job.fullName)
  try {
    const detail = await plugin.request('jenkins.jobDetail', { fullName: job.fullName })
    // A reply for a job the person has already left is dropped.
    if (isAborted() || gen !== detailGen) return
    set(jobDetailAtom, detail)
    pruneBuildDetails(job.fullName, detail)

    const initialParams: Record<string, string | boolean> = {}
    for (const p of detail.parameters) {
      if (p.type.includes('Boolean')) {
        initialParams[p.name] = Boolean(p.defaultValue)
      } else if (
        !p.type.includes('Choice') &&
        !p.type.includes('Password') &&
        isVersionParamName(p.name)
      ) {
        let prevVal: string | undefined
        for (const b of detail.builds) {
          const val = b.parameters?.[p.name]
          if (typeof val === 'string' && val.trim().length > 0) {
            prevVal = val.trim()
            break
          }
        }
        if (!prevVal && p.defaultValue !== undefined) {
          prevVal = String(p.defaultValue).trim()
        }
        initialParams[p.name] = prevVal ? incrementVersion(prevVal) : ''
      } else if (p.defaultValue !== undefined) {
        initialParams[p.name] = String(p.defaultValue)
      } else if (p.choices && p.choices.length > 0) {
        initialParams[p.name] = p.choices[0] ?? ''
      } else {
        initialParams[p.name] = ''
      }
    }
    set(paramValuesAtom, initialParams)
  } catch (err) {
    if (isAborted() || gen !== detailGen) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load job details',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted() && gen === detailGen) {
      set(detailLoadingAtom, false)
    }
  }
}

function closeLiveLog(): void {
  activeFollower?.close()
  activeFollower = null
  set(consoleLogAtom, null)
  set(consoleLoadingAtom, false)
}

function closeStageLog(): void {
  stageLogController?.abort()
  stageLogController = null
  set(stageLogAtom, null)
}

// Leaves a job: closes its log, stage view and build details. Replies still in flight are dropped.
function leaveJobDetail(): void {
  detailGen += 1
  set(selectedJobAtom, null)
  set(jobDetailAtom, null)
  closeLiveLog()
  stopStageRefresh()
  set(stagesAtom, null)
  closeStageLog()
  set(buildDetailsAtom, {})
  openDetailKeys.clear()
}

// Log search: the input is immediate, the filter waits until typing pauses.
function resetLogSearch(): void {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = null
  set(logSearchAtom, '')
}

function setLogSearch(value: string): void {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    set(logSearchAtom, value)
  }, SEARCH_DEBOUNCE_MS)
}

// Opens a build's console log and follows it while it runs (see logFollow.ts).
function openConsoleLog(fullName: string, buildNumber: number): void {
  closeLiveLog()
  resetLogSearch()
  set(logOpensAtom, read(logOpensAtom) + 1)
  const follower: LogFollower = new LogFollower({
    fetchChunk: async (start, signal): Promise<LogChunk> => {
      const res = await plugin.request(
        'jenkins.consoleLog',
        start === undefined ? { fullName, buildNumber } : { fullName, buildNumber, start },
        { signal, timeoutMs: 20000 }
      )
      // A worker error is a failed poll: keep the text, back off, retry.
      if (res.error) throw new Error(res.error)
      return res
    },
    isVisible,
    onChange: (view) => {
      if (activeFollower !== follower) return
      set(consoleLogAtom, {
        fullName,
        buildNumber: view.buildNumber || buildNumber,
        text: view.text,
        hasMore: false,
        textSize: 0,
        building: view.building,
        result: view.result,
        cut: view.cut,
        skipped: view.skipped,
        ...(view.error ? { error: view.error } : {})
      })
      set(consoleLoadingAtom, view.loading)
    }
  })
  activeFollower = follower
  set(consoleLogAtom, { fullName, buildNumber, text: '', hasMore: false, textSize: 0, building: true, result: null })
  set(consoleLoadingAtom, true)
  follower.start()
}

// Called from render. Reading the visible atom here makes the panel re-render when it is shown
// again, so a paused log continues. Only schedules, never sets atoms.
function resumeLiveLog(): void {
  if (panelVisible) read(panelVisible)
  activeFollower?.resumeIfVisible()
}

function stopStageRefresh(): void {
  if (stageTimer !== null) clearTimeout(stageTimer)
  stageTimer = null
  stageJob = ''
  stageErrors = 0
}

// True while something runs: the latest stage run, a failed refresh (retried), or the job itself
// (building or queued, as the job detail says).
function stagesRunning(result: JenkinsStageRuns | null | undefined): boolean {
  if (!result || result.unavailable) return false
  if (result.error) return true
  const latest = result.runs[0]?.status
  if (latest === 'IN_PROGRESS' || latest === 'PAUSED_PENDING_INPUT') return true
  return jobBusy()
}

function jobBusy(): boolean {
  const job = read(jobDetailAtom)?.job
  return Boolean(job && (job.building || job.inQueue))
}

function scheduleStages(fullName: string, ms: number): void {
  if (stageTimer !== null) clearTimeout(stageTimer)
  stageTimer = setTimeout(() => {
    stageTimer = null
    if (!isVisible()) return
    void loadStages(fullName)
  }, ms)
}

// A build was queued after the job was opened: reload the job flags, so the stage loop sees it.
async function refreshJobFlags(fullName: string, gen: number): Promise<void> {
  try {
    const detail = await plugin.request('jenkins.jobDetail', { fullName })
    if (isAborted() || gen !== detailGen || detail.error) return
    set(jobDetailAtom, detail)
  } catch {
    // The stage loop keeps its state; the next refresh tries again.
  }
}

async function loadStages(fullName: string): Promise<void> {
  stageJob = fullName
  const gen = detailGen
  stageInFlight = true
  set(stagesLoadingAtom, true)
  try {
    const raw = await plugin.request('jenkins.stages', { fullName }).catch(
      (err: unknown): JenkinsStageRuns => ({
        fullName,
        runs: [],
        error: err instanceof Error ? err.message : String(err)
      })
    )
    if (isAborted() || stageJob !== fullName || gen !== detailGen) return
    const prev = read(stagesAtom)
    // A failed refresh keeps the stages already shown and adds the message.
    const keep = raw.error && prev && prev.fullName === fullName && prev.result.runs.length > 0 ? prev.result : null
    set(stagesAtom, { fullName, result: keep ? { ...keep, error: raw.error } : raw })
    if (raw.unavailable) return
    if (raw.error) {
      stageErrors += 1
      scheduleStages(fullName, Math.min(STAGE_REFRESH_MS * 2 ** stageErrors, STAGE_MAX_DELAY_MS))
      return
    }
    stageErrors = 0
    const latest = raw.runs[0]?.status
    const latestRunning = latest === 'IN_PROGRESS' || latest === 'PAUSED_PENDING_INPUT'
    if (!latestRunning && jobBusy()) void refreshJobFlags(fullName, gen)
    if (latestRunning || jobBusy()) scheduleStages(fullName, STAGE_REFRESH_MS)
  } finally {
    if (stageJob === fullName) {
      stageInFlight = false
      set(stagesLoadingAtom, false)
    }
  }
}

// Called from render. Subscribes to visibility first, so a paused loop restarts when the panel shows.
function resumeStages(): void {
  if (panelVisible) read(panelVisible)
  const current = read(stagesAtom)
  if (!current || stageInFlight || stageTimer !== null || current.result.unavailable) return
  if (!isVisible() || !stagesRunning(current.result)) return
  scheduleStages(current.fullName, 0)
}

async function openStageLog(fullName: string, buildNumber: number, stageId: string, stageName: string): Promise<void> {
  stageLogController?.abort()
  const controller = new AbortController()
  stageLogController = controller
  set(stageLogAtom, { fullName, buildNumber, stageName, log: null })
  // Only the reply for the stage still open is shown; a late one for another stage is dropped.
  const current = () => stageLogController === controller && !isAborted()
  try {
    const log = await plugin.request(
      'jenkins.stageLog',
      { fullName, buildNumber, stageId },
      { signal: controller.signal, timeoutMs: 25000 }
    )
    if (!current()) return
    set(stageLogAtom, { fullName, buildNumber, stageName, log })
  } catch (err) {
    if (!current()) return
    set(stageLogAtom, {
      fullName,
      buildNumber,
      stageName,
      log: {
        fullName,
        buildNumber,
        stageId,
        nodes: [],
        nodesHidden: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    })
  }
}

async function loadBuildDetail(fullName: string, buildNumber: number, building: boolean): Promise<void> {
  const key = `${fullName}#${buildNumber}`
  const gen = detailGen
  const prev = read(buildDetailsAtom)[key]
  if (prev?.loading || prev?.detail) return
  set(buildDetailsAtom, { ...read(buildDetailsAtom), [key]: { loading: true, detail: null, building } })
  try {
    const detail = await plugin.request('jenkins.buildDetail', { fullName, buildNumber })
    if (isAborted() || gen !== detailGen) return
    set(buildDetailsAtom, { ...read(buildDetailsAtom), [key]: { loading: false, detail, building } })
  } catch (err) {
    if (isAborted() || gen !== detailGen) return
    set(buildDetailsAtom, {
      ...read(buildDetailsAtom),
      [key]: { loading: false, detail: null, building, error: err instanceof Error ? err.message : String(err) }
    })
  }
}

// Offers the loaded log text through the host save dialog. Needs a press (this is called from onPress).
async function saveLog(fullName: string, buildNumber: number, text: string): Promise<void> {
  if (!host.has('files.saveAs')) return
  try {
    const res = await host.call('files.saveAs', {
      suggestedName: `${fullName.replace(/\//g, '-')}-${buildNumber}.log`,
      mimeType: 'text/plain',
      data: text
    })
    if (res.status === 'saved') {
      set(feedbackAtom, { tone: 'success', title: 'Log saved', message: `${fullName} #${buildNumber}` })
    }
  } catch (err) {
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Could not save log',
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

async function handleSaveConfig(): Promise<void> {
  const jenkinsUrl = read(configUrlAtom).trim()
  const username = read(configUserAtom).trim()
  const apiToken = read(configTokenAtom).trim()
  const pollIntervalSec = parseInt(read(configPollAtom).trim(), 10) || 30
  const viewName = read(configViewAtom).trim()

  set(busyActionAtom, 'saveConfig')
  try {
    const res = await plugin.request('jenkins.saveConfig', {
      jenkinsUrl,
      username,
      ...(apiToken ? { apiToken } : {}),
      pollIntervalSec,
      viewName
    })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Connection Failed',
        message: res.error ?? 'Could not connect to Jenkins.'
      })
      return
    }
    if (res.dashboard) {
      set(dashboardAtom, res.dashboard)
    }
    set(showSettingsAtom, false)
    set(feedbackAtom, {
      tone: 'success',
      title: 'Connected to Jenkins',
      message: `Authenticated as ${res.userDisplayName ?? username}.`
    })
  } catch (err) {
    if (!isAborted()) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Error',
        message: err instanceof Error ? err.message : String(err)
      })
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleClearConfig(): Promise<void> {
  set(busyActionAtom, 'clearConfig')
  try {
    const res = await plugin.request('jenkins.clearConfig', {})
    if (isAborted()) return
    set(dashboardAtom, res.dashboard)
    leaveJobDetail()
    set(showSettingsAtom, false)
    populateSettingsForm(res.dashboard)
    set(feedbackAtom, {
      tone: 'neutral',
      title: 'Disconnected',
      message: 'Jenkins credentials cleared.'
    })
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleTriggerBuild(
  fullName: string,
  parameters?: Record<string, string | boolean>
): Promise<void> {
  set(busyActionAtom, `trigger:${fullName}`)
  try {
    const res = await plugin.request('jenkins.triggerBuild', {
      fullName,
      ...(parameters ? { parameters } : {})
    })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Trigger Failed',
        message: res.error ?? 'Could not trigger build.'
      })
      return
    }
    set(showParamsFormAtom, false)
    set(feedbackAtom, {
      tone: 'success',
      title: 'Build Triggered',
      message: `${fullName} added to build queue.`
    })
    const currentJob = read(selectedJobAtom)
    if (currentJob && currentJob.fullName === fullName) {
      setTimeout(() => {
        if (!isAborted()) void openJobDetail(currentJob)
      }, 1500)
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleStopBuild(fullName: string, buildNumber: number): Promise<void> {
  set(busyActionAtom, `stop:${fullName}:${buildNumber}`)
  try {
    const res = await plugin.request('jenkins.stopBuild', { fullName, buildNumber })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Stop Failed',
        message: res.error ?? 'Could not stop build.'
      })
      return
    }
    set(feedbackAtom, {
      tone: 'warning',
      title: 'Stop Requested',
      message: `Requested stop for ${fullName} #${buildNumber}.`
    })
    const currentJob = read(selectedJobAtom)
    if (currentJob && currentJob.fullName === fullName) {
      setTimeout(() => {
        if (!isAborted()) void openJobDetail(currentJob)
      }, 1000)
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleCancelQueue(id: number, jobName: string): Promise<void> {
  set(busyActionAtom, `cancelQueue:${id}`)
  try {
    const res = await plugin.request('jenkins.cancelQueue', { id })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Cancel Failed',
        message: res.error ?? 'Could not cancel queue item.'
      })
      return
    }
    set(feedbackAtom, {
      tone: 'neutral',
      title: 'Queue Cancelled',
      message: `Removed ${jobName} from queue.`
    })
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleToggleFavorite(fullName: string): Promise<void> {
  if (isAborted() || read(favoritePendingAtom)) return
  const errorTitle = 'Failed to update favorite'
  set(favoritePendingAtom, true)
  try {
    const res = await plugin.request('jenkins.toggleFavorite', { fullName })
    if (isAborted()) return
    if (!res.ok) throw new Error('The favorite was not saved. Please try again.')
    set(favoritesAtom, new Set(res.favorites))
    if (read(feedbackAtom)?.title === errorTitle) set(feedbackAtom, null)
  } catch (err) {
    if (!isAborted()) {
      set(feedbackAtom, {
        tone: 'danger',
        title: errorTitle,
        message: err instanceof Error ? err.message : String(err)
      })
    }
  } finally {
    if (!isAborted()) set(favoritePendingAtom, false)
  }
}

function SettingsView({ data }: { data: JenkinsDashboardData | null }) {
  const url = read(configUrlAtom)
  const username = read(configUserAtom)
  const token = read(configTokenAtom)
  const pollSec = read(configPollAtom)
  const viewName = read(configViewAtom)
  const busy = read(busyActionAtom)
  const hasExistingToken = Boolean(data?.config?.hasToken)

  return (
    <Card>
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={3}>Jenkins Configuration</Heading>
          {!data?.needsSetup && (
            <Button size="xs" variant="ghost" onPress={() => set(showSettingsAtom, false)}>
              Cancel
            </Button>
          )}
        </Row>

        <Input
          label="Jenkins URL"
          placeholder="https://jenkins.example.com"
          value={url}
          onChange={(v) => set(configUrlAtom, v)}
        />

        <Input
          label="Username"
          placeholder="your-username"
          value={username}
          onChange={(v) => set(configUserAtom, v)}
        />

        <Input
          label="API Token"
          type="password"
          placeholder={
            hasExistingToken
              ? `Configured (${data?.config?.tokenPreview ?? '••••'}) — leave blank to keep`
              : 'Paste Jenkins API Token'
          }
          value={token}
          onChange={(v) => set(configTokenAtom, v)}
        />

        <Row gap="sm">
          <Box grow>
            <Input
              label="Poll Interval (sec)"
              placeholder="30"
              value={pollSec}
              onChange={(v) => set(configPollAtom, v)}
            />
          </Box>
          <Box grow>
            <Input
              label="View Filter (optional)"
              placeholder="All"
              value={viewName}
              onChange={(v) => set(configViewAtom, v)}
            />
          </Box>
        </Row>

        <Row gap="sm" justify="between">
          <Button
            variant="solid"
            tone="accent"
            disabled={busy === 'saveConfig' || !url.trim() || !username.trim()}
            onPress={() => void handleSaveConfig()}
          >
            {busy === 'saveConfig' ? 'Connecting...' : 'Save & Connect'}
          </Button>
          {hasExistingToken && (
            <Button
              variant="outline"
              tone="danger"
              size="sm"
              disabled={busy === 'clearConfig'}
              onPress={() => void handleClearConfig()}
            >
              Disconnect
            </Button>
          )}
        </Row>
      </Stack>
    </Card>
  )
}

function ParameterField({ param }: { param: JenkinsParameterDef }) {
  const values = read(paramValuesAtom)
  const current = values[param.name]
  const updateValue = (val: string | boolean) => {
    set(paramValuesAtom, { ...read(paramValuesAtom), [param.name]: val })
  }

  return (
    <Stack gap="xs">
      {param.type.includes('Boolean') ? (
        <Switch
          label={param.name}
          checked={Boolean(current)}
          onChange={(checked) => updateValue(checked)}
        />
      ) : param.choices && param.choices.length > 0 ? (
        <Select
          label={param.name}
          value={String(current ?? param.choices[0] ?? '')}
          options={param.choices.map((c) => ({ label: c, value: c }))}
          onChange={(v) => updateValue(v)}
        />
      ) : param.type.includes('Text') ? (
        <Textarea
          label={param.name}
          rows={3}
          value={String(current ?? '')}
          onChange={(v) => updateValue(v)}
        />
      ) : (
        <Input
          label={param.name}
          type={param.type.includes('Password') ? 'password' : 'text'}
          value={String(current ?? '')}
          onChange={(v) => updateValue(v)}
        />
      )}
      {param.description && (
        <Text size="xs" tone="secondary">
          {param.description}
        </Text>
      )}
    </Stack>
  )
}

function formatConsoleOutput(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function ConsoleLogView({
  job,
  log
}: {
  job: JenkinsJob
  log: JenkinsConsoleLog
}) {
  const loading = read(consoleLoadingAtom)
  const busy = read(busyActionAtom)
  const query = read(logSearchAtom)
  resumeLiveLog()
  const text = formatConsoleOutput(log.text)
  const search = query ? matchLogLines(text, query) : null
  const shown = splitForView(search ? search.text : text || '(No console output yet)')
  const following = log.building && !log.error
  const maxChars = (VIEW_BLOCK_CHARS * VIEW_MAX_BLOCKS).toLocaleString()

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            closeLiveLog()
            // Opened from a list's Log button: the job's detail and stages load now.
            if (read(jobDetailAtom)?.job.fullName !== job.fullName) void openJobDetail(job)
          }}
        >
          ← Back to Job
        </Button>
        <Row gap="xs" align="center">
          <Badge tone={statusTone(log.building ? 'building' : log.result)}>
            {log.building ? 'Building' : log.result ?? 'Done'}
          </Badge>
          {log.building && (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              disabled={busy === `stop:${job.fullName}:${log.buildNumber}`}
              onPress={() => void handleStopBuild(job.fullName, log.buildNumber)}
            >
              Stop
            </Button>
          )}
          <IconButton
            icon="refresh"
            label="Refresh Console Log"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void openConsoleLog(job.fullName, log.buildNumber)}
          />
          {host.has('files.saveAs') && (
            <Button
              size="xs"
              variant="outline"
              onPress={() => void saveLog(job.fullName, log.buildNumber, log.text)}
            >
              Save log
            </Button>
          )}
        </Row>
      </Row>

      <Row justify="between" align="center">
        <Text size="sm" weight="semibold">
          {job.fullName} #{log.buildNumber}
        </Text>
        {loading && <Spinner size="sm" label="Loading console log" />}
        {following && !loading && <Text size="xs" muted>Live · updates every 3 s</Text>}
      </Row>

      {log.error && (
        <Callout tone="danger" title={following ? 'Live updates paused' : 'Console Log Error'}>
          {following ? `${log.error} Retrying automatically.` : log.error}
        </Callout>
      )}

      {log.cut && (
        <Text size="xs" muted>
          Showing the end of the output. Earlier lines are not loaded.
        </Text>
      )}
      {log.skipped && (
        <Text size="xs" muted>
          Some output between two updates was not loaded: the log grew faster than one update could carry.
        </Text>
      )}

      <Input
        label="Search log"
        labelHidden={true}
        placeholder="Search log"
        type="search"
        key={`${job.fullName}#${log.buildNumber}#${read(logOpensAtom)}`}
        defaultValue={query}
        onChange={(v) => setLogSearch(v)}
      />
      {search && (
        <Text size="xs" muted>
          {search.matches === 0
            ? 'No matching lines'
            : `${search.matches} matching ${search.matches === 1 ? 'line' : 'lines'}`}
        </Text>
      )}
      {shown.cut && (
        <Text size="xs" muted>
          Showing the last {maxChars} characters. Save log keeps all loaded text.
        </Text>
      )}

      {shown.blocks.map((block, i) => (
        <Box key={i} border={true} background="muted" radius="sm" padding="sm">
          <Code block>{block}</Code>
        </Box>
      ))}
    </Stack>
  )
}

function JobDetailView({ job }: { job: JenkinsJob }) {
  const detail = read(jobDetailAtom)
  const loading = read(detailLoadingAtom)
  const consoleLog = read(consoleLogAtom)
  const showParams = read(showParamsFormAtom)
  const busy = read(busyActionAtom)

  if (consoleLog) {
    return <ConsoleLogView job={job} log={consoleLog} />
  }
  const stageLog = read(stageLogAtom)
  if (stageLog && stageLog.fullName === job.fullName) {
    return <StageLogView state={stageLog} />
  }

  const activeJob = detail?.job ?? job
  const isFavorite = read(favoritesAtom)?.has(activeJob.fullName) ?? activeJob.isFavorite
  const parameters = detail?.parameters ?? []
  const builds = detail?.builds ?? []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => leaveJobDetail()}
        >
          ← Back
        </Button>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="ghost"
            disabled={read(favoritePendingAtom)}
            onPress={() => void handleToggleFavorite(activeJob.fullName)}
          >
            {isFavorite ? '★ Starred' : '☆ Star'}
          </Button>
          {activeJob.url && (
            <IconButton
              icon="open-external"
              label="Open in Jenkins"
              size="xs"
              variant="ghost"
              onPress={() => void shell.openExternal(activeJob.url)}
            />
          )}
          <IconButton
            icon="refresh"
            label="Refresh Job"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void openJobDetail(activeJob)}
          />
        </Row>
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Stack gap="xs">
              <Heading level={3}>{activeJob.name}</Heading>
              {activeJob.folder && (
                <Text size="xs" tone="secondary">
                  {activeJob.folder}
                </Text>
              )}
            </Stack>
            <Badge tone={statusTone(activeJob.status)}>{statusLabel(activeJob.status)}</Badge>
          </Row>

          {activeJob.buildable && (
            <Row gap="sm" align="center">
              {parameters.length === 0 ? (
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  disabled={busy === `trigger:${activeJob.fullName}`}
                  onPress={() => void handleTriggerBuild(activeJob.fullName)}
                >
                  {busy === `trigger:${activeJob.fullName}` ? 'Triggering...' : 'Build Now'}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  onPress={() => set(showParamsFormAtom, !showParams)}
                >
                  {showParams ? 'Hide Parameters' : `Build with Parameters (${parameters.length})`}
                </Button>
              )}
              {activeJob.inQueue && <Badge tone="warning">In Queue</Badge>}
            </Row>
          )}
        </Stack>
      </Card>

      {showParams && parameters.length > 0 && (
        <Card>
          <Stack gap="sm">
            <Heading level={4}>Build Parameters</Heading>
            {parameters.map((p) => (
              <ParameterField key={p.name} param={p} />
            ))}
            <Row justify="end" gap="sm">
              <Button size="xs" variant="ghost" onPress={() => set(showParamsFormAtom, false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                disabled={busy === `trigger:${activeJob.fullName}`}
                onPress={() => void handleTriggerBuild(activeJob.fullName, read(paramValuesAtom))}
              >
                {busy === `trigger:${activeJob.fullName}` ? 'Starting...' : 'Run Build'}
              </Button>
            </Row>
          </Stack>
        </Card>
      )}

      {detail?.error && (
        <Callout tone="danger" title="Error loading job">
          {detail.error}
        </Callout>
      )}

      <StagesPanel job={activeJob} />

      <Row justify="between" align="center">
        <Heading level={4}>Recent Builds</Heading>
        {loading && <Spinner size="sm" label="Loading builds" />}
      </Row>

      {!loading && builds.length === 0 ? (
        <EmptyState title="No builds yet" description="Trigger a build to see build history." />
      ) : (
        <Stack gap="xs">
          {builds.map((b) => (
            <Card key={b.number}>
              <Stack gap="xs">
                <Row justify="between" align="center">
                  <Row gap="xs" align="center" wrap>
                    <Text size="sm" weight="semibold">
                      #{b.number}
                    </Text>
                    <Badge tone={statusTone(b.building ? 'building' : b.result)}>
                      {b.building ? 'Building' : b.result ?? 'Pending'}
                    </Badge>
                    {b.version && <Badge tone="neutral">{b.version}</Badge>}
                  </Row>
                  <Row gap="xs">
                    {b.building && (
                      <Button
                        size="xs"
                        variant="outline"
                        tone="danger"
                        disabled={busy === `stop:${activeJob.fullName}:${b.number}`}
                        onPress={() => void handleStopBuild(activeJob.fullName, b.number)}
                      >
                        Stop
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => void openConsoleLog(activeJob.fullName, b.number)}
                    >
                      Console
                    </Button>
                  </Row>
                </Row>

                {b.building && b.estimatedDuration && b.estimatedDuration > 0 && (
                  <Progress label={`Build #${b.number} progress`} value={buildProgressPercent(b)} />
                )}

                <Row justify="between" align="center">
                  <Text size="xs" tone="secondary">
                    {b.cause ?? 'Triggered'}
                  </Text>
                  {b.abortedBy && (
                    <Text size="xs" tone="danger">{`Aborted by ${compactText(b.abortedBy, 60)}`}</Text>
                  )}
                  <Text size="xs" tone="secondary">
                    {b.building ? 'Running' : formatDuration(b.duration)} ·{' '}
                    {formatRelativeTime(b.timestamp)}
                  </Text>
                </Row>

                <Collapsible
                  title="Details"
                  description="Commits, parameters, artifacts"
                  onChange={(open) => {
                    const key = `${activeJob.fullName}#${b.number}`
                    if (!open) {
                      openDetailKeys.delete(key)
                      return
                    }
                    openDetailKeys.add(key)
                    void loadBuildDetail(activeJob.fullName, b.number, b.building)
                  }}
                >
                  <BuildDetailView fullName={activeJob.fullName} buildNumber={b.number} />
                </Collapsible>
              </Stack>
            </Card>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function StagesPanel({ job }: { job: JenkinsJob }) {
  const stages = read(stagesAtom)
  const loading = read(stagesLoadingAtom)
  resumeStages()
  const current = stages && stages.fullName === job.fullName ? stages.result : null
  if (!current) {
    return loading ? <Spinner label="Loading stages" /> : null
  }
  // No stage view on this job (404): hide the section without an error.
  if (current.unavailable) return null
  if (current.runs.length === 0) {
    return current.error ? (
      <Text size="xs" tone="danger">{`Stage view unavailable: ${current.error}`}</Text>
    ) : (
      <Text size="xs" muted>No pipeline runs yet.</Text>
    )
  }

  return (
    <Stack gap="xs">
      <Heading level={3}>{`Stages · last ${current.runs.length} ${current.runs.length === 1 ? 'build' : 'builds'}`}</Heading>
      {current.error && (
        <Text size="xs" tone="danger">{`Refresh failed, showing the last result: ${current.error}`}</Text>
      )}
      {current.runs.map((run, i) => {
        const runInfo = stageStatusInfo(run.status)
        return (
          <Collapsible
            key={run.buildNumber}
            title={`#${run.buildNumber} ${runInfo.glyph} ${runInfo.label}`}
            description={`${formatDuration(run.durationMillis)}${run.name ? ` · ${run.name}` : ''}`}
            defaultOpen={i === 0}
          >
            <Stack gap="xs">
              {run.stages.length === 0 && <Text size="xs" muted>No stages reported.</Text>}
              {run.stages.map((stage, j) => {
                const info = stageStatusInfo(stage.status)
                return (
                  <Row key={`${stage.id}-${j}`} justify="between" align="center" gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      onPress={() => void openStageLog(job.fullName, run.buildNumber, stage.id, stage.name)}
                    >
                      {stage.name || 'Unnamed stage'}
                    </Button>
                    <Text size="xs" muted>{`${info.glyph} ${info.label} · ${formatDuration(stage.durationMillis)}`}</Text>
                  </Row>
                )
              })}
            </Stack>
          </Collapsible>
        )
      })}
    </Stack>
  )
}

function StageLogView({
  state
}: {
  state: { fullName: string; buildNumber: number; stageName: string; log: JenkinsStageLog | null }
}) {
  const log = state.log
  const moreAvailable = Boolean(log && (log.nodesHidden > 0 || log.nodes.some((n) => n.hasMore)))
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Button size="xs" variant="ghost" onPress={() => closeStageLog()}>
          ← Back to Job
        </Button>
        <Text size="xs" muted>{`#${state.buildNumber}`}</Text>
      </Row>
      <Heading level={3}>{state.stageName || 'Stage'}</Heading>

      {!log && <Spinner label="Loading stage log" />}
      {log?.error && (
        <Callout tone="danger" title="Stage log error">
          {log.error}
        </Callout>
      )}
      {log && !log.error && log.nodes.length === 0 && (
        <EmptyState title="No output" description="This stage has no steps with output." />
      )}

      {log?.nodes.map((node) => {
        const info = stageStatusInfo(node.status)
        const blocks = splitForView(formatConsoleOutput(node.text) || '(no output)')
        return (
          <Stack key={node.id} gap="xs">
            <Row justify="between" align="center" gap="xs" wrap>
              <Text size="xs" weight="semibold">{node.name || `Step ${node.id}`}</Text>
              <Badge tone={info.tone}>{`${info.glyph} ${info.label}`}</Badge>
            </Row>
            {node.error && <Text size="xs" tone="danger">{node.error}</Text>}
            {blocks.blocks.map((block, i) => (
              <Box key={i} border={true} background="muted" radius="sm" padding="sm">
                <Code block>{block}</Code>
              </Box>
            ))}
            {node.hasMore && <Text size="xs" muted>This output is cut at about 10 KB.</Text>}
          </Stack>
        )
      })}
      {log && log.nodesHidden > 0 && (
        <Text size="xs" muted>{`${log.nodesHidden} more steps not read here. The full build log has all of them.`}</Text>
      )}

      {moreAvailable && (
        <Button
          size="xs"
          variant="outline"
          onPress={() => {
            closeStageLog()
            void openConsoleLog(state.fullName, state.buildNumber)
          }}
        >
          Open full build log
        </Button>
      )}
    </Stack>
  )
}

function BuildDetailView({ fullName, buildNumber }: { fullName: string; buildNumber: number }) {
  const state = read(buildDetailsAtom)[`${fullName}#${buildNumber}`]
  if (!state || state.loading) return <Spinner label="Loading build details" />
  if (state.error) {
    return (
      <Callout tone="danger" title="Build details unavailable">
        {state.error}
      </Callout>
    )
  }
  const d = state.detail
  if (!d) return null

  return (
    <Stack gap="sm">
      {d.error && (
        <Callout tone="danger" title="Build details unavailable">
          {d.error}
        </Callout>
      )}

      <Stack gap="xs">
        <Text size="xs" weight="semibold">Commits</Text>
        {d.commits.length === 0 && <Text size="xs" muted>No commits recorded.</Text>}
        {d.commits.map((c, i) => (
          <Stack key={`${c.id}-${i}`} gap="xs">
            <Text size="xs" truncate>{`${c.id} ${c.message || '(no message)'}`}</Text>
            <Text size="xs" muted>{c.author || 'Unknown author'}</Text>
          </Stack>
        ))}
        {d.commitsHidden > 0 && <Text size="xs" muted>{`${d.commitsHidden} more commits not shown.`}</Text>}
      </Stack>

      <Stack gap="xs">
        <Text size="xs" weight="semibold">Parameters</Text>
        {d.parameters.length === 0 && <Text size="xs" muted>No parameters.</Text>}
        {d.parameters.map((p, i) => (
          <Row key={`${p.name}-${i}`} gap="xs" wrap>
            <Text size="xs" weight="semibold">{p.name}</Text>
            <Text size="xs" muted={p.hidden}>{p.hidden ? 'hidden' : (p.value ?? '')}</Text>
          </Row>
        ))}
        {d.parametersHidden > 0 && <Text size="xs" muted>{`${d.parametersHidden} more parameters not shown.`}</Text>}
      </Stack>

      <Stack gap="xs">
        <Text size="xs" weight="semibold">Artifacts</Text>
        {d.artifacts.length === 0 && <Text size="xs" muted>No artifacts.</Text>}
        {d.artifacts.map((a) => (
          <Link key={a.href} href={a.href}>
            {a.name}
          </Link>
        ))}
        {d.artifactsHidden > 0 && <Text size="xs" muted>{`${d.artifactsHidden} more artifacts not shown.`}</Text>}
      </Stack>
    </Stack>
  )
}

function JobCard({ job }: { job: JenkinsJob }) {
  const last = job.lastBuild
  return (
    <Box border={true} background="card" radius="md" padding="sm" gap="xs">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="ghost"
              disabled={read(favoritePendingAtom)}
              onPress={() => void handleToggleFavorite(job.fullName)}
            >
              {job.isFavorite ? '★' : '☆'}
            </Button>
            <Button size="xs" variant="ghost" onPress={() => void openJobDetail(job)}>
              {job.name}
            </Button>
          </Row>
          <Row gap="xs" align="center">
            {job.inQueue && <Badge tone="warning">Queued</Badge>}
            <Badge tone={statusTone(job.status)}>{statusLabel(job.status)}</Badge>
          </Row>
        </Row>

        {job.folder && (
          <Text size="xs" tone="secondary">
            {job.folder}
          </Text>
        )}

        {job.building && last?.estimatedDuration && last.estimatedDuration > 0 && (
          <Progress label={`${job.name} progress`} value={buildProgressPercent(last)} />
        )}

        <Row justify="between" align="center">
          <Text size="xs" tone="secondary">
            {last
              ? `#${last.number}${last.version ? ` · ${last.version}` : ''} · ${last.building ? 'Running' : formatDuration(last.duration)} · ${formatRelativeTime(last.timestamp)}`
              : 'No builds yet'}
          </Text>
          <Row gap="xs">
            {last && (
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  set(selectedJobAtom, job)
                  void openConsoleLog(job.fullName, last.number)
                }}
              >
                Log
              </Button>
            )}
            <Button size="xs" variant="outline" onPress={() => void openJobDetail(job)}>
              Open
            </Button>
          </Row>
        </Row>
      </Stack>
    </Box>
  )
}

function splitJobName(fullName: string): { shortName: string; folder: string } {
  const idx = fullName.lastIndexOf('/')
  if (idx <= 0) return { shortName: fullName, folder: '' }
  return {
    folder: fullName.slice(0, idx),
    shortName: fullName.slice(idx + 1)
  }
}

function compactText(text: string, maxLen = 34): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1)}…`
}

function QueueList({ queue }: { queue: JenkinsQueueItem[] }) {
  const busy = read(busyActionAtom)

  if (queue.length === 0) {
    return (
      <EmptyState
        title="Build Queue Empty"
        description="No builds are currently waiting for an executor."
      />
    )
  }

  return (
    <Stack gap="xs">
      {queue.map((item) => {
        const { shortName, folder } = splitJobName(item.jobName)
        return (
          <Box key={item.id} border={true} background="card" radius="md" padding="sm">
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs" wrap>
                <Row gap="xs" align="center" wrap>
                  <Badge tone="accent">
                    {item.buildNumber ? `#${item.buildNumber}` : `Q#${item.id}`}
                  </Badge>
                  <Text size="sm" weight="semibold">
                    {compactText(shortName, 32)}
                  </Text>
                </Row>
                <Row gap="xs" align="center">
                  {item.stuck && <Badge tone="danger">Stuck</Badge>}
                  {item.blocked && <Badge tone="warning">Blocked</Badge>}
                  <Button
                    size="xs"
                    variant="outline"
                    tone="danger"
                    disabled={busy === `cancelQueue:${item.id}`}
                    onPress={() => void handleCancelQueue(item.id, item.jobName)}
                  >
                    Cancel
                  </Button>
                </Row>
              </Row>
              {folder && (
                <Text size="xs" tone="secondary">
                  {folder}
                </Text>
              )}
              <Text size="xs" tone="secondary">
                {item.why || 'Waiting for available executor'}
              </Text>
              <Text size="xs" tone="secondary">
                {item.inQueueSince > 0
                  ? `Queue #${item.id} · Queued ${formatRelativeTime(item.inQueueSince)}`
                  : `Queue #${item.id}`}
              </Text>
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

type FolderSummary = {
  fullPath: string
  name: string
  total: number
  building: number
  failed: number
  success: number
}

function getFolderViewData(
  jobs: JenkinsJob[],
  currentFolder: string
): { folders: FolderSummary[]; directJobs: JenkinsJob[] } {
  const folderMap = new Map<string, FolderSummary>()
  const directJobs: JenkinsJob[] = []
  const prefix = currentFolder ? `${currentFolder}/` : ''

  for (const job of jobs) {
    const jobFolder = job.folder ?? ''
    if (jobFolder === currentFolder) {
      directJobs.push(job)
      continue
    }
    if (currentFolder && !jobFolder.startsWith(prefix)) {
      continue
    }
    const rest = currentFolder ? jobFolder.slice(prefix.length) : jobFolder
    const nextSegment = rest.split('/')[0]
    if (!nextSegment) continue
    const childPath = currentFolder ? `${currentFolder}/${nextSegment}` : nextSegment

    let entry = folderMap.get(childPath)
    if (!entry) {
      entry = {
        fullPath: childPath,
        name: nextSegment,
        total: 0,
        building: 0,
        failed: 0,
        success: 0
      }
      folderMap.set(childPath, entry)
    }
    entry.total += 1
    if (job.status === 'building') entry.building += 1
    else if (job.status === 'failed' || job.status === 'unstable') entry.failed += 1
    else if (job.status === 'success') entry.success += 1
  }

  const folders = Array.from(folderMap.values()).sort((a, b) => {
    if (a.building !== b.building) return b.building - a.building
    if (a.failed !== b.failed) return b.failed - a.failed
    return a.name.localeCompare(b.name)
  })

  return { folders, directJobs }
}

function FolderCard({ folder }: { folder: FolderSummary }) {
  return (
    <Box border={true} background="card" radius="md" padding="sm">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(currentFolderAtom, folder.fullPath)
            set(visibleLimitAtom, 40)
          }}
        >
          {`📁 ${folder.name}`}
        </Button>
        <Row gap="xs" align="center">
          {folder.building > 0 && <Badge tone="accent">{`⚡${folder.building}`}</Badge>}
          {folder.failed > 0 && <Badge tone="danger">{`✕${folder.failed}`}</Badge>}
          <Badge tone="neutral">{`${folder.total} jobs`}</Badge>
          <Button
            size="xs"
            variant="outline"
            onPress={() => {
              set(currentFolderAtom, folder.fullPath)
              set(visibleLimitAtom, 40)
            }}
          >
            Open
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

export function setup(ctx: PanelContext): void {
  activeSignal = ctx.signal
  panelVisible = ctx.visible
  set(showSettingsAtom, false)
  ctx.subscriptions.push(
    {
      dispose: () => {
        closeLiveLog()
        closeStageLog()
        stopStageRefresh()
      }
    },
    plugin.on('jenkins.refreshed', (data) => {
      if (isAborted()) return
      const prevData = read(dashboardAtom)
      set(dashboardAtom, data)
      set(loadingAtom, false)
      if (data.needsSetup && prevData === null) {
        populateSettingsForm(data)
      }
    })
  )
  void loadDashboard(false)
}

export default function Panel() {
  const data = read(dashboardAtom)
  const loading = read(loadingAtom)
  const mainTab = read(mainTabAtom)
  const statusFilter = read(statusFilterAtom)
  const currentFolder = read(currentFolderAtom)
  const search = read(searchAtom)
  const showSettings = read(showSettingsAtom)
  const selectedJob = read(selectedJobAtom)
  const feedback = read(feedbackAtom)

  const jobs = read(jobsAtom)
  const queue = data?.queue ?? []
  const activeBuilds = data?.activeBuilds ?? []
  const counts = data?.counts ?? {
    building: 0,
    failed: 0,
    unstable: 0,
    success: 0,
    total: 0,
    queue: 0
  }

  const query = search.trim().toLowerCase()
  const scopedJobs = currentFolder
    ? jobs.filter(
        (j) => j.folder === currentFolder || (j.folder ?? '').startsWith(`${currentFolder}/`)
      )
    : jobs

  const filteredJobs = scopedJobs.filter((job) => {
    if (statusFilter === 'building' && job.status !== 'building') return false
    if (statusFilter === 'failed' && job.status !== 'failed' && job.status !== 'unstable') {
      return false
    }
    if (statusFilter === 'success' && job.status !== 'success') return false
    if (statusFilter === 'favorites' && !job.isFavorite) return false
    if (query && !job.fullName.toLowerCase().includes(query)) return false
    return true
  })

  const isBrowsingFolders = statusFilter === 'all' && !query
  const folderView = isBrowsingFolders ? getFolderViewData(jobs, currentFolder) : null
  const parentFolder = currentFolder.includes('/')
    ? currentFolder.slice(0, currentFolder.lastIndexOf('/'))
    : ''

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Box width={22} height={22} shrink={false}>
            <Image src="assets/jenkins-logo.png" alt="Jenkins" size="full" fit="contain" rounded />
          </Box>
          <Heading level={2}>Jenkins</Heading>
          {data && !data.needsSetup && (
            <Badge tone={data.executors.busy > 0 ? 'accent' : 'neutral'}>
              {data.executors.busy}/{data.executors.total} exec
            </Badge>
          )}
          {data?.fromCache && <Badge tone="warning">Cached</Badge>}
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon="settings"
            label="Jenkins Settings"
            size="xs"
            variant="ghost"
            onPress={() => {
              populateSettingsForm(data)
              set(showSettingsAtom, !showSettings)
            }}
          />
          <IconButton
            icon="refresh"
            label="Refresh Jenkins"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void loadDashboard(true)}
          />
        </Row>
      </Row>

      {feedback && (
        <Callout tone={feedback.tone} title={feedback.title}>
          <Row justify="between" align="center">
            <Text size="sm">{feedback.message}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(feedbackAtom, null)}>
              Dismiss
            </Button>
          </Row>
        </Callout>
      )}

      {data?.error && !showSettings && (
        <Callout tone="warning" title="Sync Warning">
          {data.error}
        </Callout>
      )}

      {showSettings || data?.needsSetup ? (
        <SettingsView data={data} />
      ) : selectedJob ? (
        <JobDetailView job={selectedJob} />
      ) : loading && !data ? (
        <Box padding="lg">
          <Row justify="center">
            <Spinner label="Loading Jenkins" />
          </Row>
        </Box>
      ) : (
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Badge tone={counts.building > 0 ? 'accent' : 'neutral'}>
              ⚡ {counts.building} Building
            </Badge>
            <Badge tone={counts.failed > 0 ? 'danger' : 'neutral'}>
              ✕ {counts.failed} Failed
            </Badge>
            <Badge tone={counts.unstable > 0 ? 'warning' : 'neutral'}>
              ⚠ {counts.unstable} Unstable
            </Badge>
            <Badge tone="success">✓ {counts.success} Pass</Badge>
          </Row>

          <Tabs
            label="Jenkins Section"
            value={mainTab}
            onChange={(v) => set(mainTabAtom, v as MainTab)}
          >
            <Tab value="builds" label={`Builds (${activeBuilds.length})`}>
              {mainTab === 'builds' ? (
                <BuildsHistoryView activeBuilds={activeBuilds} jobs={jobs} recentBuilds={data?.recentBuilds} />
              ) : null}
            </Tab>
            <Tab value="queue" label={`Queue (${counts.queue})`}>
              {mainTab === 'queue' ? <QueueList queue={queue} /> : null}
            </Tab>
            <Tab value="jobs" label={`Jobs (${counts.total})`}>
              {mainTab === 'jobs' ? (
                <Stack gap="sm">
                  <Input
                    label="Search jobs"
                    labelHidden
                    type="search"
                    placeholder={
                      currentFolder ? `Search in ${currentFolder}...` : 'Search jobs or folders...'
                    }
                    value={search}
                    onChange={(v) => {
                      set(searchAtom, v)
                      set(visibleLimitAtom, 40)
                    }}
                  />

                  {currentFolder && (
                    <Row justify="between" align="center">
                      <Row gap="xs" align="center">
                        <Button
                          size="xs"
                          variant="ghost"
                          onPress={() => {
                            set(currentFolderAtom, parentFolder)
                            set(visibleLimitAtom, 40)
                          }}
                        >
                          ← Up
                        </Button>
                        <Text size="xs" weight="semibold">
                          {`📁 ${currentFolder}`}
                        </Text>
                      </Row>
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          set(currentFolderAtom, '')
                          set(visibleLimitAtom, 40)
                        }}
                      >
                        Root
                      </Button>
                    </Row>
                  )}

                  <Tabs
                    label="Status Filter"
                    value={statusFilter}
                    onChange={(v) => {
                      set(statusFilterAtom, v as StatusFilter)
                      set(visibleLimitAtom, 40)
                    }}
                  >
                    <Tab value="all" label="All">
                      {folderView ? (
                        <FolderBrowserView
                          folders={folderView.folders}
                          directJobs={folderView.directJobs}
                          emptyTotal={jobs.length}
                        />
                      ) : (
                        <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                      )}
                    </Tab>
                    <Tab value="building" label="Building">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="failed" label="Failed">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="success" label="Pass">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="favorites" label="★">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                  </Tabs>
                </Stack>
              ) : null}
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}

// A job from Recent Builds that is not in the jobs tree: it carries the build's own state.
const RESULT_STATUS: Record<string, JenkinsJobStatus> = {
  SUCCESS: 'success',
  FAILURE: 'failed',
  UNSTABLE: 'unstable',
  ABORTED: 'aborted',
  NOT_BUILT: 'not_built'
}

function rowStatusLabel(r: JenkinsRecentBuild): string {
  if (r.building) return 'Building'
  if (!r.result) return 'Pending'
  return statusLabel(RESULT_STATUS[r.result] ?? r.result)
}

function BuildsHistoryView({
  activeBuilds,
  jobs,
  recentBuilds
}: {
  activeBuilds: JenkinsActiveBuild[]
  jobs: JenkinsJob[]
  recentBuilds?: JenkinsRecentBuild[]
}) {
  const busy = read(busyActionAtom)

  // An old cache or a failed lean read has no recentBuilds: the list comes from the jobs tree.
  const recent = recentBuilds ?? recentFromJobs(jobs)
  // The lean read has no parameters: the version comes from the job's last build, when it is the same build.
  const versionOf = (r: JenkinsRecentBuild): string | undefined => {
    const last = jobs.find((j) => j.fullName === r.jobFullName)?.lastBuild
    return last && last.number === r.number && last.version ? last.version : undefined
  }

  const makeStubJob = (fullName: string, url: string, build?: JenkinsRecentBuild): JenkinsJob => {
    const existing = jobs.find((j) => j.fullName === fullName)
    if (existing) return existing
    const shown = displayJobName(fullName).split('/')
    const name = shown[shown.length - 1] ?? fullName
    const folder = shown.length > 1 ? shown.slice(0, -1).join('/') : undefined
    const building = build ? build.building : true
    return {
      fullName,
      name,
      ...(folder ? { folder } : {}),
      color: building ? 'blue_anime' : 'notbuilt',
      status: building ? 'building' : (RESULT_STATUS[build?.result ?? ''] ?? 'not_built'),
      building,
      url: url.replace(/\/\d+\/?$/, '/'),
      buildable: true,
      inQueue: false
    }
  }

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Heading level={3}>{`Running Now (${activeBuilds.length})`}</Heading>
        {activeBuilds.length === 0 ? (
          <Text size="xs" tone="secondary">
            No active builds running on executors right now.
          </Text>
        ) : (
          activeBuilds.map((b) => {
            const { shortName, folder } = splitJobName(b.jobFullName)
            return (
              <Box key={`${b.jobFullName}#${b.number}`} border={true} background="card" radius="md" padding="sm">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      tooltip={b.jobFullName}
                      onPress={() => void openJobDetail(makeStubJob(b.jobFullName, b.url))}
                    >
                      {compactText(shortName, 32)}
                    </Button>
                    <Badge tone="accent">{`#${b.number} Building`}</Badge>
                  </Row>
                  {folder && (
                    <Text size="xs" tone="secondary">
                      {folder}
                    </Text>
                  )}

                {b.estimatedDuration && b.estimatedDuration > 0 && (
                  <Progress
                    label={`${b.jobFullName} #${b.number}`}
                    value={buildProgressPercent({
                      number: b.number,
                      result: null,
                      building: true,
                      timestamp: b.timestamp,
                      duration: b.duration,
                      estimatedDuration: b.estimatedDuration,
                      url: b.url
                    })}
                  />
                )}

                <Text size="xs" tone="secondary">
                  {`${b.executor ?? 'Executor'} · started ${formatRelativeTime(b.timestamp)}`}
                </Text>
                <Row justify="end" gap="xs">
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => {
                      set(selectedJobAtom, makeStubJob(b.jobFullName, b.url))
                      void openConsoleLog(b.jobFullName, b.number)
                    }}
                  >
                    Console
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    tone="danger"
                    disabled={busy === `stop:${b.jobFullName}:${b.number}`}
                    onPress={() => void handleStopBuild(b.jobFullName, b.number)}
                  >
                    Stop
                  </Button>
                </Row>
              </Stack>
            </Box>
            )
          })
        )}
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Heading level={3}>Recent Builds</Heading>
        <Text size="xs" tone="secondary">Latest build of each job, newest first</Text>
        {recent.length === 0 ? (
          <EmptyState title="No build history" description="No recent builds found." />
        ) : (
          recent.map((r) => {
            const shownName = displayJobName(r.jobFullName)
            const { shortName, folder } = splitJobName(shownName)
            const stub = () => makeStubJob(r.jobFullName, r.url, r)
            return (
              <Box key={`${r.jobFullName}#${r.number}`} border={true} background="card" radius="md" padding="sm">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Button size="xs" variant="ghost" tooltip={shownName} onPress={() => void openJobDetail(stub())}>
                      {compactText(shortName, 32)}
                    </Button>
                    <Row gap="xs" align="center" wrap>
                      {versionOf(r) && <Badge tone="neutral">{versionOf(r)}</Badge>}
                      <Badge tone={statusTone(r.building ? 'building' : r.result)}>
                        {`#${r.number} ${rowStatusLabel(r)}`}
                      </Badge>
                    </Row>
                  </Row>
                  {folder && (
                    <Text size="xs" muted>
                      {folder}
                    </Text>
                  )}
                  {r.cause && (
                    <Text size="xs" muted>
                      {compactText(r.cause, 120)}
                    </Text>
                  )}
                  {r.abortedBy && <Text size="xs" tone="danger">{`Aborted by ${compactText(r.abortedBy, 60)}`}</Text>}
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text size="xs" muted>
                      {`${r.building ? 'Running' : formatDuration(r.duration)} · ${formatRelativeTime(r.timestamp)}`}
                    </Text>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          set(selectedJobAtom, stub())
                          void openConsoleLog(r.jobFullName, r.number)
                        }}
                      >
                        Console
                      </Button>
                      <Button size="xs" variant="outline" onPress={() => void openJobDetail(stub())}>
                        Open
                      </Button>
                    </Row>
                  </Row>
                </Stack>
              </Box>
            )
          })
        )}
      </Stack>
    </Stack>
  )
}

function FolderBrowserView({
  folders,
  directJobs,
  emptyTotal
}: {
  folders: FolderSummary[]
  directJobs: JenkinsJob[]
  emptyTotal: number
}) {
  if (folders.length === 0 && directJobs.length === 0) {
    return (
      <EmptyState
        title="No jobs or folders"
        description={
          emptyTotal === 0
            ? 'No jobs found on this Jenkins server.'
            : 'This folder has no jobs.'
        }
      />
    )
  }

  return (
    <Stack gap="xs">
      {folders.map((folder) => (
        <FolderCard key={folder.fullPath} folder={folder} />
      ))}
      {directJobs.length > 0 && <JobList jobs={directJobs} emptyTotal={emptyTotal} />}
    </Stack>
  )
}

function JobList({ jobs, emptyTotal }: { jobs: JenkinsJob[]; emptyTotal: number }) {
  const limit = read(visibleLimitAtom)
  if (jobs.length === 0) {
    return (
      <EmptyState
        title="No matching jobs"
        description={
          emptyTotal === 0
            ? 'No jobs found on this Jenkins server.'
            : 'Try clearing your search or switching status filter.'
        }
      />
    )
  }

  const visibleJobs = jobs.slice(0, limit)
  const remaining = jobs.length - visibleJobs.length

  return (
    <Stack gap="xs">
      {visibleJobs.map((job) => (
        <JobCard key={job.fullName} job={job} />
      ))}
      {remaining > 0 && (
        <Button
          size="xs"
          variant="outline"
          onPress={() => set(visibleLimitAtom, limit + 40)}
        >
          {`Show more (${remaining} remaining)`}
        </Button>
      )}
    </Stack>
  )
}
