// 零依赖样本生成器：重建本题同一批“例行稿 + 两条演练稿”合成录音。
// 规格与 /task-input/fixture 附件完全一致：16kHz / 16bit / mono / 恒幅正弦（PEAK=22937）。
//   例行稿 platform-left.wav  6.0s = 300Hz(0–2s) + 400Hz(2–4s) + 500Hz(4–6s)，192044B
//   演练稿 interrupt.wav       0.6s 恒 620Hz，19244B
//   演练稿 interrupt-alt.wav   0.6s 恒 700Hz，19244B
// 所有分界/时长均为整数周期，按样本序号直接合成即可与附件字节一致（可用 cmp 核对）。
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(here, '..', 'public', 'samples')

const SAMPLE_RATE = 16000
// 附件样本的振幅写法为 0.7 * 32767（JS 浮点即 22936.899999999998），
// 配合 Math.round 量化；按此合成与附件三个 wav 逐字节一致（已用 cmp/逐样本核对）。
const PEAK = 0.7 * 32767

function encodeWavPcm16(samples) {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]))), 44 + i * 2)
  }
  return buf
}

function tone(freqHz, seconds) {
  const n = Math.round(SAMPLE_RATE * seconds)
  const out = new Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = PEAK * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE)
  }
  return out
}

// 例行稿：三段各 2 秒，声标 300 / 400 / 500 Hz。
const routineSamples = [
  ...tone(300, 2),
  ...tone(400, 2),
  ...tone(500, 2),
]

const files = [
  { name: 'platform-left.wav', samples: routineSamples, desc: '例行稿 300/400/500Hz 6.0s' },
  { name: 'interrupt.wav', samples: tone(620, 0.6), desc: '演练稿 A 620Hz 0.6s' },
  { name: 'interrupt-alt.wav', samples: tone(700, 0.6), desc: '演练稿 B 700Hz 0.6s' },
]

const manifest = {
  consoleName: '广播插听校听台',
  sampleRate: SAMPLE_RATE,
  networkProfile: { throughputMbps: 4, rttMs: 100 },
  routine: {
    id: 'platform-left',
    file: 'platform-left.wav',
    label: '例行广播 · 甲站常规稿',
    durationSec: 6,
    sizeBytes: 192044,
    segments: [
      { fromSec: 0, toSec: 2, hz: 300, label: '例行声标① 300Hz' },
      { fromSec: 2, toSec: 4, hz: 400, label: '例行声标② 400Hz（甲站 2.00s 分界）' },
      { fromSec: 4, toSec: 6, hz: 500, label: '例行声标③ 500Hz' },
    ],
  },
  drills: [
    { id: 'interrupt', file: 'interrupt.wav', label: '演练稿 A', toneHz: 620, durationSec: 0.6, sizeBytes: 19244 },
    { id: 'interrupt-alt', file: 'interrupt-alt.wav', label: '演练稿 B', toneHz: 700, durationSec: 0.6, sizeBytes: 19244 },
  ],
}

await mkdir(OUT_DIR, { recursive: true })
for (const f of files) {
  const wav = encodeWavPcm16(f.samples)
  await writeFile(join(OUT_DIR, f.name), wav)
  console.log(`${f.name}  ${wav.length}B  ${f.desc}`)
}
await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('manifest.json 已写出')
