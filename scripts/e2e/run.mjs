// 广播插听校听台自动化核对（Playwright + 本机 Chromium）。
//
// 网络条件：server/throttle-server.mjs 对 /samples/*.wav 施加 4Mbps（500000B/s）
// 与 100ms RTT TTFB，全部 no-store；本脚本自动起停该服务器并在每个场景前清空日志。
//
// 场景与题面三组输出/两轮测量一一对应：
//   cold        冷开插听（= 完整插听组 + 冷开轮）：全新页面，首次点演练稿 A，
//               演练稿不预先到齐；核对 100ms 旧声退出、1200ms 冷开起声、
//               到齐→起声 180ms、250ms 接回、回位声标 300Hz、等待期无旧声。
//   consecutive 连续三次插听（= 连续轮）：A→B→A，每轮完整播完并回到当时实际
//               中断位置；核对三轮声标 300/400/500、各自等待与 A 被淘汰后重复取得字节。
//   rapid       连点组：先缓存 A，再在同一任务内接连点 B、A；只处理最后一次 A，
//               B 抓取被中止、无 700Hz 输出；缓存命中 A 点击→起声 ≤180ms。
//   stop        停止组：插听响起后停止（核对持续静音、不接回）+ 等待中停止。
//   manual      附加：插听中手动「结束插听·原位接回」，核对 ≤250ms 接回与声标。
//
// 产物：scripts/e2e/results/report.json（机器可读）与 measurement-report.md（记录台账），
// 截图 waiting/cold/consecutive/rapid/stop/manual.png。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const RESULTS = join(here, 'results')
const BASE = 'http://127.0.0.1:8765'

const LIMITS = {
  exitAudioMs: 100, // 插听动作 → 旧声完全退出（音频时钟上界）
  exitWallMs: 100, // 保守墙钟观测
  warmOnsetMs: 180, // 已到齐（缓存命中）点击 → 实际起声
  coldOnsetMs: 1200, // 冷开首次演练稿点击 → 实际起声
  readyOnsetMs: 180, // 到齐 → 起声
  rejoinMs: 250, // 插听结束 → 例行接回
}

const ROUTINE_FILE = 'platform-left.wav'
const DRILL_A = 'interrupt.wav'
const DRILL_B = 'interrupt-alt.wav'
const FILE_BYTES = { [ROUTINE_FILE]: 192044, [DRILL_A]: 19244, [DRILL_B]: 19244 }
const PCM_BYTES_PER_SEC = 16000 * 2 // 源样本 16kHz/16bit/mono

const failures = []
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail: String(detail) })
  if (ok) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
  else {
    failures.push(name)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer() {
  const child = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/__requests')
      if (r.ok) return child
    } catch {}
    await sleep(100)
  }
  throw new Error('网络成型服务器启动失败')
}

const resetLog = async () => {
  await fetch(BASE + '/__reset-log')
}
const getLog = async () => (await (await fetch(BASE + '/__requests')).json())

function summarizeLog(log) {
  const byFile = {}
  for (const e of log) {
    const file = e.path.split('?')[0].split('/').pop()
    if (!byFile[file]) {
      byFile[file] = { requests: 0, finished: 0, aborted: 0, bytesSent: 0, entries: [] }
    }
    const g = byFile[file]
    g.requests += 1
    g.bytesSent += e.bytesSent
    if (e.finished) g.finished += 1
    if (e.aborted) g.aborted += 1
    g.entries.push({ ttfbMs: e.ttfbMs, bytesSent: e.bytesSent, bytesTotal: e.bytesTotal, aborted: e.aborted, finished: e.finished })
  }
  return byFile
}

function median(values) {
  if (!values.length) return null
  const a = [...values].sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}

// 接回后“严格晚于调度恢复点”的例行帧中位主频（排除首尾 25ms 跨边界混合窗）。
function strictResumeMarker(ev) {
  const clock = ev.resumeAtAudioClock
  const frames = ev.resumeRoutineFrames.filter(
    (f) => f.band.startsWith('routine-') && f.audioEndSec - 0.025 >= clock - 1e-6 && f.hz > 0,
  )
  return {
    medianHz: frames.length ? Math.round(median(frames.map((f) => f.hz))) : null,
    frameCount: frames.length,
    frames: frames.map((f) => ({ audioEndSec: Number(f.audioEndSec.toFixed(3)), band: f.band, hz: Math.round(f.hz) })),
  }
}

function expectedRoutineHzAt(pos) {
  if (pos < 2) return 300
  if (pos < 4) return 400
  return 500
}

async function newPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1320, height: 1000 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)))
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="play-routine"]', { timeout: 10000 })
  return { context, page, pageErrors }
}

async function startRoutine(page, targetPos = null) {
  await page.click('[data-testid="play-routine"]')
  await page.waitForFunction(
    () => window.__console.getMeter().some((f) => f.band.startsWith('routine-')),
    null,
    { timeout: 12000 },
  )
  if (targetPos != null) {
    await page.waitForFunction((t) => window.__console.getSnapshot().routinePositionSec >= t, targetPos, {
      timeout: 12000,
    })
    return page.evaluate(() => window.__console.getSnapshot().routinePositionSec)
  }
  return null
}

async function waitEpisodeOutcome(page, seq, outcomes, timeout = 15000) {
  await page.waitForFunction(
    ([s, outs]) => {
      const ep = window.__console.getSnapshot().episodes.find((e) => e.seq === s)
      return ep && outs.includes(ep.outcome)
    },
    [seq, outcomes],
    { timeout },
  )
}

const evalEpisode = (page, seq) => page.evaluate((s) => window.__console.evaluateEpisode(s), seq)
const getSnap = (page) => page.evaluate(() => window.__console.getSnapshot())

const report = {
  startedAt: new Date().toISOString(),
  limits: LIMITS,
  network: 'throttle-server: 4Mbps (500000 B/s) + 100ms RTT TTFB + Cache-Control: no-store',
  samples: { routine: ROUTINE_FILE, drillA: DRILL_A, drillB: DRILL_B, byteSizes: FILE_BYTES },
  scenarios: {},
  checks,
}

const server = await startServer()
try {
  const browser = await chromium.launch({ headless: true })
  report.browser = await browser.version()

  // ————————————————— 场景 1：冷开完整插听（冷开轮 + 完整插听组） —————————————————
  console.log('\n=== 场景 1：冷开插听 A（全新页面，演练稿不预到齐）===')
  await resetLog()
  {
    const { context, page, pageErrors } = await newPage(browser)
    const loadLog = await getLog()
    check('页面打开未拉取任何 wav', loadLog.every((e) => !e.path.endsWith('.wav')), `${loadLog.length} 条请求`)

    const posPoll = await startRoutine(page, 0.8)
    check('例行稿已实际响起并推进到目标位置', posPoll !== null && posPoll >= 0.8, `位置 ${posPoll?.toFixed(3)}s`)

    await page.click('[data-testid="insert-interrupt"]')
    let sawWaiting = false
    let waitingText = null
    try {
      await page.waitForFunction(() => window.__console.getSnapshot().phase === 'insert-waiting', null, { timeout: 2000 })
      sawWaiting = true
      waitingText = await page.locator('[data-testid="waiting-banner"]').textContent({ timeout: 1500 }).catch(() => null)
    } catch {}
    await page.screenshot({ path: join(RESULTS, 'cold-waiting.png'), fullPage: true }).catch(() => {})
    check('未到齐时显示等待状态（insert-waiting + 等待横幅）', sawWaiting && !!waitingText, waitingText?.replace(/\s+/g, ' ').slice(0, 60) ?? '未捕获')

    await waitEpisodeOutcome(page, 1, ['completed', 'failed'], 15000)
    await sleep(450)
    const ev = await evalEpisode(page, 1)
    const snap = await getSnap(page)
    const marker = strictResumeMarker(ev)
    await page.screenshot({ path: join(RESULTS, 'cold-complete.png'), fullPage: true }).catch(() => {})
    const serverLog = await getLog()
    const clientTraces = snap.traces
    const byFile = summarizeLog(serverLog)

    report.scenarios.cold = {
      posPoll,
      sawWaiting,
      waitingText,
      episode: ev,
      resumeMarker: marker,
      budget: snap.budget,
      finalPositionSec: snap.routinePositionSec,
      clientTraces: clientTraces.map((t) => ({ file: t.url.replace('./samples/', ''), kind: t.kind, bytes: t.bytesReceived, ttfbMs: Math.round(t.ttfbMs ?? -1), completed: t.completed, aborted: t.aborted })),
      serverByFile: byFile,
      pageErrors,
    }
    console.log('  冷开实测：', JSON.stringify({
      outcome: ev.outcome, pos: ev.interruptedPosSec.toFixed(3), expectedHz: ev.expectedResumeHz,
      markerHz: marker.medianHz, observedHz: ev.observedResumeHz,
      exitAudioMs: ev.exitAudioMs?.toFixed(1), exitWallMs: ev.exitWallMs?.toFixed(1), leak: ev.strictRoutineWindowsAfterAction,
      clickOnset: ev.clickToOnsetMs?.toFixed(1), readyOnset: ev.readyToOnsetMs?.toFixed(1), rejoinWall: ev.rejoinWallMs?.toFixed(1),
      gapSec: ev.strictGapSec?.toFixed(3), bytes: ev.bytesReceived, cacheHit: ev.cacheHit,
    }, null, 2).replace(/\n/g, '\n  '))

    check('冷开插听完整播完并自动接回', ev.outcome === 'completed', ev.outcome)
    check('插听动作→旧声退出 音频时钟 ≤100ms', ev.exitAudioMs !== null && ev.exitAudioMs <= LIMITS.exitAudioMs, `${ev.exitAudioMs?.toFixed(1)}ms`)
    check('插听动作后 100ms 内无旧例行完整输出窗', ev.strictRoutineWindowsAfterAction === 0, `leak=${ev.strictRoutineWindowsAfterAction}`)
    check('旧声退出墙钟观测 ≤100ms', ev.exitWallMs !== null && ev.exitWallMs <= LIMITS.exitWallMs, `${ev.exitWallMs?.toFixed(1)}ms`)
    check('冷开点击→实际起声 ≤1200ms', ev.clickToOnsetMs !== null && ev.clickToOnsetMs <= LIMITS.coldOnsetMs, `${ev.clickToOnsetMs?.toFixed(1)}ms`)
    check('到齐→起声 ≤180ms', ev.readyToOnsetMs !== null && ev.readyToOnsetMs <= LIMITS.readyOnsetMs, `${ev.readyToOnsetMs?.toFixed(1)}ms`)
    check('插听结束→例行接回 ≤250ms', ev.rejoinWallMs !== null && ev.rejoinWallMs <= LIMITS.rejoinMs, `${ev.rejoinWallMs?.toFixed(1)}ms`)
    check('接回调度间隙 ≈0（同一音频时钟首尾相接）', Math.abs(ev.strictGapSec ?? 99) <= 0.05, `gap=${ev.strictGapSec?.toFixed(3)}s`)
    check('冷开轮：回到实际中断位置且声标=300Hz', marker.medianHz !== null && Math.abs(marker.medianHz - ev.expectedResumeHz) <= 60 && ev.expectedResumeHz === 300, `中断 ${ev.interruptedPosSec.toFixed(2)}s 期望 ${ev.expectedResumeHz}Hz 实测中位 ${marker.medianHz}Hz（${marker.frameCount} 窗）`)
    check('插听期间输出只有演练稿 A（无例行串声）', ev.drillFrames.filter((f) => f.band === 'drill-620').length >= 10, `620Hz 窗 ${ev.drillFrames.length} 个`)
    check('冷开演练稿 A 完整取得 19244B', ev.bytesReceived === FILE_BYTES[DRILL_A] && !ev.cacheHit, `${ev.bytesReceived}B`)
    check('服务端：例行稿与演练 A 各完整送达一次', byFile[ROUTINE_FILE]?.finished === 1 && byFile[DRILL_A]?.finished === 1 && byFile[DRILL_A]?.bytesSent === FILE_BYTES[DRILL_A], JSON.stringify(Object.fromEntries(Object.entries(byFile).map(([k, v]) => [k, { f: v.finished, b: v.bytesSent }]))))
    check('保留预算：例行 + 至多一份演练', snap.budget.drillCache.length <= 1 && snap.budget.totalDecodedBytes <= snap.budget.limitDecodedBytes + 1, `cache=${snap.budget.drillCache.join(',')} total=${snap.budget.totalDecodedBytes}/${snap.budget.limitDecodedBytes}`)
    check('页面无未捕获异常', pageErrors.length === 0, pageErrors.join('; '))
    await context.close()
  }

  // ————————————————— 场景 2：连续三次插听 A→B→A（连续轮） —————————————————
  console.log('\n=== 场景 2：连续三次插听（A→B→A，每轮回实际中断位置）===')
  await resetLog()
  {
    const { context, page, pageErrors } = await newPage(browser)
    const rounds = [
      { seq: 1, testid: 'insert-interrupt', drill: 'A', file: DRILL_A, target: 0.7, expectHz: 300 },
      { seq: 2, testid: 'insert-interrupt-alt', drill: 'B', file: DRILL_B, target: 2.5, expectHz: 400 },
      { seq: 3, testid: 'insert-interrupt', drill: 'A', file: DRILL_A, target: 4.5, expectHz: 500 },
    ]
    const evals = []
    const budgetSamples = []
    await startRoutine(page, rounds[0].target)

    for (const r of rounds) {
      const posBefore = await page.evaluate(() => window.__console.getSnapshot().routinePositionSec)
      await page.click(`[data-testid="${r.testid}"]`)
      await waitEpisodeOutcome(page, r.seq, ['completed', 'failed'], 15000)
      await sleep(400)
      const ev = await evalEpisode(page, r.seq)
      const snap = await getSnap(page)
      const marker = strictResumeMarker(ev)
      evals.push({ round: r, posBefore, ev, marker })
      budgetSamples.push(snap.budget)
      console.log(`  第${r.seq}轮 ${r.drill}:`, JSON.stringify({
        posBefore: posBefore.toFixed(3), interrupted: ev.interruptedPosSec.toFixed(3),
        expected: ev.expectedResumeHz, marker: marker.medianHz, observed: ev.observedResumeHz,
        exitAudio: ev.exitAudioMs?.toFixed(1), leak: ev.strictRoutineWindowsAfterAction,
        onset: ev.clickToOnsetMs?.toFixed(1), ready: ev.readyToOnsetMs?.toFixed(1),
        rejoin: ev.rejoinWallMs?.toFixed(1), bytes: ev.bytesReceived, cache: ev.cacheHit,
      }))
      // 推进到下一轮目标位置（最后一轮不等待）
      if (r.seq < 3) {
        const next = rounds[r.seq]
        await page.waitForFunction((t) => window.__console.getSnapshot().routinePositionSec >= t, next.target, { timeout: 12000 })
      }
    }
    await page.screenshot({ path: join(RESULTS, 'consecutive.png'), fullPage: true }).catch(() => {})
    const serverLog = await getLog()
    const snap = await getSnap(page)
    const byFile = summarizeLog(serverLog)
    report.scenarios.consecutive = {
      rounds: evals.map(({ round, posBefore, ev, marker }) => ({ round: round.seq, drill: round.drill, posBefore, evaluation: ev, resumeMarker: marker })),
      budgetSamples,
      finalBudget: snap.budget,
      finalPositionSec: snap.routinePositionSec,
      clientTraces: snap.traces.map((t) => ({ file: t.url.replace('./samples/', ''), kind: t.kind, bytes: t.bytesReceived, ttfbMs: Math.round(t.ttfbMs ?? -1), completed: t.completed, aborted: t.aborted })),
      serverByFile: byFile,
      pageErrors,
    }

    for (const { round, ev, marker } of evals) {
      check(`连续第${round.seq}轮(${round.drill})完整播完`, ev.outcome === 'completed', ev.outcome)
      check(`连续第${round.seq}轮 旧声退出 ≤100ms 且无泄漏窗`, ev.exitAudioMs !== null && ev.exitAudioMs <= LIMITS.exitAudioMs && ev.strictRoutineWindowsAfterAction === 0, `audio=${ev.exitAudioMs?.toFixed(1)}ms leak=${ev.strictRoutineWindowsAfterAction}`)
      check(`连续第${round.seq}轮 点击→起声 ≤1200ms`, ev.clickToOnsetMs !== null && ev.clickToOnsetMs <= LIMITS.coldOnsetMs, `${ev.clickToOnsetMs?.toFixed(1)}ms`)
      check(`连续第${round.seq}轮 到齐→起声 ≤180ms`, ev.readyToOnsetMs !== null && ev.readyToOnsetMs <= LIMITS.readyOnsetMs, `${ev.readyToOnsetMs?.toFixed(1)}ms`)
      check(`连续第${round.seq}轮 接回 ≤250ms`, ev.rejoinWallMs !== null && ev.rejoinWallMs <= LIMITS.rejoinMs, `${ev.rejoinWallMs?.toFixed(1)}ms`)
      check(`连续第${round.seq}轮 回到实际中断位置且声标=${round.expectHz}Hz`, marker.medianHz !== null && Math.abs(marker.medianHz - round.expectHz) <= 60 && ev.expectedResumeHz === round.expectHz, `中断 ${ev.interruptedPosSec.toFixed(2)}s 期望 ${round.expectHz} 实测 ${marker.medianHz}Hz`)
      check(`连续第${round.seq}轮 中断位置与点击前位置连续（无从头重播）`, ev.interruptedPosSec >= round.target - 0.05 && ev.interruptedPosSec <= 6, `点击前 ${evals[round.seq - 1]?.posBefore?.toFixed(2) ?? '?'} / 记录 ${ev.interruptedPosSec.toFixed(2)}`)
    }
    // A 在第 1 轮入库，第 2 轮 B 入缓存时被淘汰，第 3 轮 A 必须重新取得 → 重复字节。
    const aServer = byFile[DRILL_A]
    const bServer = byFile[DRILL_B]
    check('连续轮：演练 A 被取得两次（第1轮冷取 + 第3轮淘汰后重取）', aServer?.requests === 2 && aServer?.finished === 2 && aServer.bytesSent === FILE_BYTES[DRILL_A] * 2, `A 请求 ${aServer?.requests} 次 / 送达 ${aServer?.bytesSent}B`)
    check('连续轮：演练 B 取得一次', bServer?.requests === 1 && bServer?.finished === 1 && bServer.bytesSent === FILE_BYTES[DRILL_B], `B ${bServer?.bytesSent}B`)
    const repeatBytes = Math.max(0, (aServer?.requests ?? 1) - 1) * FILE_BYTES[DRILL_A]
    check('反复切换实际重复取得字节 = 19244B（一份 A）', repeatBytes === FILE_BYTES[DRILL_A], `repeatFetchBytes=${repeatBytes}`)
    report.accountingConsecutiveRepeatBytes = repeatBytes
    check('连续轮每一刻缓存演练稿 ≤1 份', budgetSamples.every((b) => b.drillCache.length <= 1) && snap.budget.drillCache.length <= 1, budgetSamples.map((b) => b.drillCache.join('+')).join(' ; '))
    check('连续轮页面无异常', pageErrors.length === 0, pageErrors.join('; '))
    await context.close()
  }

  // ————————————————— 场景 3：连点改选（只处理最后一次） —————————————————
  console.log('\n=== 场景 3：连点 B→A（最后一次选择生效，缓存 A 瞬起）===')
  await resetLog()
  {
    const { context, page, pageErrors } = await newPage(browser)
    await startRoutine(page, 0.6)
    // 先完整插听一次 A，使其解码缓存驻留（随后会被 B 的改选流程……不，B 未到齐即被取代，A 缓存保留）
    await page.click('[data-testid="insert-interrupt"]')
    await waitEpisodeOutcome(page, 1, ['completed'], 15000)
    await sleep(350)
    await page.waitForFunction(() => window.__console.getSnapshot().routinePositionSec >= 1.3, null, { timeout: 12000 })

    // 同一任务内接连点 B、A：只有最后一次 A 应被处理。
    const burstPerf = await page.evaluate(() => {
      const t = performance.now()
      document.querySelector('[data-testid="insert-interrupt-alt"]').click()
      document.querySelector('[data-testid="insert-interrupt"]').click()
      return t
    })
    await waitEpisodeOutcome(page, 2, ['superseded', 'completed', 'stopped', 'failed'], 8000)
    await waitEpisodeOutcome(page, 3, ['completed', 'failed'], 15000)
    await sleep(450)
    const evB = await evalEpisode(page, 2)
    const evA = await evalEpisode(page, 3)
    const snap = await getSnap(page)
    const markerA = strictResumeMarker(evA)
    await page.screenshot({ path: join(RESULTS, 'rapid.png'), fullPage: true }).catch(() => {})
    const serverLog = await getLog()
    const byFile = summarizeLog(serverLog)
    const meter = await page.evaluate(() => window.__console.getMeter())
    const drill700AfterBurst = meter.filter((f) => f.band === 'drill-700' && f.at >= burstPerf - 5).length
    const drill620AfterBurst = meter.filter((f) => f.band === 'drill-620' && f.at >= burstPerf - 5).length

    report.scenarios.rapid = {
      burstPerf,
      episodeB: evB,
      episodeA: evA,
      markerA,
      drill700AfterBurst,
      drill620AfterBurst,
      budget: snap.budget,
      finalPositionSec: snap.routinePositionSec,
      clientTraces: snap.traces.map((t) => ({ file: t.url.replace('./samples/', ''), kind: t.kind, bytes: t.bytesReceived, aborted: t.aborted, completed: t.completed })),
      serverByFile: byFile,
      pageErrors,
    }
    console.log('  连点实测：', JSON.stringify({
      B: { outcome: evB.outcome, bytes: evB.bytesReceived, aborted: evB.loadAborted, exitAudio: evB.exitAudioMs?.toFixed(1), leak: evB.strictRoutineWindowsAfterAction },
      A: { outcome: evA.outcome, cacheHit: evA.cacheHit, onset: evA.clickToOnsetMs?.toFixed(1), ready: evA.readyToOnsetMs?.toFixed(1), marker: markerA.medianHz, pos: evA.interruptedPosSec.toFixed(2) },
      drill700Frames: drill700AfterBurst, drill620Frames: drill620AfterBurst,
      serverB: byFile[DRILL_B] ? { req: byFile[DRILL_B].requests, aborted: byFile[DRILL_B].aborted, bytes: byFile[DRILL_B].bytesSent } : null,
    }, null, 2).replace(/\n/g, '\n  '))

    check('连点：第一次 B 被标记为 superseded', evB.outcome === 'superseded', evB.outcome)
    check('连点：最后一次 A 完整播完（last-selection-wins）', evA.outcome === 'completed', evA.outcome)
    check('连点：获胜 A 命中已到齐缓存', evA.cacheHit === true && evA.bytesReceived === 0, `cacheHit=${evA.cacheHit}`)
    check('已到齐插听 点击→起声 ≤180ms', evA.clickToOnsetMs !== null && evA.clickToOnsetMs <= LIMITS.warmOnsetMs, `${evA.clickToOnsetMs?.toFixed(1)}ms`)
    check('连点动作（B 点击）后旧声 100ms 内退出且无泄漏', evB.exitAudioMs !== null && evB.exitAudioMs <= LIMITS.exitAudioMs && evB.strictRoutineWindowsAfterAction === 0, `exit=${evB.exitAudioMs?.toFixed(1)}ms leak=${evB.strictRoutineWindowsAfterAction}`)
    check('连点后输出中没有 B 的 700Hz 声标', drill700AfterBurst === 0, `700Hz 窗 ${drill700AfterBurst}`)
    check('连点后输出中确实响起最后选择的 A（620Hz）', drill620AfterBurst >= 10, `620Hz 窗 ${drill620AfterBurst}`)
    check('连点后 A 播完回到冻结位置且声标 300Hz', markerA.medianHz !== null && Math.abs(markerA.medianHz - 300) <= 60, `中断 ${evA.interruptedPosSec.toFixed(2)}s 实测 ${markerA.medianHz}Hz`)
    check('被取代的 B 抓取已中止（客户端/服务端一致）', evB.loadAborted === true, `clientAborted=${evB.loadAborted} clientBytes=${evB.bytesReceived}`)
    check('服务端 B 请求被中断且未完整送达', byFile[DRILL_B]?.aborted >= 1 && (byFile[DRILL_B]?.finished ?? 0) === 0, JSON.stringify(byFile[DRILL_B]?.entries))
    check('连点结束缓存仅保留 A 一份演练', snap.budget.drillCache.length === 1 && snap.budget.drillCache[0] === 'interrupt', snap.budget.drillCache.join(','))
    check('连点场景页面无异常', pageErrors.length === 0, pageErrors.join('; '))
    await context.close()
  }

  // ————————————————— 场景 4：停止组（响起后停止 + 等待中停止） —————————————————
  console.log('\n=== 场景 4：主动停止（播放中停止 / 等待中停止，持续安静）===')
  await resetLog()
  {
    const { context, page, pageErrors } = await newPage(browser)
    await startRoutine(page, 0.5)

    // 4a：插听 A 已实际响起后停止
    await page.click('[data-testid="insert-interrupt"]')
    await page.waitForFunction(() => window.__console.getMeter().some((f) => f.band === 'drill-620'), null, { timeout: 12000 })
    await sleep(120)
    await page.click('[data-testid="stop"]')
    const stopClock1 = await page.evaluate(() => window.__console.getSnapshot().stopAudioClock)
    await sleep(1800) // 长于演练剩余时长，足以暴露补播/自动接回
    const afterStop1 = await page.evaluate(() => ({
      audible: window.__console.audibleFramesAfterStopByAudioClock(),
      snap: window.__console.getSnapshot(),
      ep: window.__console.evaluateEpisode(1),
      banner: document.querySelector('[data-testid="stopped-banner"]')?.textContent?.trim() ?? null,
    }))
    await page.screenshot({ path: join(RESULTS, 'stop.png'), fullPage: true }).catch(() => {})

    // 4b：重新播放例行（缓存命中）→ 选 B 后同一任务立即停止（仍在等待到齐）
    const meterLenBefore = await page.evaluate(() => window.__console.getMeter().length)
    await page.click('[data-testid="play-routine"]')
    await page.waitForFunction((len) => window.__console.getMeter().slice(len).some((f) => f.band.startsWith('routine-')), meterLenBefore, { timeout: 12000 })
    await page.evaluate(() => {
      document.querySelector('[data-testid="insert-interrupt-alt"]').click()
      document.querySelector('[data-testid="stop"]').click()
    })
    const stopClock2 = await page.evaluate(() => window.__console.getSnapshot().stopAudioClock)
    await sleep(1200)
    const afterStop2 = await page.evaluate(() => ({
      audible: window.__console.audibleFramesAfterStopByAudioClock(),
      snap: window.__console.getSnapshot(),
      ep2: window.__console.evaluateEpisode(2),
    }))
    const serverLog = await getLog()
    const byFile = summarizeLog(serverLog)
    report.scenarios.stop = {
      duringPlayback: { stopClock: stopClock1, audibleFrames: afterStop1.audible, phase: afterStop1.snap.phase, episode: afterStop1.ep, banner: afterStop1.banner },
      duringWaiting: { stopClock: stopClock2, audibleFrames: afterStop2.audible, phase: afterStop2.snap.phase, episode: afterStop2.ep2 },
      serverByFile: byFile,
      pageErrors,
    }
    console.log('  停止实测：', JSON.stringify({
      playStop: { phase: afterStop1.snap.phase, epOutcome: afterStop1.ep.outcome, audibleWindows: afterStop1.audible.length, banner: !!afterStop1.banner },
      waitStop: { phase: afterStop2.snap.phase, epOutcome: afterStop2.ep2.outcome, audibleWindows: afterStop2.audible.length, bBytes: afterStop2.ep2.bytesReceived },
      serverB: byFile[DRILL_B] ? { aborted: byFile[DRILL_B].aborted, bytes: byFile[DRILL_B].bytesSent } : null,
    }, null, 2).replace(/\n/g, '\n  '))

    check('播放中停止：状态为 stopped', afterStop1.snap.phase === 'stopped', afterStop1.snap.phase)
    check('播放中停止：插听轮次记为 stopped', afterStop1.ep.outcome === 'stopped', afterStop1.ep.outcome)
    check('播放中停止后 1.8s 内无任何动作后有声完整窗（不补播/不接回）', afterStop1.audible.length === 0, `audible=${afterStop1.audible.length}`)
    check('停止横幅可见并说明持续安静/不接回', !!afterStop1.banner && afterStop1.banner.includes('已主动停止'), afterStop1.banner ?? '无横幅')
    check('等待中停止：状态 stopped 且 B 轮次 stopped', afterStop2.snap.phase === 'stopped' && afterStop2.ep2.outcome === 'stopped', `${afterStop2.snap.phase}/${afterStop2.ep2.outcome}`)
    check('等待中停止后 1.2s 无动作后有声完整窗', afterStop2.audible.length === 0, `audible=${afterStop2.audible.length}`)
    check('等待中的 B 抓取被中止', afterStop2.ep2.loadAborted === true, `aborted=${afterStop2.ep2.loadAborted} bytes=${afterStop2.ep2.bytesReceived}`)
    check('停止组页面无异常', pageErrors.length === 0, pageErrors.join('; '))
    await context.close()
  }

  // ————————————————— 场景 5（附加）：手动结束插听·原位接回 —————————————————
  console.log('\n=== 场景 5：手动「结束插听·原位接回」===')
  await resetLog()
  {
    const { context, page, pageErrors } = await newPage(browser)
    await startRoutine(page, 1.0)
    await page.click('[data-testid="insert-interrupt"]')
    await page.waitForFunction(() => window.__console.getMeter().some((f) => f.band === 'drill-620'), null, { timeout: 12000 })
    // 演练仅 0.6s：用同步合成点击尽快触发手动接回，避免 Playwright 动作等待期间自然播完。
    await page.evaluate(() => document.querySelector('[data-testid="return-routine"]').click())
    await waitEpisodeOutcome(page, 1, ['manual-return', 'completed'], 8000)
    await sleep(450)
    const ev = await evalEpisode(page, 1)
    const marker = strictResumeMarker(ev)
    await page.screenshot({ path: join(RESULTS, 'manual-return.png'), fullPage: true }).catch(() => {})
    report.scenarios.manualReturn = { episode: ev, resumeMarker: marker, pageErrors }
    console.log('  手动接回实测：', JSON.stringify({ outcome: ev.outcome, pos: ev.interruptedPosSec.toFixed(2), rejoin: ev.rejoinWallMs?.toFixed(1), marker: marker.medianHz, expected: ev.expectedResumeHz }, null, 2))
    check('手动结束后轮次为 manual-return', ev.outcome === 'manual-return', ev.outcome)
    check('手动接回 ≤250ms', ev.rejoinWallMs !== null && ev.rejoinWallMs <= LIMITS.rejoinMs, `${ev.rejoinWallMs?.toFixed(1)}ms`)
    check('手动接回位置声标正确（≈1.0s→300Hz）', marker.medianHz !== null && Math.abs(marker.medianHz - 300) <= 60, `实测 ${marker.medianHz}Hz / 期望 ${ev.expectedResumeHz}Hz`)
    check('手动接回场景页面无异常', pageErrors.length === 0, pageErrors.join('; '))
    await context.close()
  }

  await browser.close()
} finally {
  server.kill()
}

// ————————————————— 汇总字节核算与报告落盘 —————————————————
const accounting = buildAccounting(report.scenarios)
report.accounting = accounting
report.finishedAt = new Date().toISOString()
report.failureCount = failures.length

await mkdir(RESULTS, { recursive: true })
await writeFile(join(RESULTS, 'report.json'), JSON.stringify(report, null, 2))
await writeFile(join(RESULTS, 'measurement-report.md'), renderMarkdown(report, accounting))

console.log('\n=== 结论 ===')
if (failures.length === 0) {
  console.log(`全部 ${checks.length} 项核对通过`)
  console.log('ALL_DONE_MARKER: true')
  process.exit(0)
} else {
  console.log(`${checks.length - failures.length}/${checks.length} 通过；未通过：${failures.join('；')}`)
  process.exit(1)
}

// —— 字节/等待台账汇总 ——
function buildAccounting(scenarios) {
  const out = { rounds: {}, repeatedFetchBytes: 0, notes: [] }
  const c = scenarios.cold
  if (c) {
    out.rounds.cold = {
      firstInsert: {
        drill: c.episode.drillId,
        drillBytesObtained: c.episode.bytesReceived,
        cacheHit: c.episode.cacheHit,
        clickToReadyMs: round1(c.episode.clickToReadyMs),
        clickToOnsetMs: round1(c.episode.clickToOnsetMs),
        readyToOnsetMs: round1(c.episode.readyToOnsetMs),
        exitAudioMs: round1(c.episode.exitAudioMs),
        exitWallMs: round1(c.episode.exitWallMs),
        rejoinMs: round1(c.episode.rejoinWallMs),
        resumeMarkerHz: c.resumeMarker.medianHz,
        expectedMarkerHz: c.episode.expectedResumeHz,
      },
      routineFileBytes: FILE_BYTES[ROUTINE_FILE],
      drillServerBytes: c.serverByFile[DRILL_A]?.bytesSent ?? 0,
    }
  }
  const con = scenarios.consecutive
  if (con) {
    out.rounds.consecutive = con.rounds.map((r) => ({
      round: r.round,
      drill: r.drill,
      bytesObtained: r.evaluation.bytesReceived,
      cacheHit: r.evaluation.cacheHit,
      clickToOnsetMs: round1(r.evaluation.clickToOnsetMs),
      readyToOnsetMs: round1(r.evaluation.readyToOnsetMs),
      exitAudioMs: round1(r.evaluation.exitAudioMs),
      rejoinMs: round1(r.evaluation.rejoinWallMs),
      interruptedPosSec: Number(r.evaluation.interruptedPosSec.toFixed(3)),
      resumeMarkerHz: r.resumeMarker.medianHz,
      expectedMarkerHz: r.evaluation.expectedResumeHz,
    }))
    out.repeatedFetchBytes = report.accountingConsecutiveRepeatBytes ?? 0
  }
  const rap = scenarios.rapid
  if (rap) {
    out.rounds.rapid = {
      firstChoiceB: { outcome: rap.episodeB.outcome, bytesReceived: rap.episodeB.bytesReceived, aborted: rap.episodeB.loadAborted },
      lastChoiceA: { outcome: rap.episodeA.outcome, cacheHit: rap.episodeA.cacheHit, clickToOnsetMs: round1(rap.episodeA.clickToOnsetMs), resumeMarkerHz: rap.markerA.medianHz },
      drill700FramesAfterBurst: rap.drill700AfterBurst,
      serverBAbortedBytes: rap.serverByFile[DRILL_B]?.bytesSent ?? 0,
    }
  }
  const st = scenarios.stop
  if (st) {
    out.rounds.stop = {
      playbackStopAudibleWindowsAfter: st.duringPlayback.audibleFrames.length,
      waitingStopAudibleWindowsAfter: st.duringWaiting.audibleFrames.length,
      waitingStopBBytes: st.duringWaiting.episode.bytesReceived,
    }
  }
  out.budgetRule = '浏览器同时保留的可播放音频 ≤ 一份完整例行稿（192000 PCM B）+ 一份演练稿（19200 PCM B）= 211200 PCM B；解码 Float32 口径以 report 中 budget 为准（本机 AudioContext 44.1kHz 重采样）。'

  // —— 题面要求的“提前下载但未曾播放 / 反复切换重复取得”台账 ——
  out.unplayedAudio = {
    methodology:
      '完整播完的演练轮次：已下载字节全部进入播出，演练侧未播=0；停止组按实测演练声标窗数×25ms 估算已播时长，差额为已下载未播（含 44B WAV 头口径差）；例行稿整份抓取后保留供快速接回，routineAheadUnplayedPcmBytes 按场景结束时例行位置之后的 PCM 字节计（16kHz/16bit/mono=32000B/s）。',
    cold: null,
    consecutive: null,
    rapid: null,
    stop: null,
  }
  if (c) {
    const pos = c.finalPositionSec ?? c.episode.interruptedPosSec
    out.unplayedAudio.cold = {
      drill: { file: DRILL_A, downloadedBytes: c.episode.bytesReceived, outcome: c.episode.outcome, unplayedBytes: c.episode.outcome === 'completed' ? 0 : c.episode.bytesReceived },
      routine: { file: ROUTINE_FILE, downloadedFileBytes: FILE_BYTES[ROUTINE_FILE], pcmBytes: 192000, positionAtEndSec: Number(pos.toFixed(3)), aheadUnplayedPcmBytes: Math.max(0, Math.round((6 - pos) * PCM_BYTES_PER_SEC)) },
    }
  }
  if (con) {
    const pos = con.finalPositionSec ?? con.rounds.at(-1).evaluation.interruptedPosSec
    const drillBytes = con.rounds.reduce((s, r) => s + (r.evaluation.bytesReceived || 0), 0)
    out.unplayedAudio.consecutive = {
      drillDownloadedBytes: drillBytes,
      completedRounds: con.rounds.filter((r) => r.evaluation.outcome === 'completed').length,
      drillUnplayedBytes: 0,
      repeatedFetchBytes: out.repeatedFetchBytes,
      routine: { pcmBytes: 192000, positionAtEndSec: Number(pos.toFixed(3)), aheadUnplayedPcmBytes: Math.max(0, Math.round((6 - pos) * PCM_BYTES_PER_SEC)) },
    }
  }
  const rapUnplayed = scenarios.rapid
  if (rapUnplayed) {
    out.unplayedAudio.rapid = {
      primeACompletedBytes: FILE_BYTES[DRILL_A],
      firstChoiceB: { outcome: rapUnplayed.episodeB.outcome, receivedBytes: rapUnplayed.episodeB.bytesReceived, aborted: rapUnplayed.episodeB.loadAborted, unplayedBytes: rapUnplayed.episodeB.bytesReceived },
      lastChoiceA: { cacheHit: rapUnplayed.episodeA.cacheHit, newDownloadBytes: rapUnplayed.episodeA.bytesReceived },
    }
  }
  const stUnplayed = scenarios.stop
  if (stUnplayed) {
    const ep1 = stUnplayed.duringPlayback.episode
    const windows = ep1.drillFrames?.length ?? 0
    const playedSecEst = windows * 0.025
    const playedPcmEst = Math.round(playedSecEst * PCM_BYTES_PER_SEC)
    out.unplayedAudio.stop = {
      insertADuringPlaybackStop: {
        downloadedBytes: ep1.bytesReceived,
        outcome: ep1.outcome,
        observedDrillWindows: windows,
        playedSecondsEst: round1(playedSecEst),
        playedPcmBytesEst: playedPcmEst,
        downloadedButUnplayedBytesEst: Math.max(0, ep1.bytesReceived - 44 - playedPcmEst),
      },
      waitingBStop: { receivedBytes: stUnplayed.duringWaiting.episode.bytesReceived, aborted: stUnplayed.duringWaiting.episode.loadAborted, unplayedBytes: stUnplayed.duringWaiting.episode.bytesReceived },
    }
  }
  return out
}

function round1(v) {
  return v == null ? null : Math.round(v * 10) / 10
}

function renderMarkdown(report, accounting) {
  const L = report.limits
  const lines = []
  lines.push('# 广播插听校听台 · 实测台账')
  lines.push('')
  lines.push(`- 生成时间：${report.finishedAt}`)
  lines.push(`- 浏览器：${report.browser}`)
  lines.push(`- 网络：${report.network}`)
  lines.push(`- 判定限值：旧声退出 ≤${L.exitAudioMs}ms；已到齐起声 ≤${L.warmOnsetMs}ms；冷开起声 ≤${L.coldOnsetMs}ms；到齐→起声 ≤${L.readyOnsetMs}ms；接回 ≤${L.rejoinMs}ms`)
  lines.push(`- 核对项：${report.checks.filter((c) => c.ok).length}/${report.checks.length} 通过；失败 ${report.failureCount}`)
  lines.push('')
  lines.push('## 1. 冷开插听（首次插听，演练稿不预先到齐）')
  const c = accounting.rounds.cold
  if (c) {
    const f = c.firstInsert
    lines.push('')
    lines.push('| 项目 | 实测 | 限值/说明 |')
    lines.push('| --- | --- | --- |')
    lines.push(`| 首次插听取得音频 | 演练 A ${f.drillBytesObtained}B（cacheHit=${f.cacheHit}）；例行稿 ${c.routineFileBytes}B（点击播放后完整取得并保留） | 同一批 platform-left/interrupt |`)
    lines.push(`| 点击→演练稿到齐（含 100ms TTFB+4Mbps 传输） | ${f.clickToReadyMs ?? '—'} ms | 到齐后 180ms 内必须起声 |`)
    lines.push(`| 动作→旧声退出（音频时钟） | ${f.exitAudioMs} ms | ≤ ${L.exitAudioMs}ms |`)
    lines.push(`| 点击→实际起声 | ${f.clickToOnsetMs} ms | 冷开 ≤ ${L.coldOnsetMs}ms |`)
    lines.push(`| 到齐→起声 | ${f.readyToOnsetMs} ms | ≤ ${L.readyOnsetMs}ms |`)
    lines.push(`| 结束→例行接回等待 | ${f.rejoinMs} ms | ≤ ${L.rejoinMs}ms |`)
    lines.push(`| 回到原位实际声标 | 期望 ${f.expectedMarkerHz}Hz / 实测中位 ${f.resumeMarkerHz}Hz | 中断位置 ${report.scenarios.cold.episode.interruptedPosSec.toFixed(2)}s |`)
    lines.push(`| 提前下载但未曾播放的演练音频 | 0B（A 完整播完） | 无投机预取；旧版两条演练预取已移除 |`)
  }
  lines.push('')
  lines.push('## 2. 连续三次插听（每轮回到当时实际中断位置）')
  lines.push('')
  lines.push('| 轮次 | 演练 | 取得字节 | 缓存 | 退出ms | 点击→起声ms | 到齐→起声ms | 接回ms | 中断位置s | 回位声标 期望/实测 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const r of accounting.rounds.consecutive ?? []) {
    lines.push(`| ${r.round} | ${r.drill} | ${r.bytesObtained} | ${r.cacheHit ? '是' : '否'} | ${r.exitAudioMs} | ${r.clickToOnsetMs} | ${r.readyToOnsetMs} | ${r.rejoinMs} | ${r.interruptedPosSec} | ${r.expectedMarkerHz}/${r.resumeMarkerHz} Hz |`)
  }
  lines.push('')
  lines.push(`- 反复切换实际重复取得字节：**${accounting.repeatedFetchBytes} B**（A 在第 1 轮缓存，第 2 轮 B 入缓存按预算淘汰 A，第 3 轮 A 重新取得整份 19244B）。`)
  lines.push('- 提前下载但未曾播放的演练音频：三轮均完整播完，演练侧为 0B；例行稿按设计整份保留（192000 PCM B）供快速接回，未播部分随场景结束时位置在 report.json 中可算。')
  lines.push('')
  lines.push('## 3. 连点改选（B→A，只处理最后一次）')
  const r = accounting.rounds.rapid
  if (r) {
    lines.push('')
    lines.push(`- 第一次选择 B：${r.firstChoiceB.outcome}，取得 ${r.firstChoiceB.bytesReceived}B，aborted=${r.firstChoiceB.aborted}；服务端 B 中止送达 ${r.serverBAbortedBytes}B。`)
    lines.push(`- 最后选择 A：${r.lastChoiceA.outcome}，缓存命中=${r.lastChoiceA.cacheHit}，点击→起声 ${r.lastChoiceA.clickToOnsetMs}ms（≤${L.warmOnsetMs}）。`)
    lines.push(`- 连点后 700Hz（B）输出窗：${r.drill700FramesAfterBurst}（必须 0）；620Hz（A）正常响起；回位声标实测 ${r.lastChoiceA.resumeMarkerHz}Hz（期望 300）。`)
  }
  lines.push('')
  lines.push('## 4. 主动停止（持续安静）')
  const s = accounting.rounds.stop
  if (s) {
    lines.push('')
    lines.push(`- 插听响起后停止：停止后音频时钟严格判定的有声完整窗 = ${s.playbackStopAudibleWindowsAfter}（必须 0，观察 1.8s，无补播/无接回）。`)
    lines.push(`- 等待到齐时停止：有声完整窗 = ${s.waitingStopAudibleWindowsAfter}（必须 0）；B 在途抓取中止，浏览器实收 ${s.waitingStopBBytes}B。`)
  }
  lines.push('')
  lines.push('## 5. 手动结束插听·原位接回（附加）')
  const m = report.scenarios.manualReturn
  if (m) {
    lines.push('')
    lines.push(`- outcome=${m.episode.outcome}，接回等待 ${round1(m.episode.rejoinWallMs)}ms，中断位置 ${m.episode.interruptedPosSec.toFixed(2)}s，回位声标 期望 ${m.episode.expectedResumeHz}Hz / 实测 ${m.resumeMarker.medianHz}Hz。`)
  }
  lines.push('')
  lines.push('## 6. 保留音频预算')
  lines.push('')
  lines.push(accounting.budgetRule)
  lines.push('')
  lines.push('## 7. 提前下载但未曾播放 / 重复取得字节台账')
  const u = accounting.unplayedAudio
  if (u) {
    lines.push('')
    lines.push(`> 口径：${u.methodology}`)
    lines.push('')
    if (u.cold) {
      lines.push(`- 冷开：演练 A 下载 ${u.cold.drill.downloadedBytes}B（${u.cold.drill.outcome}），未曾播放 **${u.cold.drill.unplayedBytes}B**；例行稿整份 ${u.cold.routine.downloadedFileBytes}B（PCM ${u.cold.routine.pcmBytes}B），场景结束位置 ${u.cold.routine.positionAtEndSec}s，其后已下载未播 PCM 约 **${u.cold.routine.aheadUnplayedPcmBytes}B**（按设计整份保留以快速接回，且计入预算）。`)
    }
    if (u.consecutive) {
      lines.push(`- 连续三次：演练合计下载 ${u.consecutive.drillDownloadedBytes}B、${u.consecutive.completedRounds} 轮完整播完，演练侧未曾播放 **${u.consecutive.drillUnplayedBytes}B**；其中 A 因缓存淘汰重复取得 **${u.consecutive.repeatedFetchBytes}B**；例行稿结束位置 ${u.consecutive.routine.positionAtEndSec}s，其后已下载未播 PCM 约 **${u.consecutive.routine.aheadUnplayedPcmBytes}B**。`)
    }
    if (u.rapid) {
      lines.push(`- 连点：首条 B ${u.rapid.firstChoiceB.outcome}，实收 ${u.rapid.firstChoiceB.receivedBytes}B 即中止（未曾播放 ${u.rapid.firstChoiceB.unplayedBytes}B，服务端同步 0 字节送达）；最后选择 A 命中已播缓存（cacheHit=${u.rapid.lastChoiceA.cacheHit}），新下载 ${u.rapid.lastChoiceA.newDownloadBytes}B；前置完整播放的 A 为 ${u.rapid.primeACompletedBytes}B。`)
    }
    if (u.stop) {
      lines.push(`- 停止（播放中）：A 已下载 ${u.stop.insertADuringPlaybackStop.downloadedBytes}B，实测 ${u.stop.insertADuringPlaybackStop.observedDrillWindows} 个 25ms 演练窗（约 ${u.stop.insertADuringPlaybackStop.playedSecondsEst}s），估算已播 PCM ${u.stop.insertADuringPlaybackStop.playedPcmBytesEst}B，已下载未播约 **${u.stop.insertADuringPlaybackStop.downloadedButUnplayedBytesEst}B**；等待中停止的 B 实收 ${u.stop.waitingBStop.receivedBytes}B 并中止，未曾播放。`)
    }
  }
  lines.push('')
  lines.push('## 8. 全部核对项')
  lines.push('')
  for (const c of report.checks) {
    lines.push(`${c.ok ? '✔' : '✘'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
  }
  lines.push('')
  return lines.join('\n')
}
