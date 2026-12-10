import type {
  Band,
  BudgetSnapshot,
  ConsoleManifest,
  EpisodeEvaluation,
  EpisodeRecord,
  EngineSnapshot,
  FetchTrace,
  MeterFrame,
  Phase,
  TimelineEvent,
  DrillId,
} from './types'

// 25ms 输出监测窗，与 public/worklet/output-meter.js 的上报周期一致。
const WINDOW_SEC = 0.025
// 恒幅纯音（振幅 0.7）功率约 0.245；0.01 阈值区分有声/静音，余量充足。
const AUDIBLE_POWER = 0.01
const HZ_TOLERANCE = 45
// 起声调度余量：留一个渲染量子左右，保证 click→start 在同一音频时钟域内可观测。
const SCHEDULE_LEAD_SEC = 0.02
const METER_KEEP = 4000 // 保留最近 100 秒监测帧，足够全部校听场景回查

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function concatChunks(chunks: Uint8Array[]): ArrayBuffer {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out.buffer
}

// 例行稿某播放位置对应的 ground-truth 声标频率（样本合成时的分段表）。
export function routineMarkerAt(manifest: ConsoleManifest, posSec: number): number {
  const seg = manifest.routine.segments.find((s) => posSec >= s.fromSec && posSec < s.toSec)
  return seg?.hz ?? manifest.routine.segments[manifest.routine.segments.length - 1].hz
}

function classifyFrame(power: number, hz: number, manifest: ConsoleManifest): Band {
  if (power < AUDIBLE_POWER) return 'silent'
  for (const seg of manifest.routine.segments) {
    if (Math.abs(hz - seg.hz) <= HZ_TOLERANCE) return `routine-${seg.hz}`
  }
  for (const drill of manifest.drills) {
    if (Math.abs(hz - drill.toneHz) <= HZ_TOLERANCE) return `drill-${drill.toneHz}`
  }
  return 'unknown'
}

interface RoutinePlayback {
  source: AudioBufferSourceNode
  startAt: number
  offset: number
}

/**
 * 插听校听台引擎。
 *
 * 不变量：
 * 1. 任意时刻输出图中至多有一个“正在渲染”的声源——每次插听点击在同一事件任务内
 *    同步 stopAllSources()，旧例行声在 100ms 预算内退出，绝不与演练稿混播。
 * 2. 全局 token 使过期选择的抓取/起声/回调全部失效；接连改选两条演练稿时只有
 *    最后一次选择能到达起声（last-selection-wins）。
 * 3. 例行稿在插听期间冻结于实际中断位置；演练稿尾点与例行恢复点用同一 AudioContext
 *    时钟首尾调度，自然结束时接回间隙为 0（事件回调只负责界面状态）。
 * 4. 主动停止递增 token、停全部节点、中止全部抓取，且清空恢复调度，永久安静。
 * 5. 解码缓存只保留一份例行稿 + 至多一份演练稿，满足可播放音频总量预算。
 */
export class InsertConsoleEngine {
  private ctx: AudioContext | null = null
  private monitor: AudioWorkletNode | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private controllers = new Set<AbortController>()

  private token = 0
  private episodeSeq = 0
  private traceSeq = 0

  private phase: Phase = 'idle'
  private routineBuffer: AudioBuffer | null = null
  // 策略性缓存：键为演练稿 id，但 retainDrill 保证 Map 中至多一份。
  private drillBuffers = new Map<DrillId, AudioBuffer>()

  private routinePlayback: RoutinePlayback | null = null
  private suspendedPosSec: number | null = null
  private activeDrillId: DrillId | null = null

  private lastActionAudioClock: number | null = null
  private stopAudioClock: number | null = null
  private latestExitMs: number | null = null
  private latestOnsetMs: number | null = null
  private latestReadyOnsetMs: number | null = null
  private latestRejoinMs: number | null = null

  private traces: FetchTrace[] = []
  private meter: MeterFrame[] = []
  private events: TimelineEvent[] = []
  private episodes: EpisodeRecord[] = []

  private listeners = new Set<() => void>()
  private emitQueued = false
  private snapshotCache: EngineSnapshot | null = null

  constructor(private readonly manifest: ConsoleManifest) {}

  // —— React useSyncExternalStore 接口 ——

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getSnapshot = (): EngineSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = this.buildSnapshot()
    return this.snapshotCache
  }

  private buildSnapshot(): EngineSnapshot {
    return {
      phase: this.phase,
      routinePositionSec: this.currentRoutinePosition(),
      suspendedPosSec: this.suspendedPosSec,
      activeDrillId: this.activeDrillId,
      episodes: [...this.episodes],
      traces: [...this.traces],
      meter: [...this.meter],
      events: [...this.events],
      budget: this.buildBudget(),
      lastActionAudioClock: this.lastActionAudioClock,
      stopAudioClock: this.stopAudioClock,
      latestExitMs: this.latestExitMs,
      latestOnsetMs: this.latestOnsetMs,
      latestReadyOnsetMs: this.latestReadyOnsetMs,
      latestRejoinMs: this.latestRejoinMs,
      currentEpisodeSeq: this.episodes.length ? this.episodes[this.episodes.length - 1].seq : null,
    }
  }

  private emit(): void {
    if (this.emitQueued) return
    this.emitQueued = true
    queueMicrotask(() => {
      this.emitQueued = false
      this.snapshotCache = this.buildSnapshot()
      for (const fn of this.listeners) fn()
    })
  }

  private log(kind: string, detail?: string): void {
    this.events.push({ at: performance.now(), kind, detail })
    this.emit()
  }

  // 异步续体发现令牌过期时的收口结果：若期间用户主动停止则记 stopped，否则视为被改选取代。
  // 经方法读取 this.phase，避免 TS 对属性字面量窄化与 await 后运行时变化冲突。
  private staleEpisodeOutcome(): EpisodeRecord['outcome'] {
    return this.phase === 'stopped' ? 'stopped' : 'superseded'
  }

  // —— 音频图与监测 ——

  private async ensureGraph(): Promise<AudioContext> {
    if (this.ctx && this.monitor) {
      if (this.ctx.state === 'suspended') await this.ctx.resume()
      return this.ctx
    }
    const context = new AudioContext()
    await context.resume()
    await context.audioWorklet.addModule('./worklet/output-meter.js')
    const monitor = new AudioWorkletNode(context, 'output-meter', { outputChannelCount: [1] })
    monitor.port.onmessage = (event: MessageEvent<{ frame: number; audioEndSec: number; power: number; hz: number }>) => {
      const data = event.data
      const frame: MeterFrame = {
        at: performance.now(),
        frame: data.frame,
        audioEndSec: data.audioEndSec,
        power: data.power,
        hz: data.hz,
        band: classifyFrame(data.power, data.hz, this.manifest),
      }
      this.meter.push(frame)
      if (this.meter.length > METER_KEEP) this.meter.shift()
      this.emit()
    }
    monitor.connect(context.destination)
    this.ctx = context
    this.monitor = monitor
    return context
  }

  getMeter(): MeterFrame[] {
    return [...this.meter]
  }

  // —— 抓取（字节计量 + 令牌中止） ——

  private fetchAudio(
    kind: FetchTrace['kind'],
    refId: string,
    file: string,
    token: number,
  ): { promise: Promise<AudioBuffer | null>; controller: AbortController; trace: FetchTrace } {
    const controller = new AbortController()
    this.controllers.add(controller)
    const trace: FetchTrace = {
      id: ++this.traceSeq,
      kind,
      refId,
      url: `./samples/${file}`,
      requestedAt: performance.now(),
      bytesReceived: 0,
      completed: false,
      aborted: false,
    }
    this.traces.push(trace)
    this.emit()

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const response = await fetch(trace.url, { signal: controller.signal, cache: 'no-store' })
        trace.status = response.status
        trace.headersAt = performance.now()
        trace.ttfbMs = trace.headersAt - trace.requestedAt
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            chunks.push(value)
            trace.bytesReceived += value.length
            this.emit()
          }
          // 被更新动作取代：立即中止，服务端同步中断推送并记录已送字节。
          if (token !== this.token) {
            trace.aborted = true
            controller.abort()
            await reader.cancel().catch(() => undefined)
            return null
          }
        }
        trace.completed = true
        trace.bytesTotal = trace.bytesReceived
        const context = await this.ensureGraph()
        return await context.decodeAudioData(concatChunks(chunks))
      } catch {
        trace.aborted = trace.aborted || token !== this.token
        return null
      } finally {
        this.controllers.delete(controller)
        this.emit()
      }
    })()
    return { promise, controller, trace }
  }

  private abortAllFetches(): void {
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  private stopSourceNode(node: AudioBufferSourceNode): void {
    node.onended = null
    try {
      node.stop()
    } catch {
      // 已停止/已调度取消的节点重复 stop 会抛错，忽略。
    }
  }

  private stopAllSources(): void {
    for (const node of this.sources) this.stopSourceNode(node)
    this.sources.clear()
  }

  // —— 保留量预算 ——

  private buildBudget(): BudgetSnapshot {
    const routineDecodedBytes = this.routineBuffer
      ? this.routineBuffer.length * this.routineBuffer.numberOfChannels * 4
      : 0
    const drillCache = [...this.drillBuffers.keys()]
    let drillDecodedBytes = 0
    for (const buf of this.drillBuffers.values()) {
      drillDecodedBytes += buf.length * buf.numberOfChannels * 4
    }
    // 预算口径：一份完整例行稿 + 其中一份演练稿（两条演练稿等长）。
    // 解码后采样率以 AudioContext 为准（本机 Chromium 把 16k 源解码到 44.1k），
    // 即使当前还没有演练稿入缓存，上限也按“例行 + 一份演练”恒定给出。
    const decodedRate = this.routineBuffer?.sampleRate ?? this.ctx?.sampleRate ?? this.manifest.sampleRate
    const oneDrillDecoded = Math.round(
      decodedRate * Math.max(...this.manifest.drills.map((d) => d.durationSec)) * 4,
    )
    const routineSourceBytes = this.manifest.routine.durationSec * this.manifest.sampleRate * 2
    const oneDrillSourceBytes = Math.max(...this.manifest.drills.map((d) => d.durationSec * this.manifest.sampleRate * 2))
    return {
      routineRetained: this.routineBuffer !== null,
      drillCache,
      routineDecodedBytes,
      drillDecodedBytes,
      totalDecodedBytes: routineDecodedBytes + drillDecodedBytes,
      limitDecodedBytes: routineDecodedBytes + oneDrillDecoded,
      retainedSourceBytes: routineSourceBytes + (this.drillBuffers.size ? oneDrillSourceBytes : 0),
      limitSourceBytes: routineSourceBytes + oneDrillSourceBytes,
    }
  }

  // 到齐后入缓存前淘汰另一份演练稿，保证同时保留的可播放音频 ≤ 例行稿 + 一份演练稿。
  private retainDrill(id: DrillId, buffer: AudioBuffer): void {
    for (const key of [...this.drillBuffers.keys()]) {
      if (key !== id) this.drillBuffers.delete(key)
    }
    this.drillBuffers.set(id, buffer)
  }

  private currentRoutinePosition(): number {
    const rp = this.routinePlayback
    if (rp && this.ctx && this.phase === 'routine-playing') {
      return clamp(rp.offset + (this.ctx.currentTime - rp.startAt), 0, this.manifest.routine.durationSec)
    }
    return this.suspendedPosSec ?? 0
  }

  // —— 动作 1：播放/重新播放例行稿（从头开始新会话） ——

  async startRoutine(): Promise<void> {
    const token = ++this.token
    this.stopAudioClock = null
    this.abortAllFetches()
    this.stopAllSources()
    this.routinePlayback = null
    this.suspendedPosSec = null
    this.activeDrillId = null
    this.latestExitMs = this.latestOnsetMs = this.latestReadyOnsetMs = this.latestRejoinMs = null

    this.phase = 'routine-loading'
    this.log('routine-click')
    this.emit()

    const graph = this.ensureGraph()
    let buffer = this.routineBuffer
    if (!buffer) {
      const { promise } = this.fetchAudio('routine', this.manifest.routine.id, this.manifest.routine.file, token)
      buffer = await promise
      if (token !== this.token || !buffer) return
      this.routineBuffer = buffer
    }
    const context = await graph
    if (token !== this.token) return
    this.startRoutineSource(buffer, 0, token)
    this.phase = 'routine-playing'
    this.log('routine-started', `offset=0 startAt=${context.currentTime.toFixed(3)}`)
    this.emit()
  }

  private startRoutineSource(buffer: AudioBuffer, offset: number, token: number): AudioBufferSourceNode {
    const context = this.ctx!
    const startAt = context.currentTime + SCHEDULE_LEAD_SEC
    const node = context.createBufferSource()
    node.buffer = buffer
    node.connect(this.monitor!)
    this.sources.add(node)
    const playback: RoutinePlayback = { source: node, startAt, offset }
    this.routinePlayback = playback
    node.onended = () => {
      this.sources.delete(node)
      if (token !== this.token) return
      if (this.routinePlayback === playback) this.routinePlayback = null
      if (this.phase === 'routine-playing') this.phase = 'routine-ended'
      this.log('routine-ended')
      this.emit()
    }
    node.start(startAt, offset)
    return node
  }

  // —— 动作 2：临时插听（两条演练稿共用；连点时只有最后一次选择生效） ——

  async selectInsert(drillId: DrillId): Promise<void> {
    const spec = this.manifest.drills.find((d) => d.id === drillId)
    if (!spec) return

    const token = ++this.token
    const seq = ++this.episodeSeq
    const clickAtPerf = performance.now()
    const contextNow = this.ctx?.currentTime ?? null

    // —— 同步仲裁段：本次点击的同一事件任务内冻结位置并让旧声完全退出 ——
    this.abortAllFetches()
    const rp = this.routinePlayback
    let interruptedPos = this.suspendedPosSec ?? 0
    if (rp && this.ctx) {
      interruptedPos = clamp(
        rp.offset + (this.ctx.currentTime - rp.startAt),
        0,
        this.manifest.routine.durationSec,
      )
    }
    this.suspendedPosSec = interruptedPos
    const actionAudioClock = this.ctx?.currentTime ?? contextNow
    this.lastActionAudioClock = actionAudioClock
    // 停掉例行源、上一条演练源与尚未触发的接回调度源：唯一输出立即归本次选择。
    this.stopAllSources()
    this.routinePlayback = null

    const episode: EpisodeRecord = {
      seq,
      drillId,
      drillLabel: spec.label,
      clickAtPerf,
      clickAudioClock: contextNow,
      interruptedPosSec: interruptedPos,
      exitActionAudioClock: actionAudioClock,
      oldSoundExitAudioMs: null,
      oldSoundExitWallMs: null,
      loadCacheHit: false,
      fetchId: null,
      bytesReceived: 0,
      ttfbMs: null,
      loadCompleted: false,
      loadAborted: false,
      clickToReadyMs: null,
      readyAtPerf: null,
      readyCtxClock: null,
      scheduledStartAudioClock: null,
      clickToScheduledMs: null,
      readyToOnsetMs: null,
      clickToOnsetMs: null,
      outcome: 'pending',
      drillDurationSec: spec.durationSec,
      drillEndAudioClock: null,
      resumeAtAudioClock: null,
      resumePosSec: interruptedPos,
      expectedResumeHz: routineMarkerAt(this.manifest, interruptedPos),
      endedAtPerf: null,
      manualReturnAtPerf: null,
      stopAtPerf: null,
      rejoinWallMs: null,
      observedResumeHz: null,
    }
    this.episodes.push(episode)
    this.activeDrillId = drillId
    this.phase = 'insert-waiting'
    this.latestExitMs = null
    this.latestOnsetMs = null
    this.latestReadyOnsetMs = null
    this.latestRejoinMs = null
    this.log('insert-click', `${drillId}#${seq} 中断位置=${interruptedPos.toFixed(3)}s`)
    this.emit()

    // —— 取演练稿：已缓存则零网络立即起声；否则流式抓取并计量 ——
    let buffer = this.drillBuffers.get(drillId) ?? null
    if (buffer) {
      episode.loadCacheHit = true
      episode.readyAtPerf = performance.now()
      episode.readyCtxClock = this.ctx?.currentTime ?? null
    } else {
      const { promise, trace } = this.fetchAudio('drill', drillId, spec.file, token)
      episode.fetchId = trace.id
      buffer = await promise
      episode.bytesReceived = trace.bytesReceived
      episode.ttfbMs = trace.ttfbMs ?? null
      episode.loadCompleted = trace.completed
      episode.loadAborted = trace.aborted
      episode.clickToReadyMs = performance.now() - clickAtPerf
      if (token !== this.token) {
        episode.outcome = this.staleEpisodeOutcome()
        this.emit()
        return
      }
      if (!buffer) {
        episode.outcome = 'failed'
        this.log('insert-load-failed', `${drillId}#${seq}`)
        // 兜底：取音失败也原位接回例行，不让校听台死寂。
        if (token === this.token) {
          this.phase = 'routine-playing'
          void this.startRoutineAt(interruptedPos, token)
        }
        this.emit()
        return
      }
      this.retainDrill(drillId, buffer)
      episode.readyAtPerf = performance.now()
      episode.readyCtxClock = this.ctx?.currentTime ?? null
    }

    if (token !== this.token) {
      episode.outcome = this.staleEpisodeOutcome()
      this.emit()
      return
    }

    const context = await this.ensureGraph()
    if (token !== this.token || !this.routineBuffer) {
      episode.outcome = this.staleEpisodeOutcome()
      this.emit()
      return
    }

    // —— 演练稿起声（20ms 调度余量）——
    const startAt = context.currentTime + SCHEDULE_LEAD_SEC
    const drillSource = context.createBufferSource()
    drillSource.buffer = buffer
    drillSource.connect(this.monitor!)
    this.sources.add(drillSource)
    drillSource.start(startAt, 0)
    episode.scheduledStartAudioClock = startAt
    if (episode.clickAudioClock != null) {
      episode.clickToScheduledMs = (startAt - episode.clickAudioClock) * 1000
    }
    if (episode.readyCtxClock != null) {
      episode.readyToOnsetMs = (startAt - episode.readyCtxClock) * 1000
    }
    this.phase = 'insert-playing'
    this.log(
      'insert-started',
      `${drillId}#${seq} startAt=${startAt.toFixed(3)} cache=${episode.loadCacheHit}`,
    )

    // —— 原位回听：例行恢复源精确排在演练尾点，同一音频时钟无缝接管 ——
    const resumeAt = startAt + spec.durationSec
    const resumeSource = context.createBufferSource()
    resumeSource.buffer = this.routineBuffer
    resumeSource.connect(this.monitor!)
    this.sources.add(resumeSource)
    resumeSource.start(resumeAt, interruptedPos)
    episode.drillEndAudioClock = resumeAt
    episode.resumeAtAudioClock = resumeAt

    drillSource.onended = () => {
      this.sources.delete(drillSource)
      if (token !== this.token) return
      // 自然播完：resumeSource 已在 resumeAt 渲染，这里只收口界面与计量。
      this.routinePlayback = { source: resumeSource, startAt: resumeAt, offset: interruptedPos }
      this.suspendedPosSec = interruptedPos
      this.activeDrillId = null
      this.phase = 'routine-playing'
      episode.outcome = 'completed'
      episode.endedAtPerf = performance.now()
      this.latestRejoinMs = this.computeRejoinMs(episode)
      this.log('insert-completed', `${drillId}#${seq} 接回位置=${interruptedPos.toFixed(3)}s`)
      this.emit()
      // 等最后几个 25ms 监测窗到达后补齐实测声标/起声字段。
      window.setTimeout(() => this.finalizeEpisode(seq, token), 240)
    }
    this.emit()
  }

  // —— 动作 3：值班员手动结束插听，立即原位接回 ——

  returnToRoutine(): void {
    if (this.phase !== 'insert-waiting' && this.phase !== 'insert-playing') return
    const token = ++this.token
    const episode = this.episodes[this.episodes.length - 1] ?? null
    if (episode && episode.outcome === 'pending') {
      episode.outcome = 'manual-return'
      episode.manualReturnAtPerf = performance.now()
      episode.endedAtPerf = episode.manualReturnAtPerf
    }
    this.abortAllFetches()
    this.stopAllSources()
    const pos = this.suspendedPosSec ?? 0
    this.suspendedPosSec = pos
    this.phase = 'routine-playing'
    // 音频图在插听期间已存在：同步创建例行恢复源并记录调度时钟，供声标/接回严格核对。
    const resumeClock = this.startRoutineAtSync(pos, token)
    if (episode && resumeClock != null) episode.resumeAtAudioClock = resumeClock
    this.log('manual-return', `原位接回 pos=${pos.toFixed(3)}s`)
    if (episode) {
      this.latestRejoinMs = this.computeRejoinMs(episode)
      window.setTimeout(() => this.finalizeEpisode(episode.seq, token), 240)
    }
    this.emit()
  }

  private startRoutineAtSync(offset: number, token: number): number | null {
    if (!this.ctx || !this.monitor || !this.routineBuffer) return null
    this.startRoutineSource(this.routineBuffer, offset, token)
    return this.routinePlayback?.startAt ?? null
  }

  private async startRoutineAt(offset: number, token: number): Promise<void> {
    await this.ensureGraph()
    if (token !== this.token || !this.routineBuffer) return
    this.startRoutineAtSync(offset, token)
    this.phase = 'routine-playing'
    this.emit()
  }

  // —— 动作 4：主动停止——全部安静，且永不自动续播 ——

  stop(): void {
    ++this.token
    this.stopAudioClock = this.ctx?.currentTime ?? null
    const episode = this.episodes[this.episodes.length - 1] ?? null
    if (episode && episode.outcome === 'pending') {
      episode.outcome = 'stopped'
      episode.stopAtPerf = performance.now()
      episode.endedAtPerf = episode.stopAtPerf
    }
    this.abortAllFetches()
    this.stopAllSources()
    this.routinePlayback = null
    this.suspendedPosSec = null
    this.activeDrillId = null
    this.phase = 'stopped'
    this.log('stop', `audioClock=${this.stopAudioClock?.toFixed(3) ?? 'null'}`)
    this.emit()
  }

  // —— 计量派生 ——

  // 旧声退出分析（按 AudioContext 音频时钟严格判定）：
  // - leak：窗起点落在动作时刻之后 100ms 预算区间内的例行声标完整窗——若存在即串声；
  // - tail：最后一个可能仍含旧例行声的跨边界窗（窗结束 ≤ 动作后一个 25ms 窗），
  //   其结束时刻相对动作的差值即“旧声完全退出”的音频时钟上界（通常 0–25ms）。
  private analyzeExit(
    actionClock: number | null,
    clickPerf: number,
  ): { audioMs: number | null; wallMs: number | null; leakCount: number; leakFrames: MeterFrame[]; tail: MeterFrame | null } {
    if (actionClock == null) {
      return { audioMs: null, wallMs: null, leakCount: 0, leakFrames: [], tail: null }
    }
    const routine = this.meter.filter((f) => f.band.startsWith('routine-'))
    const leakFrames = routine.filter((f) => {
      const start = f.audioEndSec - WINDOW_SEC
      return start >= actionClock && start < actionClock + 0.1
    })
    // 尾窗：动作附近（含 25ms 监测窗与渲染量子量化余量）最后一个例行声标窗。
    const tailCandidates = routine
      .filter((f) => f.audioEndSec <= actionClock + WINDOW_SEC + 0.015)
      .sort((a, b) => a.audioEndSec - b.audioEndSec)
    const tail = tailCandidates.length ? tailCandidates[tailCandidates.length - 1] : null
    return {
      // 差值为负表示动作落在最后一个完整窗内（窗粒度量化），对外上界取 0。
      audioMs: tail ? Math.max(0, (tail.audioEndSec - actionClock) * 1000) : 0,
      wallMs: tail ? Math.max(0, tail.at - clickPerf) : null,
      leakCount: leakFrames.length,
      leakFrames,
      tail,
    }
  }

  private computeOnsetMs(ep: EpisodeRecord): number | null {
    const band: Band = `drill-${this.manifest.drills.find((d) => d.id === ep.drillId)!.toneHz}`
    const frame = this.meter.find((f) => f.at >= ep.clickAtPerf && f.band === band)
    return frame ? frame.at - ep.clickAtPerf : null
  }

  private computeReadyOnsetMs(ep: EpisodeRecord): number | null {
    const readyAt = ep.readyAtPerf
    if (readyAt == null) return null
    const band: Band = `drill-${this.manifest.drills.find((d) => d.id === ep.drillId)!.toneHz}`
    const frame = this.meter.find((f) => f.at >= readyAt && f.band === band)
    return frame ? frame.at - readyAt : null
  }

  private computeRejoinMs(ep: EpisodeRecord): number | null {
    const base = ep.endedAtPerf ?? ep.manualReturnAtPerf ?? ep.clickAtPerf
    const frame = this.meter.find(
      (f) => f.at >= base - 1 && f.band.startsWith('routine-'),
    )
    return frame ? frame.at - base : null
  }

  private finalizeEpisode(seq: number, token: number): void {
    if (token !== this.token && this.phase !== 'stopped') return
    const ep = this.episodes.find((e) => e.seq === seq)
    if (!ep) return
    const exit = this.analyzeExit(ep.exitActionAudioClock, ep.clickAtPerf)
    ep.oldSoundExitAudioMs = exit.audioMs
    ep.oldSoundExitWallMs = exit.wallMs
    ep.clickToOnsetMs = this.computeOnsetMs(ep)
    ep.readyToOnsetMs = this.computeReadyOnsetMs(ep) ?? ep.readyToOnsetMs
    ep.rejoinWallMs = this.computeRejoinMs(ep)
    // 接回后实际响起的声标：取恢复时钟之后 0.6s 内例行帧主频的中位数。
    if (ep.resumeAtAudioClock != null) {
      const frames = this.meter.filter((f) => {
        const start = f.audioEndSec - WINDOW_SEC
        return (
          f.band.startsWith('routine-') &&
          start >= ep.resumeAtAudioClock! - WINDOW_SEC &&
          f.audioEndSec <= ep.resumeAtAudioClock! + 0.8
        )
      })
      if (frames.length) {
        const hz = frames.map((f) => f.hz).sort((a, b) => a - b)
        ep.observedResumeHz = Math.round(hz[Math.floor(hz.length / 2)])
      }
    }
    if (ep.seq === this.episodes[this.episodes.length - 1]?.seq) {
      this.latestExitMs = ep.oldSoundExitWallMs
      this.latestOnsetMs = ep.clickToOnsetMs
      this.latestReadyOnsetMs = ep.readyToOnsetMs
      this.latestRejoinMs = ep.rejoinWallMs
    }
    this.emit()
  }

  // —— 供 Playwright 严格核对的单次插听评估 ——

  evaluateEpisode(seq: number): EpisodeEvaluation | null {
    const ep = this.episodes.find((e) => e.seq === seq)
    if (!ep) return null
    this.finalizeEpisode(seq, this.token)

    const actionClock = ep.exitActionAudioClock
    const exit = this.analyzeExit(actionClock, ep.clickAtPerf)
    const strictRoutineFrames = exit.leakFrames
    const drillBand: Band = `drill-${this.manifest.drills.find((d) => d.id === ep.drillId)!.toneHz}`
    const drillFrames = this.meter.filter((f) => f.at >= ep.clickAtPerf && f.band === drillBand)
    const onsetFrame = drillFrames[0] ?? null

    let firstRoutineResumeFrame: MeterFrame | null = null
    let resumeRoutineFrames: MeterFrame[] = []
    let strictGapSec: number | null = null
    if (ep.resumeAtAudioClock != null) {
      resumeRoutineFrames = this.meter.filter((f) => {
        const start = f.audioEndSec - WINDOW_SEC
        return (
          f.band.startsWith('routine-') &&
          start >= ep.resumeAtAudioClock! - WINDOW_SEC * 2 &&
          f.audioEndSec <= ep.resumeAtAudioClock! + 0.8
        )
      })
      firstRoutineResumeFrame = resumeRoutineFrames.find((f) => f.band.startsWith('routine-')) ?? null
      if (firstRoutineResumeFrame) {
        strictGapSec = firstRoutineResumeFrame.audioEndSec - WINDOW_SEC - ep.resumeAtAudioClock
      }
    }

    return {
      seq: ep.seq,
      drillId: ep.drillId,
      outcome: ep.outcome,
      clickAtPerf: ep.clickAtPerf,
      actionAudioClock: actionClock,
      resumeAtAudioClock: ep.resumeAtAudioClock,
      interruptedPosSec: ep.interruptedPosSec,
      expectedResumeHz: ep.expectedResumeHz,
      exitAudioMs: exit.audioMs,
      exitWallMs: exit.wallMs,
      strictRoutineWindowsAfterAction: exit.leakCount,
      strictRoutineFrames,
      onsetFrameAtDeltaMs: onsetFrame ? onsetFrame.at - ep.clickAtPerf : null,
      clickToReadyMs: ep.clickToReadyMs,
      clickToOnsetMs: ep.clickToOnsetMs,
      readyToOnsetMs: ep.readyToOnsetMs,
      clickToScheduledMs: ep.clickToScheduledMs,
      drillFrames,
      rejoinWallMs: ep.rejoinWallMs,
      firstRoutineResumeFrame,
      strictGapSec,
      observedResumeHz: ep.observedResumeHz,
      resumeRoutineFrames,
      bytesReceived: ep.bytesReceived,
      cacheHit: ep.loadCacheHit,
      loadAborted: ep.loadAborted,
    }
  }

  // 停止后按音频时钟严格判定：是否还有动作之后才开始渲染的有声完整窗。
  audibleFramesAfterStopByAudioClock(): MeterFrame[] {
    if (this.stopAudioClock == null) return []
    return this.meter.filter(
      (f) => f.power >= AUDIBLE_POWER && f.audioEndSec - WINDOW_SEC >= this.stopAudioClock!,
    )
  }

  // 等待窗口（点击到演练起声）内是否冒出过例行声标窗。
  routineFramesBetween(fromPerf: number, toPerf: number): MeterFrame[] {
    return this.meter.filter(
      (f) => f.at >= fromPerf && f.at < toPerf && f.band.startsWith('routine-'),
    )
  }
}
