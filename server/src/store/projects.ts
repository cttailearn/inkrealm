/**
 * 工程存储
 *
 * 每个小说工程一个目录：data/projects/<id>/
 *   meta.json        工程元信息（列表页只读这个）
 *   bible.json       世界圣经：世界、人物、地点、器物
 *   blueprint.json   可玩蓝图：幕、场景、结局、数值系统
 *   novel.md         原始小说文本
 *   sessions/*.json  存档（每回合快照）
 */

import type { ProjectMeta, SessionData, WorldBible, Blueprint } from '../../../shared/types.ts'
import { PROJECTS_DIR, ensureDir, exists, listDirs, listFiles, readJson, readJsonOr, readText, removeDir, writeJson, writeText } from '../util/fsx.ts'

export function projectDir(id: string): string {
  return `${PROJECTS_DIR}/${id}`
}

export function novelPath(id: string): string {
  return `${projectDir(id)}/novel.md`
}

export function metaPath(id: string): string {
  return `${projectDir(id)}/meta.json`
}

export function biblePath(id: string): string {
  return `${projectDir(id)}/bible.json`
}

export function blueprintPath(id: string): string {
  return `${projectDir(id)}/blueprint.json`
}

export function sessionsDir(id: string): string {
  return `${projectDir(id)}/sessions`
}

export function ensureProject(id: string): string {
  const dir = projectDir(id)
  ensureDir(dir)
  ensureDir(sessionsDir(id))
  return dir
}

export function readMeta(id: string): ProjectMeta | null {
  return readJsonOr<ProjectMeta>(metaPath(id)) ?? null
}

export function readMetaOr(id: string, fallback: ProjectMeta): ProjectMeta {
  return readJson<ProjectMeta>(metaPath(id), fallback)
}

export function writeMeta(meta: ProjectMeta): void {
  ensureProject(meta.id)
  writeJson(metaPath(meta.id), meta)
}

export function listProjects(): ProjectMeta[] {
  if (!exists(PROJECTS_DIR)) return []
  return listDirs(PROJECTS_DIR)
    .map((id) => readMeta(id))
    .filter((m): m is ProjectMeta => Boolean(m))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
}

export function readBible(id: string): WorldBible | null {
  return readJsonOr<WorldBible>(biblePath(id)) ?? null
}

export function writeBible(id: string, bible: WorldBible): void {
  ensureProject(id)
  writeJson(biblePath(id), bible)
}

export function readBlueprint(id: string): Blueprint | null {
  return readJsonOr<Blueprint>(blueprintPath(id)) ?? null
}

export function writeBlueprint(id: string, blueprint: Blueprint): void {
  ensureProject(id)
  writeJson(blueprintPath(id), blueprint)
}

export function writeNovel(id: string, text: string): void {
  ensureProject(id)
  writeText(novelPath(id), text)
}

export function readNovel(id: string): string {
  return exists(novelPath(id)) ? readText(novelPath(id)) : ''
}

export function sessionPath(projectId: string, sessionId: string): string {
  return `${sessionsDir(projectId)}/${sessionId}.json`
}

export function readSession(projectId: string, sessionId: string): SessionData | null {
  return readJsonOr<SessionData>(sessionPath(projectId, sessionId)) ?? null
}

export function writeSession(session: SessionData): void {
  ensureProject(session.projectId)
  writeJson(sessionPath(session.projectId, session.id), session)
}

export function listSessionIds(projectId: string): string[] {
  const dir = sessionsDir(projectId)
  if (!exists(dir)) return []
  // 存档是 sessions/<id>.json 这样的文件——之前误用了 listDirs，导致「继续上一次存档」永远找不到
  return listFiles(dir, '.json')
}

/** 最近的存档（按文件修改时间粗排：会话 id 前缀是时间戳）。 */
export function latestSessionId(projectId: string): string | null {
  const ids = listSessionIds(projectId)
  if (!ids.length) return null
  return ids.slice().sort().pop() ?? null
}

export function deleteSession(projectId: string, sessionId: string): boolean {
  const file = sessionPath(projectId, sessionId)
  if (!exists(file)) return false
  removeDir(file)
  return true
}

export function deleteProject(id: string): void {
  removeDir(projectDir(id))
}
