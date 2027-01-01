import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

function packagePath(value) {
  assert.equal(typeof value, 'string', '包内路径须为字符串')
  const path = resolve(root, value)
  const local = relative(root, path)
  assert(local && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep), '包内路径不得越出项目目录：' + value)
  return path
}

async function sourceFiles(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(path))
    else if (/\.(?:js|mjs)$/.test(entry.name)) files.push(path)
  }
  return files
}

async function main() {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  for (const key of ['name', 'version', 'description', 'author', 'license', 'main']) {
    assert(manifest[key], '缺少 package.json.' + key)
  }
  assert(/^\d+\.\d+\.\d+$/.test(manifest.version), '版本须为正式 semver 版本')
  assert.equal(manifest.type, 'module', '本插件须使用 ESM')
  assert.equal(manifest.repository?.type, 'git', '须声明 Git 仓库')
  assert(/^git\+https:\/\/github\.com\/.+\.git$/.test(manifest.repository.url), '须声明公开 GitHub repository 地址')
  assert(manifest.homepage && manifest.bugs?.url, '须声明主页与问题反馈地址')
  const llbot = manifest.llbot
  assert(llbot?.title && llbot.description, '缺少 llbot 标题或说明')
  assert.equal(llbot.category, 'tool', '插件分类须为 tool')
  assert(manifest.peerDependencies?.['@luckylillia-dev/plugin-sdk'], '须声明 SDK peerDependency')
  const required = llbot.service?.required
  assert(Array.isArray(required) && required.length, '须声明必需服务')
  assert.equal(new Set(required).size, required.length, '必需服务不得重复')
  const source = await readFile(packagePath(manifest.main), 'utf8')
  const inject = source.match(/export\s+const\s+inject\s*=\s*(\[[^\]]*\])/u)?.[1]
  assert(inject, '入口缺少 inject 服务声明')
  assert.deepEqual(JSON.parse(inject.replaceAll("'", '"')).sort(), [...required].sort(), 'inject 与 llbot.service.required 必须一致')
  for (const [name, version] of Object.entries(llbot.dependencies || {})) {
    assert.equal(manifest.peerDependencies[name], version, '外部插件须声明一致的 peerDependency：' + name)
    assert(!manifest.dependencies?.[name], '外部插件应由宿主管理：' + name)
  }
  const included = manifest.files
  assert(Array.isArray(included) && included.length, '须声明 files 发布清单')
  for (const item of included) await stat(packagePath(item))
  for (const resource of [manifest.main, llbot.icon, llbot.details, 'README.md', 'LICENSE']) {
    assert(resource, '缺少入口、图标或说明文件路径')
    assert((await stat(packagePath(resource))).isFile(), '资源须为文件：' + resource)
    assert(included.some(item => resource === item || resource.startsWith(item + '/')), '资源未列入 files：' + resource)
  }
  const icon = await readFile(packagePath(llbot.icon))
  assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '图标须为有效 PNG')
  assert(icon.length >= 24 && icon.readUInt32BE(16) >= 96 && icon.readUInt32BE(16) === icon.readUInt32BE(20), '图标须为至少 96px 的正方形图片')
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  assert.equal(lock.name, manifest.name, '锁文件包名须与 package.json 一致')
  assert.equal(lock.version, manifest.version, '锁文件版本须与 package.json 一致')
  for (const key of ['name', 'version', 'engines', 'devDependencies', 'peerDependencies']) {
    assert.deepEqual(lock.packages[''][key], manifest[key], '锁文件根配置不一致：' + key)
  }
  const files = await sourceFiles(root)
  for (const path of files) {
    const result = spawnSync(process.execPath, ['--check', path], { cwd: root, encoding: 'utf8' })
    if (result.error) throw result.error
    assert.equal(result.status, 0, relative(root, path) + ' 语法检查失败：' + result.stderr)
  }
  console.log('校验通过：v' + manifest.version + '，' + files.length + ' 个 JavaScript 文件，清单、锁文件、依赖及图标完整。')
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
