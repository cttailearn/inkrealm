/**
 * 编译断点
 *
 * 一本长书的编译要花十几分钟、几十次模型调用。中途任何一步失败（输出被截断、
 * 网关抖一下、密钥过期），从头再来一遍既浪费时间又浪费钱——而且失败的往往是
 * 最后那几步，前面全都白跑了。
 *
 * 这里把每一步的产出原样存到 `data/projects/<id>/checkpoint.json`：
 * 重试时指纹对得上就直接读回来，只从失败的那一步接着往下跑。
 *
 * 指纹包含原文长度与本次编译的章数，所以换了范围或换了书，旧断点自动失效，
 * 不会把上一本书的产物套到这一本上。
 */

import { createHash } from 'node:crypto'
import type { Avatar, Character, GameLocation } from '../../../shared/types.ts'
import type { MetaOut, WorldOut } from './coerce.ts'
import type { LevelOut } from './compile.ts'
import { projectDir } from '../store/projects.ts'
import { readJsonOr, writeJson, removeFile, exists, ensureDir } from '../util/fsx.ts'

export interface Checkpoint {
  /** 断点格式版本；改结构时递增，旧断点自动作废 */
  v: number
  /** 原文 + 编译范围的指纹 */
  fingerprint: string
  /** 本次编到第几章（含） */
  chapters: number
  savedAt: string
  /** 已完成的步骤产出 */
  tone?: MetaOut
  world?: WorldOut
  cast?: Character[]
  plot?: GameLocation[]
  /** 关卡分卷结果，键是 `from-to`（章节区间的 0 基下标） */
  level?: Record<string, LevelOut>
  /** 主角铸形结果：重跑时复用它，否则玩家已经选过的人会凭空消失 */
  avatars?: Avatar[]
}

const VERSION = 1

function checkpointPath(id: string): string {
  return `${projectDir(id)}/checkpoint.json`
}

/** 原文与范围的指纹：任何一项变了，断点就不再适用。 */
export function fingerprintOf(text: string, chapters: number): string {
  const head = text.slice(0, 4000)
  const tail = text.slice(-4000)
  return createHash('sha1').update(`${text.length}|${chapters}|${head}|${tail}`).digest('hex')
}

export function readCheckpoint(id: string, fingerprint: string): Checkpoint | null {
  const cp = readJsonOr<Checkpoint>(checkpointPath(id))
  if (!cp || cp.v !== VERSION) return null
  if (cp.fingerprint !== fingerprint) return null
  return cp
}

export function writeCheckpoint(id: string, cp: Checkpoint): void {
  ensureDir(projectDir(id))
  writeJson(checkpointPath(id), cp)
}

export function clearCheckpoint(id: string): void {
  const file = checkpointPath(id)
  if (exists(file)) removeFile(file)
}

/** 新建一个空断点。 */
export function newCheckpoint(fingerprint: string, chapters: number): Checkpoint {
  return { v: VERSION, fingerprint, chapters, savedAt: new Date().toISOString(), level: {} }
}

/** 统计断点里已经存了哪些步骤，用来在日志里告诉用户「复用了什么」。 */
export function checkpointSteps(cp: Checkpoint | null): string[] {
  if (!cp) return []
  const out: string[] = []
  if (cp.tone) out.push('tone')
  if (cp.world) out.push('world')
  if (cp.cast?.length) out.push('cast')
  if (cp.avatars?.length) out.push('avatar')
  if (cp.plot?.length) out.push('plot')
  if (cp.level && Object.keys(cp.level).length) out.push('level')
  return out}
