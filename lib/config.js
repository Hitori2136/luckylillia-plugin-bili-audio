import { Schema } from '@luckylillia-dev/plugin-sdk'

export const defaults = Object.freeze({
  enable_slicing: false, audio_chunk_seconds: 60, max_audio_chunks: 30,
  audio_send_interval: 0.6, max_audio_mb: 100, send_progress: true,
  cooldown_seconds: 20, max_concurrent: 1, timeout_seconds: 60, proxy: '',
})
export const Config = Schema.object({
  enable_slicing: Schema.boolean().default(false).description('语音切片（默认整段发送一条语音）'),
  audio_chunk_seconds: Schema.natural().min(1).max(60).default(60).description('语音切片长度（秒）'),
  max_audio_chunks: Schema.natural().min(1).max(120).default(30).description('最多发送多少段语音'),
  audio_send_interval: Schema.number().min(0).max(5).step(0.1).default(0.6).description('语音段发送间隔（秒）'),
  max_audio_mb: Schema.natural().min(1).max(100).default(100).description('源视频大小上限（MB，限制 360P 源文件体积）'),
  send_progress: Schema.boolean().default(true).description('发送标题与进度提示'),
  cooldown_seconds: Schema.natural().max(600).default(20).description('单用户冷却时间（秒，0 表示不限制）'),
  max_concurrent: Schema.natural().min(1).max(3).default(1).description('最大同时处理任务数'),
  timeout_seconds: Schema.natural().min(10).max(600).default(60).description('接口请求超时（秒，下载另有至少 120 秒）'),
  proxy: Schema.string().default('').description('B站请求代理（需启用宿主代理插件；留空直连）'),
})
