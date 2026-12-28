import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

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
const dmg = `${bundle}/dmg/MonoGit_${version}_universal.dmg`
execFileSync('hdiutil', ['verify', dmg])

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

mkdirSync(output, { recursive: true })
copyFileSync(dmg, `${output}/MonoGit_universal.dmg`)
for (const file of [archive, `${archive}.sig`]) {
  copyFileSync(`${bundle}/macos/${file}`, `${output}/${file}`)
}
writeFileSync(`${output}/latest.json`, JSON.stringify(manifest, null, 2) + '\n')
const sums = ['MonoGit_universal.dmg', archive, `${archive}.sig`, 'latest.json'].map(file => {
  const hash = createHash('sha256').update(readFileSync(`${output}/${file}`)).digest('hex')
  return `${hash}  ${file}\n`
})
writeFileSync(`${output}/SHA256SUMS`, sums.join(''))
console.log(`发布附件已生成于 ${output}，对应 GitHub 标签 ${version}`)
