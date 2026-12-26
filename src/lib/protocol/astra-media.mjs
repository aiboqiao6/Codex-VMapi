import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { audioPart } from '../transport/codex-app-server-contract.mjs'

const worker = fileURLToPath(new URL('../../../scripts/astra-video.py', import.meta.url))
const binary = '/usr/local/libexec/vm2api/ffmpeg'
const limit = 32 * 1024 * 1024
const failure = (message, status = 400) => Object.assign(new Error(message), {
  code: status === 503 ? 'media_unavailable' : 'invalid_media', status,
})
let decoding = 0

// No account mounts, proxy, network or credentials. The worker also enforces its own deadlines.
export async function decodeVideo(bytes, signal) {
  if (decoding >= 2) throw failure('视频处理繁忙，请稍后重试', 503)
  decoding++
  try {
    const result = await new Promise((resolve, reject) => {
      const child = execFile('docker', ['run', '--rm', '--pull=never', '-i', '--network=none',
        '--user=10099:987', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--pids-limit=64', '--cpus=1.5', '--memory=512m', '--memory-swap=512m',
        '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m', '--log-driver=none',
        '--mount', 'type=bind,src=' + binary + ',dst=/ffmpeg,readonly',
        '--mount', 'type=bind,src=' + worker + ',dst=/worker.py,readonly',
        '--entrypoint=python3', 'vm2api-codex-browser:20261107-ip-clipboard', '-I', '/worker.py'],
      { signal, timeout: 35000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
      child.stdin.on('error', reject)
      child.stdin.end(bytes)
    })
    return JSON.parse(result)
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (error.code === 2) throw failure('视频解码失败，请使用 120 秒以内的有效 MP4、MOV、WebM 或 AVI')
    console.warn('[astra-media]', { code: error.code || 'decoder_error' })
    throw failure('视频解码服务不可用', 503)
  } finally { decoding-- }
}

function videoBytes(part) {
  const nested = part.input_video
  let url = part.video_url?.url ?? part.video_url
  if (nested != null) {
    if (url != null || typeof nested.format !== 'string' || typeof nested.data !== 'string')
      throw failure('input_video 需要唯一的 data 和 format')
    url = 'data:video/' + nested.format + ';base64,' + nested.data
  }
  if (typeof url !== 'string' || !/^data:video\/(mp4|webm|quicktime|mov|avi|x-msvideo);base64,/i.test(url))
    throw failure('视频需要内联 data:video URL')
  const data = url.slice(url.indexOf(',') + 1)
  if (data.length > limit) throw failure('视频不能超过 24 MiB', 413)
  if (!data || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw failure('视频 Base64 无效')
  return Buffer.from(data, 'base64')
}

function videoParts({ frames, audio }) {
  if (!Array.isArray(frames) || !frames.length || frames.length > 16) throw failure('视频没有可用画面')
  const parts = []
  for (const { time, jpeg } of frames) {
    if (!Number.isFinite(time) || typeof jpeg !== 'string' || !jpeg) throw failure('视频帧无效')
    parts.push({ type: 'input_text', text: '[Video sample ' + time + 's]' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,' + jpeg })
  }
  if (audio) parts.push(audioPart({ input_audio: { data: audio, format: 'wav' } }))
  return parts
}

/** Expand once before account selection so failover and history replay see identical content. */
export async function prepareAstraMedia(body, { signal, decode = decodeVideo } = {}) {
  if (!Array.isArray(body.input)) return body
  let input, size = 0, count = 0
  for (const [index, item] of body.input.entries()) {
    const tool = ['function_call_output', 'custom_tool_call_output'].includes(item?.type)
    const field = tool ? 'output' : 'content'
    const content = item?.[field]
    if (!Array.isArray(content)) continue
    let expanded
    for (const [i, part] of content.entries()) {
      if (!['input_audio', 'input_video', 'audio_url', 'video_url'].includes(part?.type)) {
        expanded?.push(part)
        continue
      }
      if (body.model !== 'gpt-6.3-astra' || (!tool && item.role !== 'user'))
        throw failure('音视频仅支持 gpt-6.3-astra 用户消息或工具结果')
      signal?.throwIfAborted()
      expanded ??= content.slice(0, i)
      if (part.type.includes('audio')) {
        const audio = audioPart({ ...part, audio_url: part.audio_url?.url ?? part.audio_url })
        if (tool && audio.file_id) throw failure('工具音频需要内联数据')
        size += audio.audio_url?.length || 0
        expanded.push(audio)
      } else {
        if (++count > 3) throw failure('单次请求最多处理 3 个视频', 413)
        const bytes = videoBytes(part)
        size += Math.ceil(bytes.length / 3) * 4
        if (size > limit) throw failure('音视频总量超过 24 MiB', 413)
        expanded.push(...videoParts(await decode(bytes, signal)))
      }
      if (size > limit) throw failure('音视频总量超过 24 MiB', 413)
    }
    if (expanded) {
      input ??= body.input.slice()
      input[index] = { ...item, [field]: expanded }
    }
  }
  return input ? { ...body, input } : body
}
