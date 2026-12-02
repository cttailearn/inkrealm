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

export interface PassageOptions {
  /** 只给这几场装原文（续编时只处理新加的场景，老场景一个字都不动） */
  sceneIds?: string[]
  /** chapters[0] 在全书里的绝对章号减一：续编时 chapters 是切片，章号仍是全书章号 */
  chapterOffset?: number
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
 * 分配规则：先按关卡设计师给的 sourceRef.chapter 把场景排成书里的顺序，
 * 再把整本书的段落按顺序切成与场次数相同、大小尽量相等的若干段——
 * 一场一段，首尾相接、不重不漏。所以顺着「原典」这条路读下去，
 * 就是把这本书从头到尾读一遍，一页都不会少。
 */
export function attachPassages(
  blueprint: Blueprint,
  chapters: Chapter[],
  characters: Character[],
  options: PassageOptions = {},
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

  /* 续编：chapters 是书的后半段切片，章号要还原成全书章号 */
  const offset = Math.max(0, options.chapterOffset ?? 0)
  const only = options.sceneIds?.length ? new Set(options.sceneIds) : null

  const chapterParas = chapters.map((ch) =>
    paragraphs(ch.text)
      .filter((p) => p && !HEADING.test(p))
      .map((p) => p.replace(/\r/g, '').trim())
      .filter(Boolean),
  )

  /** 整本书的段落流：每段记住自己来自第几章。 */
  const flat: { text: string; chapter: number }[] = []
  chapterParas.forEach((paras, idx) => {
    for (const text of paras) flat.push({ text, chapter: idx + offset })
  })

  /** 场景按书里的先后排序：优先 sourceRef.chapter，缺了就按比例估算。 */
  const total = Math.max(1, offset + chapters.length)
  const pool = only ? blueprint.scenes.filter((sc) => only.has(sc.id)) : blueprint.scenes
  const order = pool.map((sc, i) => {
    const hinted = sc.sourceRef?.chapter
    const chapter =
      typeof hinted === 'number' && hinted >= 1 && hinted <= total
        ? hinted
        : Math.min(total, Math.floor((i * total) / Math.max(1, pool.length)) + 1)
    return { scene: sc, chapter, i }
  })
  order.sort((a, b) => a.chapter - b.chapter || a.i - b.i)

  const n = order.length
  const base = Math.floor(flat.length / Math.max(1, n))
  const extra = flat.length % Math.max(1, n)
  let cursor = 0
  const emptyScenes: string[] = []
  let paragraphCount = 0
  let lineCount = 0

  order.forEach(({ scene }, k) => {
    const take = base + (k < extra ? 1 : 0)
    const chunk = flat.slice(cursor, cursor + take)
    cursor += take
    const paras = chunk.map((x) => x.text)
    scene.passage = paras
    scene.lines = paras.length ? extractLines(paras.join('\n'), byName, playerName) : []
    paragraphCount += paras.length
    lineCount += scene.lines.length
    if (!paras.length) emptyScenes.push(scene.id)
    else {
      const first = chunk[0]!
      const last = chunk[chunk.length - 1]!
      const from = first.chapter + 1
      const to = last.chapter + 1
      scene.sourceRef = {
        chapter: from,
        ...(to > from ? { chapterTo: to } : {}),
        title: chapters[first.chapter - offset]?.title ?? '',
        excerpt: truncate(paras[0]!, 200),
      }
    }
  })

  return {
    scenes: order.length,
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
