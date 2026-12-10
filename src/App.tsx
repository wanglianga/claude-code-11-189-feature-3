import { useSyncExternalStore } from 'react'
import type { InsertConsoleEngine } from './audio/insert-engine'
import type { ConsoleManifest, EpisodeRecord, Phase } from './audio/types'

const PHASE_TEXT: Record<Phase, string> = {
  idle: '待开始',
  'routine-loading': '例行稿取音中',
  'routine-playing': '例行广播播放中',
  'insert-waiting': '演练稿等待到齐（输出静默）',
  'insert-playing': '临时插听中（唯一输出）',
  stopped: '已停止 · 保持安静',
  'routine-ended': '例行稿已播完',
}

const OUTCOME_TEXT: Record<EpisodeRecord['outcome'], string> = {
  pending: '进行中',
  completed: '完整播完·原位接回',
  'manual-return': '手动结束·原位接回',
  superseded: '被最后一次改选取代',
  stopped: '主动停止',
  failed: '取音失败·兜底接回',
}

function ms(v: number | null): string {
  return v === null ? '—' : `${v.toFixed(1)} ms`
}

function hz(v: number | null): string {
  return v === null ? '—' : `${v} Hz`
}

export function App({ engine, manifest }: { engine: InsertConsoleEngine; manifest: ConsoleManifest }) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const insertEnabled =
    snap.phase === 'routine-playing' ||
    snap.phase === 'insert-waiting' ||
    snap.phase === 'insert-playing'
  const returnEnabled = snap.phase === 'insert-waiting' || snap.phase === 'insert-playing'
  const stopEnabled = snap.phase !== 'idle'
  const routinePct = Math.min(100, (snap.routinePositionSec / manifest.routine.durationSec) * 100)

  return (
    <main>
      <header>
        <p className="eyebrow">车站值班员 · 例行广播中间插听演练稿</p>
        <h1>广播插听校听台</h1>
        <p className="sub">
          同一校听台交付<strong>临时插听</strong>与<strong>原位回听</strong>：插听占用唯一输出，
          结束后从实际中断位置续播；连点改选只认最后一次；主动停止后持续安静。
        </p>
      </header>

      <section className="card script-card" aria-label="本批稿件与声标">
        <h2>① 同一批样本与声标（合成纯音，用于机读核对实际输出）</h2>
        <div className="script-grid">
          <div className="script-item routine">
            <strong>{manifest.routine.label}</strong>
            <span>
              {manifest.routine.file} · {manifest.routine.durationSec.toFixed(1)}s ·{' '}
              {manifest.routine.sizeBytes}B
            </span>
            <ul className="marker-list">
              {manifest.routine.segments.map((s) => (
                <li key={s.fromSec}>
                  <i className={`dot band-routine-${s.hz}`} />
                  {s.label}（{s.fromSec.toFixed(0)}–{s.toSec.toFixed(0)}s）
                </li>
              ))}
            </ul>
          </div>
          {manifest.drills.map((d) => (
            <div className={`script-item drill drill-${d.toneHz}`} key={d.id}>
              <strong>{d.label}（{d.toneHz} Hz）</strong>
              <span>
                {d.file} · {d.durationSec.toFixed(1)}s · {d.sizeBytes}B
              </span>
              <ul className="marker-list">
                <li>
                  <i className={`dot band-drill-${d.toneHz}`} />
                  恒幅 {d.toneHz}Hz 演练声标，整段 0.6s
                </li>
              </ul>
            </div>
          ))}
        </div>
        <p className="marker-note">
          网络成型：{manifest.networkProfile.throughputMbps} Mbps 带宽、{manifest.networkProfile.rttMs}ms
          往返，全部音频 <code>Cache-Control: no-store</code>，冷开每次真实重传。
        </p>
      </section>

      <section className="card" aria-label="校听操作">
        <h2>② 播出控制</h2>
        <div className="tools">
          <button
            className="play routine-btn"
            data-testid="play-routine"
          >
            {snap.phase === 'idle' ? '▶ 播放例行稿' : '↻ 重新播放例行稿（从头）'}
          </button>
          <button
            className="play drill-a"
            data-testid="insert-interrupt"
            disabled={!insertEnabled}
          >
            ⏸ 临时插听 · 演练稿 A（620Hz）
          </button>
          <button
            className="play drill-b"
            data-testid="insert-interrupt-alt"
            disabled={!insertEnabled}
          >
            ⏸ 临时插听 · 演练稿 B（700Hz）
          </button>
          <button
            className="return-btn"
            data-testid="return-routine"
            disabled={!returnEnabled}
          >
            ⏏ 结束插听 · 原位接回例行
          </button>
          <button className="stop" data-testid="stop" disabled={!stopEnabled}>
            ■ 停止（保持安静）
          </button>
        </div>

        {snap.phase === 'insert-waiting' && (
          <p className="waiting-banner" data-testid="waiting-banner" role="status">
            <span className="spinner" />
            演练稿仍在传输，等待到齐… 旧例行声已在动作后退出，等待期间不会冒出任何旧声。
          </p>
        )}
        {snap.phase === 'stopped' && (
          <p className="stopped-banner" data-testid="stopped-banner" role="status">
            已主动停止：全部声源停止、在途抓取中止，不会自动补播或接回；需重新点「播放例行稿」。
          </p>
        )}

        <div className="position-track" aria-hidden="true">
          <div className="position-fill" data-testid="routine-progress" style={{ width: `${routinePct}%` }} />
          {manifest.routine.segments.slice(1).map((s) => (
            <i key={s.fromSec} className="position-tick" style={{ left: `${(s.fromSec / manifest.routine.durationSec) * 100}%` }} />
          ))}
        </div>

        <div className="status-grid">
          <div>
            <span>状态</span>
            <strong data-testid="state">{PHASE_TEXT[snap.phase]}</strong>
          </div>
          <div>
            <span>例行稿位置</span>
            <strong data-testid="routine-position">
              {snap.phase === 'insert-waiting' || snap.phase === 'insert-playing'
                ? `中断冻结于 ${(snap.suspendedPosSec ?? 0).toFixed(2)}s`
                : `${snap.routinePositionSec.toFixed(2)} / ${manifest.routine.durationSec.toFixed(2)}s`}
            </strong>
          </div>
          <div>
            <span>当前插听</span>
            <strong data-testid="active-drill">
              {snap.activeDrillId
                ? manifest.drills.find((d) => d.id === snap.activeDrillId)?.label ?? snap.activeDrillId
                : '—'}
            </strong>
          </div>
          <div>
            <span>等待状态</span>
            <strong data-testid="waiting-state">
              {snap.phase === 'insert-waiting'
                ? '等待到齐'
                : snap.phase === 'insert-playing'
                  ? '已到齐·起声'
                  : '—'}
            </strong>
          </div>
          <div>
            <span>插听动作 → 旧声完全退出（限 100ms）</span>
            <strong data-testid="metric-exit" className={metricClass(snap.latestExitMs, 100)}>
              {ms(snap.latestExitMs)}
            </strong>
          </div>
          <div>
            <span>点击 → 实际起声（已到齐限 180ms / 冷开限 1200ms）</span>
            <strong data-testid="metric-onset" className={metricClass(snap.latestOnsetMs, 1200)}>
              {ms(snap.latestOnsetMs)}
            </strong>
          </div>
          <div>
            <span>到齐 → 起声（限 180ms）</span>
            <strong data-testid="metric-ready-onset" className={metricClass(snap.latestReadyOnsetMs, 180)}>
              {ms(snap.latestReadyOnsetMs)}
            </strong>
          </div>
          <div>
            <span>插听结束 → 例行接回（限 250ms）</span>
            <strong data-testid="metric-rejoin" className={metricClass(snap.latestRejoinMs, 250)}>
              {ms(snap.latestRejoinMs)}
            </strong>
          </div>
        </div>
      </section>

      <section className="card" aria-label="插听轮次记录">
        <h2>③ 插听轮次记录（首次 / 反复插听的取得音频、等待与回位声标）</h2>
        <div className="table-wrap">
          <table className="episodes" data-testid="episodes">
            <thead>
              <tr>
                <th>#</th>
                <th>演练稿</th>
                <th>结果</th>
                <th>取得音频</th>
                <th>缓存</th>
                <th>点击→起声</th>
                <th>到齐→起声</th>
                <th>旧声退出</th>
                <th>中断位置</th>
                <th>回位声标（期望/实测）</th>
                <th>接回等待</th>
              </tr>
            </thead>
            <tbody>
              {snap.episodes.length === 0 && (
                <tr>
                  <td colSpan={11} className="muted">
                    尚未发起插听：先播放例行稿，在广播中途点选演练稿 A/B。
                  </td>
                </tr>
              )}
              {snap.episodes.map((ep) => (
                <tr key={ep.seq} data-testid={`episode-row-${ep.seq}`} className={`outcome-${ep.outcome}`}>
                  <td>{ep.seq}</td>
                  <td>{ep.drillLabel}（{manifest.drills.find((d) => d.id === ep.drillId)?.toneHz}Hz）</td>
                  <td>{OUTCOME_TEXT[ep.outcome]}</td>
                  <td data-testid={`ep-${ep.seq}-bytes`}>
                    {ep.loadCacheHit ? '0B（缓存命中）' : `${ep.bytesReceived}B`}
                  </td>
                  <td>{ep.loadCacheHit ? '是' : '否'}</td>
                  <td>{ms(ep.clickToOnsetMs)}</td>
                  <td>{ms(ep.readyToOnsetMs)}</td>
                  <td>{ms(ep.oldSoundExitWallMs)}</td>
                  <td>{ep.interruptedPosSec.toFixed(2)}s</td>
                  <td data-testid={`ep-${ep.seq}-marker`}>
                    {ep.expectedResumeHz}Hz / {hz(ep.observedResumeHz)}
                  </td>
                  <td>{ms(ep.rejoinWallMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card" aria-label="保留音频预算与实时监测">
        <h2>④ 保留音频预算与输出实测（AudioWorklet 25ms 一帧）</h2>
        <div className="budget-grid" data-testid="budget">
          <div>
            <span>例行稿缓存</span>
            <strong data-testid="budget-routine">{snap.budget.routineRetained ? '保留 1 份（6.0s 全稿）' : '未保留'}</strong>
          </div>
          <div>
            <span>演练稿缓存（至多 1 份）</span>
            <strong data-testid="budget-drills">
              {snap.budget.drillCache.length ? snap.budget.drillCache.join('、') : '无'}
            </strong>
          </div>
          <div>
            <span>解码后可播放音频总量 / 预算上限</span>
            <strong data-testid="budget-total">
              {snap.budget.totalDecodedBytes} / {snap.budget.limitDecodedBytes} B
              {snap.budget.drillCache.length <= 1 ? ' ✓' : ' ✗'}
            </strong>
          </div>
          <div>
            <span>源音频 PCM 口径 / 上限</span>
            <strong data-testid="budget-source">
              {snap.budget.retainedSourceBytes} / {snap.budget.limitSourceBytes} B
            </strong>
          </div>
        </div>
        <MeterStrip engine={engine} />
      </section>

      <section className="card" aria-label="音频抓取轨迹">
        <h2>⑤ 网络抓取轨迹（字节级计量，含中止）</h2>
        <div className="table-wrap">
          <table className="traces" data-testid="traces">
            <thead>
              <tr>
                <th>文件</th>
                <th>用途</th>
                <th>TTFB</th>
                <th>已收字节</th>
                <th>完整</th>
                <th>中止</th>
              </tr>
            </thead>
            <tbody>
              {snap.traces.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    尚未发起任何音频请求——未点开的稿件不会被取得。
                  </td>
                </tr>
              )}
              {snap.traces.map((t) => (
                <tr key={t.id} data-testid={`trace-row-${t.id}`}>
                  <td>{t.url.replace('./samples/', '')}</td>
                  <td>{t.kind === 'routine' ? '例行稿' : `演练稿 ${t.refId}`}</td>
                  <td>{t.ttfbMs === undefined ? '—' : `${t.ttfbMs.toFixed(0)} ms`}</td>
                  <td data-testid={`trace-bytes-${t.id}`}>{t.bytesReceived}</td>
                  <td>{t.completed ? '是' : '否'}</td>
                  <td>{t.aborted ? '是' : '否'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card" aria-label="事件日志">
        <h2>事件日志</h2>
        <ul className="event-log" data-testid="events">
          {snap.events.map((e, i) => (
            <li key={i}>
              <code>{e.at.toFixed(1)}</code> {e.kind}
              {e.detail ? ` — ${e.detail}` : ''}
            </li>
          ))}
        </ul>
      </section>

      <footer className="footnote">
        自动化核对：<code>npm run build &amp;&amp; npm run test:e2e</code>（Playwright + 本机
        Chromium，自动起停 4Mbps/100ms 成型服务器），机器可读结果见
        <code> scripts/e2e/results/report.json</code>。本台为纯前端静态应用，无测试账号，打开即用。
      </footer>
    </main>
  )
}

function metricClass(value: number | null, limit: number): string {
  if (value === null) return 'metric-pending'
  return value <= limit ? 'metric-ok' : 'metric-bad'
}

function MeterStrip({ engine }: { engine: InsertConsoleEngine }) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const recent = snap.meter.slice(-14)
  const latest = snap.meter[snap.meter.length - 1]
  return (
    <div className="meter-wrap">
      <p className="meter-latest" data-testid="meter-latest">
        {latest
          ? `主频 ${latest.hz.toFixed(0)} Hz｜功率 ${latest.power.toFixed(3)}｜判定 ${latest.band}｜音频时钟窗结束 ${latest.audioEndSec.toFixed(3)}s`
          : '尚无输出帧（点击播放后由 AudioWorklet 上报）'}
      </p>
      <div className="meter-bars" data-testid="meter-bars">
        {recent.map((f, i) => (
          <i
            key={i}
            className={`bar band-${f.band}`}
            title={`${f.at.toFixed(0)}ms ${f.hz.toFixed(0)}Hz ${f.band}`}
            style={{ height: `${Math.min(100, Math.sqrt(f.power) * 180)}%` }}
          />
        ))}
      </div>
    </div>
  )
}
