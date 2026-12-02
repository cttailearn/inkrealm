import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const ROOT = process.cwd()
export const DATA_DIR = path.join(ROOT, 'data')
export const PROJECTS_DIR = path.join(DATA_DIR, 'projects')
export const ASSETS_DIR = path.join(ROOT, 'server', 'assets')
export const WEB_DIST = path.join(ROOT, 'web', 'dist')

export function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true })
}

export async function ensureDirAsync(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true })
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function readJsonOr<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

/** 原子写：先写临时文件再覆盖，避免进程中断留下半个 JSON */
export function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export async function writeJsonAsync(file: string, value: unknown): Promise<void> {
  await ensureDirAsync(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await fsp.rename(tmp, file)
}

export function readText(file: string, fallback = ''): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

export function writeText(file: string, text: string): void {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, text, 'utf8')
}

export function exists(p: string): boolean {
  return fs.existsSync(p)
}

export function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
}

/** 目录里的文件名（不含扩展名），按名字升序。 */
export function listFiles(dir: string, ext = ''): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && (!ext || d.name.endsWith(ext)))
      .map((d) => (ext ? d.name.slice(0, -ext.length) : d.name))
      .sort()
  } catch {
    return []
  }
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true })
}

/** 删一个文件；不存在也不算错。 */
export function removeFile(file: string): void {
  fs.rmSync(file, { force: true })
}

export function statSafe(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p)
  } catch {
    return undefined
  }
}
