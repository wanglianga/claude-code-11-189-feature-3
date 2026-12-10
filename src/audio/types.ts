// 广播插听校听台领域类型：一份例行稿 + 两条演练稿，单一输出仲裁。

export type DrillId = 'interrupt' | 'interrupt-alt'

// 声标频段：例行稿三段 300/400/500Hz，演练稿 A/B 为 620/700Hz 恒幅纯音。
export type Band =
  | 'silent'
  | 'unknown'
  | `routine-${number}`
  | `drill-${number}`

export interface MarkerSegment {
  /** 该声标段在例行稿内的起点（秒，含） */
  fromSec: number
  /** 终点（秒，不含） */
  toSec: number
  hz: number
  label: string
}

export interface RoutineSpec {
  id: 'platform-left'
  file: string
  label: string
  durationSec: number
  /** 含 44 字节 WAV 头的文件字节数 */
  sizeBytes: number
  segments: MarkerSegment[]
}

export interface DrillSpec {
  id: DrillId
  file: string
  label: string
  toneHz: number
  durationSec: number
  sizeBytes: number
}

export interface ConsoleManifest {
  consoleName: string
  sampleRate: number
  networkProfile: { throughputMbps: number; rttMs: number }
  routine: RoutineSpec
  drills: DrillSpec[]
}

// 状态机：
// idle 未开始 → routine-loading 例行稿取音 → routine-playing 例行播放
//   → insert-waiting 已选插听、演练稿未到齐（输出静默等待）
//   → insert-playing 演练稿占用唯一输出
//   →（自然播完/手动接回）routine-playing（从冻结位置续播）
// stop → stopped：全部节点停止、抓取中止，且永不自动续播。
export type Phase =
  | 'idle'
  | 'routine-loading'
  | 'routine-playing'
  | 'insert-waiting'
  | 'insert-playing'
  | 'stopped'
  | 'routine-ended'

export type EpisodeOutcome =
  | 'pending' // 已选择，流程尚未收口
  | 'completed' // 演练稿自然播完，时钟级接回例行
  | 'manual-return' // 值班员手动结束插听并原位接回
  | 'superseded' // 被更新的一次改选取代（只处理最后一次选择）
  | 'stopped' // 被主动停止
  | 'failed' // 取音失败兜底接回

// worklet 25ms 输出窗帧；at 为消息到达主线程的 performance.now()，
// audioEndSec 为该窗在 AudioContext 时钟上的结束时刻。
export interface MeterFrame {
  at: number
  frame: number
  audioEndSec: number
  power: number
  hz: number
  band: Band
}

// 单次音频抓取轨迹（字节级计量；cacheHit 的缓存命中不产生网络轨迹）。
export interface FetchTrace {
  id: number
  kind: 'routine' | 'drill'
  refId: string
  url: string
  requestedAt: number
  headersAt?: number
  ttfbMs?: number
  bytesReceived: number
  bytesTotal?: number
  completed: boolean
  aborted: boolean
  status?: number
}

// 一次插听选择的完整记录：点击、旧声退出、取音、起声、中断位置、接回声标。
export interface EpisodeRecord {
  seq: number
  drillId: DrillId
  drillLabel: string
  clickAtPerf: number
  clickAudioClock: number | null
  /** 点击瞬间例行稿实际中断的播放位置（秒） */
  interruptedPosSec: number
  /** 停止例行源时的 AudioContext 时钟（秒），严格输出判定的动作时刻 */
  exitActionAudioClock: number | null
  /** 音频时钟口径：最后一个含旧例行声的输出窗结束时刻距动作的毫秒（≤ 一个 25ms 窗） */
  oldSoundExitAudioMs: number | null
  /** 墙钟口径：该尾窗监测消息到达距点击的毫秒（保守观测） */
  oldSoundExitWallMs: number | null

  loadCacheHit: boolean
  fetchId: number | null
  bytesReceived: number
  ttfbMs: number | null
  loadCompleted: boolean
  loadAborted: boolean
  clickToReadyMs: number | null
  readyAtPerf: number | null
  readyCtxClock: number | null

  scheduledStartAudioClock: number | null
  clickToScheduledMs: number | null
  readyToOnsetMs: number | null
  clickToOnsetMs: number | null

  outcome: EpisodeOutcome
  drillDurationSec: number
  drillEndAudioClock: number | null
  resumeAtAudioClock: number | null
  resumePosSec: number
  expectedResumeHz: number

  endedAtPerf: number | null
  manualReturnAtPerf: number | null
  stopAtPerf: number | null
  rejoinWallMs: number | null
  observedResumeHz: number | null
}

export interface BudgetSnapshot {
  routineRetained: boolean
  drillCache: DrillId[]
  /** 已解码 AudioBuffer 占用（Float32，每样本 4 字节） */
  routineDecodedBytes: number
  drillDecodedBytes: number
  totalDecodedBytes: number
  /** 预算上限（解码口径）：一份完整例行稿 + 一份演练稿 */
  limitDecodedBytes: number
  /** 源 WAV/PCM 口径保留量与上限（字节） */
  retainedSourceBytes: number
  limitSourceBytes: number
}

export interface TimelineEvent {
  at: number
  kind: string
  detail?: string
}

export interface EngineSnapshot {
  phase: Phase
  routinePositionSec: number
  suspendedPosSec: number | null
  activeDrillId: DrillId | null
  episodes: EpisodeRecord[]
  traces: FetchTrace[]
  meter: MeterFrame[]
  events: TimelineEvent[]
  budget: BudgetSnapshot
  lastActionAudioClock: number | null
  stopAudioClock: number | null
  latestExitMs: number | null
  latestOnsetMs: number | null
  latestReadyOnsetMs: number | null
  latestRejoinMs: number | null
  currentEpisodeSeq: number | null
}

// evaluateEpisode 返回的严格核对数据（供 Playwright 报告使用，全部可 JSON 序列化）。
export interface EpisodeEvaluation {
  seq: number
  drillId: DrillId
  outcome: EpisodeOutcome
  clickAtPerf: number
  actionAudioClock: number | null
  resumeAtAudioClock: number | null
  interruptedPosSec: number
  expectedResumeHz: number
  exitAudioMs: number | null
  exitWallMs: number | null
  /** 动作后 100ms 预算区间内“窗起点晚于动作”的完整例行窗数（泄漏判定，必须为 0） */
  strictRoutineWindowsAfterAction: number
  strictRoutineFrames: MeterFrame[]
  onsetFrameAtDeltaMs: number | null
  clickToReadyMs: number | null
  clickToOnsetMs: number | null
  readyToOnsetMs: number | null
  clickToScheduledMs: number | null
  drillFrames: MeterFrame[]
  rejoinWallMs: number | null
  firstRoutineResumeFrame: MeterFrame | null
  strictGapSec: number | null
  observedResumeHz: number | null
  resumeRoutineFrames: MeterFrame[]
  bytesReceived: number
  cacheHit: boolean
  loadAborted: boolean
}
