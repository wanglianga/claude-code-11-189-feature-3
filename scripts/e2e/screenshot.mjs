// 界面截图（人工复核用）：首屏校听台，以及例行播放中插入演练稿 A 时的彩色监测条。
// 自动起停 4Mbps/100ms 成型服务器，截图写入 scripts/e2e/results/。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const outDir = join(here, 'results')
await mkdir(outDir, { recursive: true })

const srv = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
  stdio: 'ignore',
})
await new Promise((r) => setTimeout(r, 900))
try {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1320, height: 1000 } })
  await page.goto('http://127.0.0.1:8765/', { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="play-routine"]')
  await page.screenshot({ path: join(outDir, 'initial.png'), fullPage: true })

  await page.click('[data-testid="play-routine"]')
  await page.waitForFunction(() => window.__console.getMeter().some((f) => f.band.startsWith('routine-')), null, { timeout: 12000 })
  await page.waitForFunction(() => window.__console.getSnapshot().routinePositionSec >= 0.8, null, { timeout: 12000 })
  await page.click('[data-testid="insert-interrupt"]')
  await page.waitForFunction(() => window.__console.getMeter().some((f) => f.band === 'drill-620'), null, { timeout: 12000 })
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(outDir, 'insert.png'), fullPage: true })

  await browser.close()
  console.log('截图已写出：scripts/e2e/results/initial.png、insert.png')
} finally {
  srv.kill()
}
