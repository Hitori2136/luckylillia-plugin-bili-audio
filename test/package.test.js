import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))

test('npm 发布包包含入口与资源，并排除测试、开发工具和变更日志', async () => {
  assert(process.env.npm_execpath, '请使用 npm test 运行完整测试')
  const { stdout } = await run(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root, maxBuffer: 8 * 1024 * 1024,
  })
  const [packed] = JSON.parse(stdout)
  assert.deepEqual(packed.files.map(item => item.path).sort(), [
    'LICENSE', 'README.md', 'assets/logo.png', 'lib/audio.js', 'lib/bili-api.js',
    'lib/config.js', 'lib/index.js', 'lib/request.js', 'lib/semaphore.js', 'package.json',
  ].sort())
})
