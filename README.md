# 广播插听校听台（临时插听 · 原位回听）

车站值班员在例行广播中间插听演练稿的同一校听台：点选两条演练稿之一后，**例行稿立即让出唯一输出**（旧声在 100ms 内完全退出，绝不与演练声混播）；演练稿可能仍在传输，未到齐时显示等待且等待期间不冒出任何旧声；演练结束（或手动结束）后，例行稿从**当初实际中断的音频位置**精确续播，而不是从头重播。接连改选两条演练稿时只处理最后一次选择；主动停止后全部声源停止、在途抓取中止，且一直保持安静、不自动接回。

技术栈：React 19 + TypeScript + Vite 6，纯前端单页应用 + 零依赖 Node 静态服务器（内置 4Mbps / 100ms 网络成型与字节日志），Playwright + 本机 Chromium 做自动化校听。**无后端账号体系，没有测试账号，打开即用；音频起声需要一次真实点击（浏览器自动播放策略），页面上所有操作都是按钮点击。**

本题样本取自任务附件 `/task-input/fixture.zip` 的同一批录音，仓库内 `public/samples/` 即该批文件，`scripts/generate-samples.mjs` 按附件合成公式重建，三个 wav 与附件**逐字节一致**（已用 `cmp` 与逐样本比对验证）。

## 1. 题面要求与实现对照

| 题面要求 | 实现方式 | 最近一次 67 项全绿运行实测 |
| --- | --- | --- |
| 同一校听台交付临时插听与原位回听 | 单页控制台：播放例行稿、演练 A/B 两个插听按钮、「结束插听·原位接回」、停止；插听自然播完或手动结束都走原位续播 | 5 个场景全部通过 |
| 插听占用唯一输出，旧声不与新声混在一起 | 每次插听点击在**同一事件任务**内先 `stopAllSources()`（停例行源/上一条演练源/尚未触发的接回调度源），音频图只有 `源 → output-meter(Worklet) → destination` 一条旁路监测链 | 动作后 100ms 区间内例行声标完整窗 **0**；插听区间仅演练声标帧 |
| 插听动作到旧声完全退出 ≤ 100ms（Chromium） | 同步 `AudioBufferSourceNode.stop()`，动作时刻记录 AudioContext 时钟；按音频时钟严格判定（窗起点晚于动作的完整窗才算动作后渲染），并取尾窗结束时刻/消息到达做上下界 | 音频时钟尾窗 **0–14.5ms**；墙钟尾窗到达 **12–16ms**；泄漏窗 0 |
| 已到齐插听：点击→实际起声 ≤ 180ms | 演练 buffer 缓存命中时零网络，`start(currentTime+20ms)` 调度；以首个匹配声标 Worklet 帧计到达 | 连点组获胜的缓存 A：**43.1ms**（多次运行 34–46ms） |
| 首次冷开不要求演练预到齐；可播放后 180ms 内响起；点击→起声 ≤ 1.2s | 点击后才发起抓取（无投机预取），流式收字节→`decodeAudioData`→立即调度；到齐→起声单独计量 | 冷开点击→到齐 146.2ms；点击→起声 **169.9ms**（限值 1200）；到齐→起声 **23.6ms**（限值 180） |
| 未到齐可显示等待，期间不能冒出任一旧声 | 状态机 `insert-waiting` + 橙色等待横幅（含 spinner）；例行源在点击瞬间已停，等待期输出静音；Worklet 每 25ms 上报功率/主频 | 冷开运行捕获到等待横幅与「中断冻结于 0.85s」；等待期例行帧 0 |
| 结束插听后例行稿 250ms 内接回 | 自然播完采用**同一 AudioContext 时钟首尾调度**：例行恢复源 `start(drillStart + drill.duration, interruptedPos)`，与演练尾点精确相接，不依赖 `onended` 回调；手动接回则立即以冻结位置新建源 | 接回墙钟等待 **19.4–44.4ms**（限值 250）；调度间隙 `|gap| ≤ 0.02s` |
| 每轮回到当时实际中断的例行位置 | 中断位置 `pos = offset + (ctx.currentTime - startAt)` 冻结；恢复 offset 即该值；用例行稿 ground-truth 分段声标核对回位实际频率 | 三轮连续：中断 0.77/2.58/4.56s → 回位实测中位 **300/400/500Hz**，与期望逐一相等；冷开 0.85s→300Hz；手动 1.06s→300Hz |
| 接连改选两条插听只处理最后一次 | 全局单调 `token` + 每选择 `seq`：新点击使旧流程失效——旧抓取 `AbortController.abort()`、旧源/接回调度停止、过期续体只记 `superseded` 不起声 | 连点 B→A（同一 evaluate 任务内两次同步 click）：B=`superseded`、实收 0B、服务端 0 字节中止；输出 700Hz 窗 **0**，最后选择 A（缓存）43.1ms 起声并完整播完 |
| 主动停止后一直保持安静 | `stop()` 递增 token、中止全部抓取、`stopAllSources()`（含未来才触发的接回源）、清空恢复引用；任何 `onended` 都先置空，无自动续播路径 | 播放中停止后观察 1.8s、等待中停止后观察 1.2s：音频时钟严格判定动作后有声完整窗均 **0**；状态 `stopped` + 红色提示横幅 |
| 演练稿有时还在传输；例行稿插听时保留以便快速接回 | 例行稿解码 buffer 在首次播放后常驻内存；演练稿按需抓取，到齐后入缓存 | 接回全部使用已解码例行 buffer，无需重新下载 |
| 浏览器同时保留的可播放音频 ≤ 一份完整例行稿 + 其中一份演练稿 | 缓存策略：`routineBuffer` 一份 + `drillBuffers` Map 至多一份（入新演练前淘汰另一份；被取代/中止的解码结果丢弃不入缓存）；界面与 `report.json` 实时给出字节预算 | 各检查点 `drillCache.length ≤ 1`；PCM 口径保留 ≤ **211200B**（例行 192000 + 演练 19200）；本机 Chromium 44.1kHz 解码 Float32 口径上限 1,164,240B，实测恰为该值 |
| 4Mbps、100ms 往返下测冷开与连续三次 | `server/shape-audio.mjs` 以 8KiB/16ms 节拍匀速推送（500000B/s），所有 wav TTFB=100ms，`Cache-Control: no-store`；e2e 用全新 BrowserContext 隔离冷开 | 见第 6 节两轮台账；服务端日志与浏览器字节计量交叉一致 |
| 记录提前下载但未曾播放的音频、反复切换重复取得字节、接回等待 | 引擎逐请求/逐轮记录轨迹与事件；e2e 汇总 `report.json` 与 `measurement-report.md` 第 7 节台账 | 连续轮 A 被淘汰后重取，重复取得 **19244B**；完整播完轮演练未播 0B；停止组已下载未播约 12800B（估算）；各轮接回等待齐全 |
| 核对完整插听、连点、停止三组实际输出，记录首次/反复插听的音频、等待、回位声标 | 5 个 Playwright 场景、67 项断言、5 张证据截图 + 机器报告 | `scripts/e2e/results/report.json`、`measurement-report.md`、`*.png` |
| 一键启动的 Dockerfile / Compose | 多阶段 Dockerfile（构建期 `gen:samples` + `build`，运行期仅 node + `release/` + `server/`），`docker-compose.yml` 映射 8765 | 配置已交付；本验证容器无 docker CLI/守护进程，**未实际构建镜像**，宿主等价命令全部跑通（见第 8 节验证声明） |
| 前端/全栈形态不要求 Swagger/OpenAPI | 纯前端静态应用，无后端 API（仅本机成型服务器的只读计量接口） | 按任务约定不提供 Swagger |

## 2. 同一批样本与声标

16kHz / 16bit / mono 恒幅合成纯音（振幅 `0.7×32767`，与附件同一合成公式），由 `scripts/generate-samples.mjs` 零依赖生成：

| 文件 | 角色 | 结构 / 声标 | 时长 | 文件字节 |
| --- | --- | --- | --- | --- |
| `platform-left.wav` | **例行稿**（甲站常规稿） | 0–2s `300Hz` → 2–4s `400Hz`（甲站 2.00s 分界）→ 4–6s `500Hz` | 6.0s | 192044 |
| `interrupt.wav` | **演练稿 A** | 整段恒 `620Hz` | 0.6s | 19244 |
| `interrupt-alt.wav` | **演练稿 B** | 整段恒 `700Hz` | 0.6s | 19244 |

声标用于机读核对实际播出：`public/worklet/output-meter.js` 每 25ms 输出一窗（功率 + 平均过零周期估算主频 + AudioContext 帧时钟），引擎据此把帧判定为 `routine-300/400/500`、`drill-620/700`、`silent`、`unknown`。

> 附件 README 还提到 R1/R2、双站对照、波形录音、八份历史样本等扩展场景；本题（feature-3）对应附件 `src/workbench.ts` 的 case 3 插听场景，因此本台只交付上述同一批例行稿 + 两条演练稿。

## 3. 本地启动

需要 Node.js 22（仓库在容器内 `/opt/node-22/bin/node` v22.14.0、npm 10.9.2 验证；系统 Node 22 亦可）。

```sh
npm ci
npm run gen:samples        # 生成/校验 public/samples 下三个 wav 与 manifest.json（仓库已附带同批文件，可重复生成）
```

### 方式 A：开发态（Vite dev，网络成型插件同样生效）

```sh
npm run dev                # http://127.0.0.1:5173/
# /samples/*.wav 由 vite-plugin-shaped-audio.ts 施加与生产一致的 4Mbps/100ms 成型
```

### 方式 B：静态发布版（推荐的验收形态）

```sh
npm run build              # tsc --noEmit 类型检查 + vite build，产物在 release/
npm run serve:release      # node server/throttle-server.mjs，托管 release/ 并成型网络
# 打开 http://127.0.0.1:8765/
```

成型服务器另暴露两个只读接口：`GET /__requests`（音频请求、TTFB、已送字节、中止/完成日志）、`GET /__reset-log`（清空日志，供自动化分场景计数）。普通静态服务器也能托管 `release/`，但会失去 4Mbps/100ms 网络成型与字节日志。

### 方式 C：Docker 一键启动

```sh
docker compose up --build
# 打开 http://127.0.0.1:8765/
```

多阶段构建：构建期 `npm ci`（跳过 Playwright 浏览器下载）→ `gen:samples`（重建与附件逐字节一致的样本）→ `vite build`；运行期镜像仅含 `node:22-alpine`、`release/` 与零依赖 `server/`，以 `HOST=0.0.0.0 PORT=8765` 启动。

## 4. 手动验证方式（值班员视角）

1. 打开页面，确认首屏三张样本卡列出例行稿三段声标与演练 A/B；此时「临时插听」按钮禁用（必须先有例行播放会话）。
2. 点「▶ 播放例行稿」：状态变为「例行广播播放中」，位置条推进，监测条出现青色 `routine-300` 柱；网络轨迹出现 `platform-left.wav`（TTFB≈100ms，192044B 完整）。
3. 在例行稿约 0.8s（300Hz 段）点「临时插听 · 演练稿 A（620Hz）」：
   - 点击后旧例行声**立即消失**，状态先显示「演练稿等待到齐（输出静默）」与橙色等待横幅（冷开时约 150ms 内到齐）；
   - 随后响起 620Hz 恒音，监测条变为橙色 `drill-620`；状态面板的「动作→旧声退出 / 点击→起声 / 到齐→起声」给出绿色实测值。
4. 0.6s 演练播完后，例行稿自动从**中断位置**继续：位置从冻结值继续推进，监测条回到青色且主频为该位置对应的 300/400/500Hz——不会回到 0 从头播。轮次表新增一行，结果「完整播完·原位接回」，并列出取得字节、各等待、`期望/实测` 回位声标与接回等待。
5. 再依次在约 2.5s、4.5s 处插听 B（700Hz）、A（620Hz）：每轮都回到各自中断位置，回位声标分别为 400/500Hz。
6. 连点测试：例行播放中先完整听一次 A（建立缓存），然后快速连点「演练稿 B」再点「演练稿 A」：只听到 A（620Hz），B 不发声；轮次表中 B 为「被最后一次改选取代」且抓取中止，A 显示缓存命中、起声约几十毫秒。
7. 任一时点「■ 停止（保持安静）」：声音立即中断，出现红色停止横幅；等待 1–2 秒确认没有补播、没有自动接回；状态为「已停止 · 保持安静」。重新点「播放例行稿」才会开启新会话（从 0 开始）。
8. 插听进行中点「⏏ 结束插听 · 原位接回例行」：演练立即中止，例行在冻结位置几十毫秒内接回。
9. 查看「保留音频预算」面板与「网络抓取轨迹」表：缓存演练稿至多 1 份；每个文件的 TTFB/字节/完整/中止可与服务器 `/__requests` 交叉核对。

## 5. 自动化校听（67 项核对，5 个场景）

```sh
npm run build          # 先构建 release/
npm run test:e2e       # Playwright 驱动本机 Chromium，自动起停 throttle-server
npm run shot           # 另出 initial.png / insert.png 人工复核截图
```

脚本用**全新 BrowserContext** 跑 5 个场景、每个场景前清空服务端日志，机器可读结果写入 `scripts/e2e/results/report.json`，人读台账写入 `scripts/e2e/results/measurement-report.md`，证据截图为 `cold-waiting.png / cold-complete.png / consecutive.png / rapid.png / stop.png / manual-return.png / initial.png / insert.png`。最近一次在本容器（Node v22.14.0、Playwright 1.65.2、缓存 Chromium 159.0.8154.6）运行：**67/67 通过，退出码 0**。

### 5.1 场景与题面三组输出 / 两轮测量的对应

| 脚本场景 | 对应题面 | 页面操作 | 核心断言 |
| --- | --- | --- | --- |
| `cold` | 冷开插听轮 + 完整插听组 | 新页面播例行 → 位置≈0.85s 点 A（冷取，不预到齐）→ 完整播完 | 等待横幅出现；退出≤100ms 且泄漏窗 0；点击→起声≤1200；到齐→起声≤180；接回≤250；回位 300Hz；A 完整 19244B；预算 |
| `consecutive` | 连续三次插听轮 | A@≈0.77s → B@≈2.58s → A@≈4.56s，每轮完整 | 三轮 outcome=completed；回位声标 300/400/500；位置连续非从头；A 被取 2 次（重复 19244B）；每刻缓存≤1 份 |
| `rapid` | 连点组 | 先完整 A 建缓存 → 同一 evaluate 任务内连点 B、A | B=superseded 且 abort（客户端/服务端一致 0B）；A=completed 缓存命中，起声 43.1ms≤180；700Hz 窗=0、620Hz 窗≥10；回位 300Hz |
| `stop` | 停止组 | 4a：A 响起后点停止，观察 1.8s；4b：重播例行后在同一任务点 B+停止（等待中停止），观察 1.2s | 两次停止后音频时钟严格判定有声完整窗=0；状态 stopped；轮次 stopped；B 抓取中止；横幅可见 |
| `manualReturn` | 原位回听的手动路径（附加） | A 响起后立即点「结束插听·原位接回」 | outcome=manual-return；接回 35.0ms≤250；回位 300Hz |

### 5.2 最近一次全绿运行的实测数值（`measurement-report.md` 摘录）

**冷开插听（首次插听，演练稿不预先到齐）**

| 指标 | 实测 | 限值 |
| --- | --- | --- |
| 点击→演练稿到齐（100ms TTFB + 4Mbps 传输 + 解码） | 146.2 ms | — |
| 插听动作→旧声退出（音频时钟尾窗） | 5.8 ms | ≤ 100 ms |
| 旧声退出墙钟观测（尾窗消息到达） | 13.1 ms 量级（多次运行 12–16ms） | ≤ 100 ms |
| 点击→实际起声 | 169.9 ms（多次运行 165–288ms） | ≤ 1200 ms |
| 到齐→起声 | 23.6 ms（多次运行 21–49ms） | ≤ 180 ms |
| 结束→例行接回等待 | 20.0 ms（多次运行 0.9–44ms） | ≤ 250 ms |
| 回位声标（中断 0.85s） | 期望 300Hz / Worklet 中位 300Hz（17 窗） | 与实际中断位置一致 |
| 首次取得音频 | 演练 A 19244B 完整；例行稿 192044B 完整并保留 | 同一批样本 |
| 提前下载但未曾播放的演练音频 | **0B**（A 完整播完；无投机预取） | — |

**连续三次插听（每轮回到当时实际中断位置）**

| 轮 | 演练 | 取得字节 | 旧声退出(ms) | 点击→起声(ms) | 到齐→起声(ms) | 接回(ms) | 中断位置(s) | 回位声标 期望/实测 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | A（冷取） | 19244 | 0 | 180.9 | 35.3 | 19.4 | 0.769 | 300/300 Hz |
| 2 | B（冷取） | 19244 | 8.7 | 167.4 | 22.0 | 30.1 | 2.579 | 400/400 Hz |
| 3 | A（淘汰后重取） | 19244 | 11.6 | 192.4 | 49.1 | 30.2 | 4.557 | 500/500 Hz |

- **反复切换实际重复取得字节：19244B**。第 1 轮 A 入缓存；第 2 轮 B 到齐后按「至多一份演练」预算淘汰 A；第 3 轮再选 A 时缓存已无，按 `no-store` 重新取得整份 A（服务端日志：`interrupt.wav` 完成 2 次共 38488B，`interrupt-alt.wav` 完成 1 次 19244B）。
- 三轮演练均完整播完，**演练侧提前下载但未曾播放 = 0B**；例行稿按设计整份保留（PCM 192000B），场景结束时例行位置 5.19s，其后已下载未播 PCM 约 25998B（属快速接回保留量，计入预算而非浪费）。

**连点 / 停止 / 手动接回**

- 连点 B→A：B `superseded`、客户端 `loadAborted=true`、实收 0B，服务端条目 `{ttfbMs:100, bytesSent:0, aborted:true}`；获胜 A 缓存命中，点击→起声 **43.1ms**；700Hz 输出窗 0，620Hz 窗 23 个；A 播完回到 1.32s 冻结位置，实测 300Hz。
- 停止：播放中停止后 `audibleFramesAfterStopByAudioClock()` = 0（观察 1.8s）；等待中停止后 = 0（观察 1.2s）；两次状态均 `stopped`。播放中停止的 A 已下载 19244B，实测约 8 个演练窗（≈0.2s），估算已播 PCM 6400B、已下载未播约 **12800B**（报告台账按窗数估算，含 WAV 头口径差）；等待中停止的 B 实收 0B。
- 手动结束插听：`manual-return`，接回 35.0ms，中断 1.06s，回位 300Hz。

### 5.3 时钟域与判定方法

AudioWorklet 窗长 25ms，上报 `audioEndSec = currentFrame/sampleRate`。动作瞬间在途的最后一个窗可能在动作之后才把消息送到主线程，若用 `performance.now()` 判会误报串声。因此严格核对一律用 **AudioContext 音频时钟**：只有窗起点（`audioEndSec - 0.025`）晚于动作时刻的完整窗才计为动作后渲染；`report.json` 同时保留 performance 时钟原始计数与全部帧供复核。

## 6. 网络成型与计量

- `server/shape-audio.mjs`（生产服务器与 Vite 插件共用）：4Mbps = 500000B/s，8KiB 块按 16ms 节拍推送；所有 `/samples/*.wav` 的 TTFB 基线 100ms（即 100ms 往返）；响应头 `Cache-Control: no-store` 与 `X-Shaped-TTFB-ms`。
- 客户端 `InsertConsoleEngine` 对每个请求用 `ReadableStream` 逐块计数并写入轨迹（TTFB、已收字节、完成/中止）；被令牌取代或停止时立即 `AbortController.abort()`，服务端 `req.close` 收口并记录实际 `bytesSent`，两端字节可交叉核对。
- 物理时序（4Mbps）：演练稿 19244B 正文约 32ms 推完，冷开点击→到齐约 146ms；例行稿 192044B 正文约 368ms，首次播放约 0.5s 起声（题面未对例行稿首次起声设限）。

## 7. 目录结构

```
├── Dockerfile / docker-compose.yml / .dockerignore   # 一键容器交付
├── index.html / vite.config.ts / tsconfig.json
├── vite-plugin-shaped-audio.ts        # dev 态与生产一致的网络成型中间件
├── public/
│   ├── samples/                       # 同一批附件样本（与 fixture 逐字节一致）+ manifest.json
│   └── worklet/output-meter.js        # 25ms 输出窗：功率/主频/音频时钟
├── src/
│   ├── main.tsx                       # 启动、manifest 加载、testid 事件统一派发、window.__console 调试入口
│   ├── App.tsx                        # 校听台界面（控制/状态/轮次台账/预算/监测/轨迹/日志）
│   ├── style.css
│   └── audio/
│       ├── types.ts                   # 领域类型与 EpisodeEvaluation 核对 DTO
│       └── insert-engine.ts           # 单输出仲裁、令牌 last-wins、位置冻结/时钟接回、缓存预算、严格计量
├── server/
│   ├── shape-audio.mjs / shape-audio.d.mts  # 4Mbps/100ms 成型 + 请求日志（dev/prod 共用）
│   └── throttle-server.mjs            # 零依赖静态发布服务器 + /__requests、/__reset-log
├── scripts/
│   ├── generate-samples.mjs           # 零依赖样本生成器（附件同公式，可逐字节复现）
│   └── e2e/
│       ├── run.mjs                    # 5 场景 67 项核对 + report.json + measurement-report.md
│       ├── screenshot.mjs             # 界面截图
│       └── results/                    # 报告与证据截图（运行产物）
└── release/                           # npm run build 产物（静态发布版，不入库）
```

## 8. 验证声明（只描述实际执行过的验证）

- 已执行：`/opt/node-22/bin/npm ci`（72 包，成功）；`npm run gen:samples` 并 `cmp` 确认三个 wav 与 `/task-input/fixture.zip` 解包样本**逐字节一致**；`npm run build`（`tsc --noEmit` + vite build）多次通过；`npm run test:e2e` 多轮运行，最终一轮 **67/67 通过、退出码 0**（Node v22.14.0、Playwright 1.65.2、本机缓存 Chromium 159.0.8154.6，headless）；`npm run shot` 成功产出截图。
- 已用 `curl` 直连成型服务器核对 TTFB/传输时长与 `/__requests` 日志；所有时序断言数值来自 Playwright 页面内 `window.__console.evaluateEpisode(seq)` 与 Worklet 帧，落盘于 `scripts/e2e/results/report.json`。
- **未执行 Docker 镜像构建/容器运行**：当前验收容器内没有 `docker` CLI 与守护进程（`docker: command not found`）。Dockerfile/Compose 按宿主等价路径验证（同样的 `npm ci` → `gen:samples` → `build` → `node server/throttle-server.mjs` 链路已完整跑通，e2e 正是驱动该服务器）。在有 Docker 的环境执行 `docker compose up --build` 即可复现。
- 样本为合成纯音声标，用于机读核对实际试听输出，不是正式人声广播；计时数值随机器负载有几十毫秒波动，但所有限值均有数量级余量（最紧的退出/起声/接回预算实测也仅占限值的一小部分）。
- 本项目为前端/全静态形态，按任务约定不提供 Swagger/OpenAPI。
