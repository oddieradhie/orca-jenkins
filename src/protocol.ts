export type JenkinsJobStatus =
  | 'building'
  | 'success'
  | 'failed'
  | 'unstable'
  | 'aborted'
  | 'disabled'
  | 'not_built'

export type JenkinsParameterDef = {
  name: string
  type: string
  defaultValue?: string | boolean
  choices?: string[]
  description?: string
}

export type JenkinsBuildSummary = {
  number: number
  result: string | null
  building: boolean
  timestamp: number
  duration: number
  estimatedDuration?: number
  url: string
  displayName?: string
  cause?: string
  // Set only for a user's cancel (an ABORTED build).
  abortedBy?: string
  version?: string
  parameters?: Record<string, string>
}

export type JenkinsJob = {
  fullName: string
  name: string
  folder?: string
  color: string
  status: JenkinsJobStatus
  building: boolean
  url: string
  buildable: boolean
  inQueue: boolean
  lastBuild?: JenkinsBuildSummary | null
  healthScore?: number | null
  isFavorite?: boolean
}

const statusWeight: Record<JenkinsJobStatus, number> = {
  building: 0,
  failed: 1,
  unstable: 2,
  aborted: 3,
  success: 4,
  not_built: 5,
  disabled: 6
}

export function compareJobs(a: JenkinsJob, b: JenkinsJob): number {
  if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) return a.isFavorite ? -1 : 1
  return (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9) ||
    a.fullName.localeCompare(b.fullName)
}

export type JenkinsQueueItem = {
  id: number
  jobName: string
  buildNumber?: number | null
  why: string
  stuck: boolean
  blocked: boolean
  buildable: boolean
  inQueueSince: number
  url?: string
}

export type JenkinsExecutorSummary = {
  busy: number
  total: number
}

export type JenkinsActiveBuild = {
  jobFullName: string
  displayName: string
  number: number
  building: boolean
  result: string | null
  timestamp: number
  duration: number
  estimatedDuration?: number
  url: string
  executor?: string
}

export type JenkinsConfigSummary = {
  jenkinsUrl: string
  username: string
  hasToken: boolean
  tokenPreview: string
  pollIntervalSec: number
  viewName: string
}

// The latest build of one job, for Recent Builds. Fields only; no userId or e-mail.
export type JenkinsRecentBuild = {
  jobFullName: string
  url: string
  number: number
  result: string | null
  building: boolean
  timestamp: number
  duration: number
  cause?: string
  abortedBy?: string
}

export type JenkinsDashboardData = {
  jobs: JenkinsJob[]
  // Missing in an old cache or when the lean read failed; the panel then builds the list from `jobs`.
  recentBuilds?: JenkinsRecentBuild[]
  queue: JenkinsQueueItem[]
  activeBuilds: JenkinsActiveBuild[]
  executors: JenkinsExecutorSummary
  counts: {
    building: number
    failed: number
    unstable: number
    success: number
    total: number
    queue: number
  }
  fetchedAt: number
  fromCache?: boolean
  needsSetup?: boolean
  config?: JenkinsConfigSummary
  error?: string
  currentVersion?: string
}

export type JenkinsJobDetail = {
  job: JenkinsJob
  builds: JenkinsBuildSummary[]
  parameters: JenkinsParameterDef[]
  error?: string
}

export type JenkinsConsoleLog = {
  fullName: string
  buildNumber: number
  text: string
  hasMore: boolean
  textSize: number
  building: boolean
  result: string | null
  error?: string
  // True when the first load kept only the tail of the log.
  cut?: boolean
  // The answer skipped the oldest part of the new output (the log grew faster than one answer).
  skipped?: boolean
  // X-Text-Size as Jenkins reported it (bytes).
  serverSize?: number
}

export type JenkinsStage = {
  id: string
  name: string
  status: string
  startTimeMillis: number
  durationMillis: number
}

export type JenkinsStageRun = {
  buildNumber: number
  name: string
  status: string
  durationMillis: number
  stages: JenkinsStage[]
}

export type JenkinsStageRuns = {
  fullName: string
  runs: JenkinsStageRun[]
  // wfapi answered 404: no stage view for this job. Hide the section, no error.
  unavailable?: boolean
  error?: string
}

export type JenkinsStageLogNode = {
  id: string
  name: string
  status: string
  text: string
  hasMore: boolean
  error?: string
}

export type JenkinsStageLog = {
  fullName: string
  buildNumber: number
  stageId: string
  nodes: JenkinsStageLogNode[]
  nodesHidden: number
  error?: string
}

export type JenkinsBuildDetail = {
  fullName: string
  buildNumber: number
  url: string
  commits: Array<{ id: string; message: string; author: string }>
  commitsHidden: number
  // `hidden` when Jenkins gives no value (password parameters).
  parameters: Array<{ name: string; value?: string; hidden: boolean }>
  parametersHidden: number
  artifacts: Array<{ name: string; href: string }>
  artifactsHidden: number
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'jenkins.dashboard': { input: { force?: boolean } | undefined; output: JenkinsDashboardData }
    'jenkins.saveConfig': {
      input: {
        jenkinsUrl: string
        username: string
        apiToken?: string
        pollIntervalSec?: number
        viewName?: string
      }
      output: {
        ok: boolean
        error?: string
        userDisplayName?: string
        dashboard?: JenkinsDashboardData
      }
    }
    'jenkins.clearConfig': {
      input: Record<string, never> | undefined
      output: { ok: boolean; dashboard: JenkinsDashboardData }
    }
    'jenkins.jobDetail': {
      input: { fullName: string }
      output: JenkinsJobDetail
    }
    'jenkins.consoleLog': {
      input: { fullName: string; buildNumber?: number; start?: number }
      output: JenkinsConsoleLog
    }
    'jenkins.stages': {
      input: { fullName: string }
      output: JenkinsStageRuns
    }
    'jenkins.stageLog': {
      input: { fullName: string; buildNumber: number; stageId: string }
      output: JenkinsStageLog
    }
    'jenkins.buildDetail': {
      input: { fullName: string; buildNumber: number }
      output: JenkinsBuildDetail
    }
    'jenkins.triggerBuild': {
      input: { fullName: string; parameters?: Record<string, string | boolean> }
      output: { ok: boolean; queueUrl?: string; error?: string }
    }
    'jenkins.stopBuild': {
      input: { fullName: string; buildNumber: number }
      output: { ok: boolean; error?: string }
    }
    'jenkins.cancelQueue': {
      input: { id: number }
      output: { ok: boolean; error?: string }
    }
    'jenkins.toggleFavorite': {
      input: { fullName: string }
      output: { ok: boolean; favorites: string[] }
    }
  }

  interface PluginPanelEvents {
    'jenkins.refreshed': JenkinsDashboardData
  }
}
