/**
 * 原文装订：把小说段落原样分配到每一场。
 *
 * 这一步是「忠于原文」的地基——游戏里读到的事件与场景描写，全部是小说原文，
 * 不经模型改写、不删段落、不合并人物。智能体只负责切场景、命名选项、定阈值，
 * 文本内容始终来自作者本人的句子。
 */

import type { Blueprint, Character, NpcLine, Scene } from '../../../shared/types.ts'
import type { Chapter } from './chapters.ts'
import { paragraphs, truncate } from '../util/misc.ts'

/** 章节标题行不该混进正文。 */
const HEADING = /^\s*(?:第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节幕卷篇]|Chapter\s+\d+|#{1,3}\s)/i

export interface PassageStats {
  scenes: number
  paragraphs: number
  lines: number
  emptyScenes: string[]
}

/**
 * 把原文里的对白抽出来：说话人 + 原句，句子一字不改。
 *
 * 中文小说写法太杂（「名字说：…」「…。名字在煮茶」「整段只有一句引号」），
 * 与其去追句式，不如拿人物表去扫：引号前后十六个字里出现的名字，就是这个说话人。
 * 扫不到就沿用上一句的说话人，再扫不到就不标——宁可不标，也不编一个说话人。
 */
function extractLines(text: string, byName: Map<string, string>, playerName: string): NpcLine[] {
  const out: NpcLine[] = []
  const roster = Array.from(byName.keys())
    .filter((n) => n && n !== playerName)
    .sort((a, b) => b.length - a.length)
  if (!roster.length) return out

  /** 在窗口里找人物表里的名字：长的优先，返回名字与位置。 */
  function findName(window: string): { name: string; at: number } | null {
    let best: { name: string; at: number } | null = null
    for (const name of roster) {
      const at = window.lastIndexOf(name)
      if (at < 0) continue
      if (!best || at > best.at) best = { name, at }
    }
    return best
  }

  const QUOTE = /[“「]([^”」]{2,240})[”」]/g
  let lastSpeaker = ''
  for (const para of text.split(/\n+/)) {
    const p = para.trim()
    if (!p) continue
    QUOTE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = QUOTE.exec(p))) {
      const line = m[1].replace(/\s+/g, ' ').trim()
      const before = p.slice(Math.max(0, m.index - 16), m.index)
      const after = p.slice(m.index + m[0].length, m.index + m[0].length + 16)
      const near = findName(before)
      const far = findName(after)
      const speaker =
        near && near.at >= before.length - 10 ? near.name : (far && far.at <= 8 ? far.name : lastSpeaker)
      if (speaker && /[\u4e00-\u9fa5]/.test(line) && !out.some((l) => l.line === line)) {
        const characterId = byName.get(speaker)
        if (characterId) {
          out.push({ characterId, name: speaker, line })
          lastSpeaker = speaker
        }
      }
      if (out.length >= 4) return out
    }
  }
  return out
}

/**
 * 给每一场挂上原文段落与对白。
 *
 * 分配规则：场景按顺序映射到章节（优先用关卡设计师给的 sourceRef.chapter），
 * 然后把该章段落按场数均分——同一章里先出现的场次先读到前面的段落，
 * 因此「顺着原典」这条路读下来，就是从头到尾把原文读一遍。
 */
export function attachPassages(
  blueprint: Blueprint,
  chapters: Chapter[],
  characters: Character[],
): PassageStats {
  const player = characters.find((c) => c.role === 'player')
  const playerName = player?.name ?? ''
  const byName = new Map<string, string>()
  for (const c of characters) {
    for (const alias of [c.name, ...(c.aliases ?? [])]) {
      const key = alias.trim()
      if (key) byName.set(key, c.id)
    }
  }

  const chapterParas = chapters.map((ch) =>
    paragraphs(ch.text)
      .filter((p) => p && !HEADING.test(p))
      .map((p) => p.replace(/\r/g, '').trim())
      .filter(Boolean),
  )

  const total = Math.max(1, chapters.length)
  const sceneChapter = new Map<string, number>()
  blueprint.scenes.forEach((sc, i) => {
    const hinted = sc.sourceRef?.chapter
    const idx =
      typeof hinted === 'number' && hinted >= 1 && hinted <= chapters.length
        ? hinted - 1
        : Math.min(total - 1, Math.floor((i * total) / Math.max(1, blueprint.scenes.length)))
    sceneChapter.set(sc.id, idx)
  })

  /** 章内场次分组，用来把该章段落均分给这些场。 */
  const byChapter = new Map<number, string[]>()
  for (const sc of blueprint.scenes) {
    const idx = sceneChapter.get(sc.id) ?? 0
    const list = byChapter.get(idx) ?? []
    list.push(sc.id)
    byChapter.set(idx, list)
  }

  const parasOfScene = new Map<string, string[]>()
  for (const [idx, sceneIds] of byChapter) {
    const paras = chapterParas[idx] ?? []
    let cursor = 0
    sceneIds.forEach((sceneId, order) => {
      const left = sceneIds.length - order
      const take = Math.max(1, Math.ceil((paras.length - cursor) / left))
      parasOfScene.set(sceneId, paras.slice(cursor, cursor + take))
      cursor += take
    })
  }

  let paragraphCount = 0
  let lineCount = 0
  const emptyScenes: string[] = []
  for (const scene of blueprint.scenes) {
    const paras = (parasOfScene.get(scene.id) ?? []).filter(Boolean)
    scene.passage = paras
    const text = paras.join('\n')
    scene.lines = text ? extractLines(text, byName, playerName) : []
    paragraphCount += paras.length
    lineCount += scene.lines.length
    if (!paras.length) emptyScenes.push(scene.id)
  }

  /* 没分到原文的场次（比如关卡设计师多切了几场）：拿整本书里第一段够长的句子兜底 */
  const allParas = chapterParas.flat()
  for (const id of emptyScenes) {
    const scene = blueprint.scenes.find((s) => s.id === id)
    if (!scene) continue
    const fallback = allParas.find((p) => p.length >= 40)
    if (!fallback) break
    scene.passage = [fallback]
    scene.lines = extractLines(fallback, byName, playerName)
    paragraphCount += 1
    lineCount += scene.lines.length
  }

  return {
    scenes: blueprint.scenes.length,
    paragraphs: paragraphCount,
    lines: lineCount,
    emptyScenes,
  }
}

/** 开局要显示的那一段：开局场景的第一段原文。 */
export function openingPassage(blueprint: Blueprint): string[] {
  const opening = blueprint.scenes.find((s) => s.id === blueprint.opening.sceneId)
  return opening?.passage?.slice(0, 2) ?? []
}

/** 某一场的原文段落，找不到就给空。 */
export function passageOf(blueprint: Blueprint, sceneId: string): string[] {
  return blueprint.scenes.find((s) => s.id === sceneId)?.passage ?? []
}

/** 摘一句该场的原文作为「出处」预览。 */
export function excerptOf(scene: Scene | undefined, max = 120): string {
  const first = scene?.passage?.[0] ?? scene?.summary ?? ''
  return truncate(first, max)
}
