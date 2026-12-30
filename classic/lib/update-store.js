// 电脑端更新源的读取与校验。只读 $DSH_HOME/an-shore-updates/，不访问网络。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export function updatesDir(dshHome) {
  return join(dshHome, 'an-shore-updates')
}

function bad(message) {
  return Object.assign(new Error(message), { code: 'update_bad' })
}

function readJson(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') throw Object.assign(new Error('还没有可用的更新'), { code: 'update_missing' })
    throw error
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw bad('更新信息损坏')
  }
}

/** 读取并校验 latest.json，返回服务器内部使用的更新信息。 */
export function readLatest(dshHome) {
  const dir = updatesDir(dshHome)
  const data = readJson(join(dir, 'latest.json'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('更新信息格式不对')
  const versionCode = Number(data.versionCode)
  if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) throw bad('versionCode 不对')
  const versionName = typeof data.versionName === 'string' ? data.versionName.trim() : ''
  if (!versionName || versionName.length > 40 || /[\r\n]/.test(versionName)) throw bad('versionName 不对')
  const file = typeof data.file === 'string' ? data.file : (typeof data.apk === 'string' ? data.apk : '')
  if (!file || file !== basename(file) || !/^[A-Za-z0-9._-]+\.apk$/.test(file)) throw bad('更新文件名不对')
  const sha256 = typeof data.sha256 === 'string' ? data.sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw bad('sha256 不对')
  const path = resolve(dir, file)
  if (resolve(dir) !== resolve(path, '..')) throw bad('更新文件不在更新目录里')
  if (!existsSync(path)) throw Object.assign(new Error('更新安装包不在了'), { code: 'update_missing' })
  const stat = statSync(path)
  if (!stat.isFile() || stat.size <= 0) throw bad('更新安装包不是有效文件')
  if (data.size !== undefined && Number(data.size) !== stat.size) throw bad('安装包大小与记录不一致')
  if (stat.size > 128 * 1024 * 1024) throw bad('安装包超过 128 MB 上限')
  const notes = typeof data.notes === 'string' ? data.notes.slice(0, 500) : ''
  const publishedAt = typeof data.publishedAt === 'string' ? data.publishedAt.slice(0, 40) : ''
  return { versionCode, versionName, file, sha256, size: stat.size, notes, publishedAt, path }
}

/** 返回给手机更新检查接口的字段（不暴露本机路径）。 */
export function clientManifest(dshHome) {
  const { path, file, ...rest } = readLatest(dshHome)
  return { ...rest, download: 'update.apk' }
}

/** 读取安装包并校验哈希、大小；不一致就不发出去。 */
export function readApk(dshHome) {
  const manifest = readLatest(dshHome)
  const data = readFileSync(manifest.path)
  if (data.byteLength !== manifest.size) throw bad('安装包大小与记录不一致')
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== manifest.sha256) throw bad('安装包哈希与记录不一致')
  return { manifest, data }
}
