import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zipSync } from 'fflate'
import { t as listTar } from 'tar'

const root = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)

async function main() {
  assert(process.env.npm_execpath, '请通过 npm run package 执行打包')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const output = join(root, 'dist')
  await mkdir(output, { recursive: true })
  // 校验已由 npm run package 完成；跳过子进程的 prepack，避免重复执行。
  const { stdout } = await run(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--ignore-scripts', '--pack-destination', output,
  ], { cwd: root, maxBuffer: 8 * 1024 * 1024 })
  const [packed] = JSON.parse(stdout)
  assert(packed && basename(packed.filename) === packed.filename, 'npm pack 返回了无效文件名')
  const tgzPath = join(output, packed.filename)
  const entries = new Map()
  // ZIP 直接读取刚生成的 TGZ，保证两种安装包使用完全相同的文件内容。
  await listTar({
    file: tgzPath,
    onReadEntry(entry) {
      if (entry.type !== 'File') return
      assert(entry.path.startsWith('package/'), 'TGZ 文件缺少 package/ 前缀')
      const path = entry.path.slice('package/'.length)
      assert(path && !path.split('/').includes('..') && !path.startsWith('/'), 'TGZ 文件路径无效')
      assert(!entries.has(path), 'TGZ 中出现重复文件：' + path)
      const chunks = []
      entry.on('data', chunk => chunks.push(chunk))
      entry.on('end', () => entries.set(path, Buffer.concat(chunks)))
    },
  })
  assert.equal(entries.size, packed.files.length, 'TGZ 读取的文件数与 npm 清单不符')
  for (const item of packed.files) {
    assert.equal(entries.get(item.path)?.length, item.size, 'TGZ 文件大小与 npm 清单不符：' + item.path)
  }
  assert.equal(JSON.parse(entries.get('package.json').toString('utf8')).version, manifest.version, '打包版本不一致')
  assert(entries.get('README.md')?.equals(await readFile(join(root, 'README.md'))), 'README 未正确同步到安装包')
  const zipEntries = Object.create(null)
  for (const path of [...entries.keys()].sort()) {
    zipEntries[path] = [entries.get(path), { mtime: new Date(2000, 0, 1) }]
  }
  const zipName = manifest.name + '-v' + manifest.version + '.zip'
  await writeFile(join(output, zipName), zipSync(zipEntries, { level: 9 }))
  const sums = []
  for (const filename of [packed.filename, zipName]) {
    const bytes = await readFile(join(output, filename))
    sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + filename)
    console.log('已生成 dist/' + filename + '（' + bytes.length + ' 字节）')
  }
  await writeFile(join(output, 'SHA256SUMS.txt'), sums.join(String.fromCharCode(10)) + String.fromCharCode(10))
  console.log('已生成 dist/SHA256SUMS.txt；两种安装包均含 ' + entries.size + ' 个文件。')
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
