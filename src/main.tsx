import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { InsertConsoleEngine } from './audio/insert-engine'
import type { ConsoleManifest, DrillId } from './audio/types'
import './style.css'

async function bootstrap() {
  // 清单体积小且不做网络成型，先呈现校听台与稿件声标说明。
  const manifest = (await fetch('./samples/manifest.json', { cache: 'no-store' }).then((r) => r.json())) as ConsoleManifest
  const engine = new InsertConsoleEngine(manifest)
  // 自动化校听与控制台复核入口（Playwright 通过 window.__console 取严格计量）。
  ;(window as unknown as { __console: InsertConsoleEngine }).__console = engine

  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <App engine={engine} manifest={manifest} />
    </StrictMode>,
  )

  // 点击事件在 React 之外统一派发：按钮禁用态由 React 快照控制，这里二次拦截 disabled。
  document.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-testid]')
    if (!btn || btn.disabled) return
    const testid = btn.dataset.testid
    if (testid === 'play-routine') void engine.startRoutine()
    else if (testid === 'insert-interrupt') void engine.selectInsert('interrupt' as DrillId)
    else if (testid === 'insert-interrupt-alt') void engine.selectInsert('interrupt-alt' as DrillId)
    else if (testid === 'return-routine') engine.returnToRoutine()
    else if (testid === 'stop') engine.stop()
  })
}

void bootstrap()
