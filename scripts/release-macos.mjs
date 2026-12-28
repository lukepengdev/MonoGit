import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

const read = path => readFileSync(path, 'utf8').trim()
const config = JSON.parse(read('src-tauri/tauri.conf.json'))
const version = config.version
const build = config.bundle.macOS.bundleVersion
const output = `release/${version}-${build}`

assert.match(version, /^\d+\.\d+\.\d+$/)
assert.equal(JSON.parse(read('package.json')).version, version)
assert.equal(read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1], version)
const section = read('CHANGELOG.md').split(/^## /m)[1]
assert(section?.startsWith(`${version} (`), '请先更新 CHANGELOG.md')
const notes = section.slice(section.indexOf('\n')).trim()
assert(notes.startsWith('### '), '缺少更新说明')
assert(!existsSync(output), `${output} 已存在，请核对构建号`)
assert(process.env.TAURI_SIGNING_PRIVATE_KEY, '缺少 TAURI_SIGNING_PRIVATE_KEY')
const { APPLE_SIGNING_IDENTITY, APPLE_API_KEY, APPLE_API_ISSUER, APPLE_API_KEY_PATH } = process.env
assert(APPLE_SIGNING_IDENTITY?.startsWith('Developer ID Application: '), '需要 Developer ID Application 证书')
assert(APPLE_API_KEY && APPLE_API_ISSUER && APPLE_API_KEY_PATH && existsSync(APPLE_API_KEY_PATH),
  '请配置 App Store Connect 团队密钥的 ID、Issuer ID 和 .p8 文件路径')

execFileSync('tauri', [
  'build', '--target', 'universal-apple-darwin', '--config', 'src-tauri/tauri.release.conf.json',
  '--ci', '--', '--locked',
], { stdio: 'inherit' })

const bundle = 'src-tauri/target/universal-apple-darwin/release/bundle'
const app = `${bundle}/macos/MonoGit.app`
const plist = key => execFileSync('plutil', [
  '-extract', key, 'raw', '-o', '-', `${app}/Contents/Info.plist`,
], { encoding: 'utf8' }).trim()
assert.equal(plist('CFBundleShortVersionString'), version)
assert.equal(plist('CFBundleVersion'), build)
assert.equal(plist('CFBundleIdentifier'), config.identifier)
const archs = execFileSync('lipo', ['-archs', `${app}/Contents/MacOS/monogit`], { encoding: 'utf8' })
assert.deepEqual(archs.trim().split(/\s+/).sort(), ['arm64', 'x86_64'])
execFileSync('codesign', ['--verify', '--strict', app])
execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' })
execFileSync('syspolicy_check', ['distribution', app], { stdio: 'inherit' })
const dmg = `${bundle}/dmg/MonoGit_${version}_universal.dmg`
execFileSync('codesign', ['--verify', '--strict', dmg])

const archive = 'MonoGit.app.tar.gz'
const signature = read(`${bundle}/macos/${archive}.sig`)
const url = `https://github.com/lukepengdev/MonoGit/releases/download/${version}/${archive}`
const manifest = {
  version, notes, pub_date: new Date().toISOString(),
  platforms: {
    'darwin-aarch64': { signature, url },
    'darwin-x86_64': { signature, url },
  },
}

// Tauri 已为应用附票，最终供用户下载的磁盘映像需要单独公证。
mkdirSync('release', { recursive: true })
const staging = mkdtempSync('release/.staging-')
try {
  const installer = `${staging}/MonoGit_universal.dmg`
  copyFileSync(dmg, installer)
  console.log('正在提交 DMG 并等待 Apple 公证…')
  const result = JSON.parse(execFileSync('xcrun', [
    'notarytool', 'submit', installer, '--wait', '--output-format', 'json',
    '--key', APPLE_API_KEY_PATH, '--key-id', APPLE_API_KEY, '--issuer', APPLE_API_ISSUER,
  ], { encoding: 'utf8' }))
  assert.equal(result.status, 'Accepted', `DMG 公证未通过（${result.id}）`)
  console.log(`DMG 公证通过（${result.id}）`)
  execFileSync('xcrun', ['stapler', 'staple', installer], { stdio: 'inherit' })
  execFileSync('xcrun', ['stapler', 'validate', installer], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--strict', installer])
  execFileSync('hdiutil', ['verify', installer])

  for (const file of [archive, `${archive}.sig`]) {
    copyFileSync(`${bundle}/macos/${file}`, `${staging}/${file}`)
  }
  writeFileSync(`${staging}/latest.json`, JSON.stringify(manifest, null, 2) + '\n')
  const sums = ['MonoGit_universal.dmg', archive, `${archive}.sig`, 'latest.json'].map(file => {
    const hash = createHash('sha256').update(readFileSync(`${staging}/${file}`)).digest('hex')
    return `${hash}  ${file}\n`
  })
  writeFileSync(`${staging}/SHA256SUMS`, sums.join(''))
  renameSync(staging, output)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
console.log(`发布附件已生成于 ${output}，对应 GitHub 标签 ${version}`)
