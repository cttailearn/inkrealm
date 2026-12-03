/**
 * 分镜拆解：把原文段落拆成「旁白 / 台词 / 补写」三种东西。
 *
 * 这一步不改故事，只把同一段文字换成更适合读的形式：
 * - 引号里的话 → 台词（能标出说话人就标，标不出就不标，绝不编一个说话人）
 * - 引号外的叙述 → 旁白，按句切，长句合并成一小段（一屏读三到六段最舒服）
 * - 补写（added）只能由模型提出，而且必须写清理由；本地引擎从不补写
 *
 * 删除不在这里发生：想删的内容只会进 `omissions`，等作者在编辑器里确认。
 */

import type { Beat, Blueprint, Character, Omission, Scene } from '../../../shared/types.ts'
import { newId, splitSentences, truncate } from '../util/misc.ts'

/** 一句话的长度上限：超过就再切一刀，免得一屏塞满。 */
const BEAT_CHARS = 90
const QUOTE = /[“「]([^”」]{1,400})[”」]/g

interface Roster {
  names: { name: string; id: string; player: boolean }[]
}

function rosterOf(characters: Character[]): Roster {
  const list: { name: string; id: string; player: boolean }[] = []
  for (const c of characters) {
    const player = c.role === 'player'
    for (const name of [c.name, ...(c.aliases ?? [])]) {
      const n = String(name ?? '').trim()
      if (n.length >= 2) list.push({ name: n, id: c.id, player })
    }
  }
  return { names: list.sort((a, b) => b.name.length - a.name.length) }
}

/**
 * 在引号前后找说话人：先看前面十六个字（中文最常见），再看后面八个字。
 *
 * 只认「名字 + 说话动词」或紧贴引号的名字，避免把「顾云桡在廊下煮茶」这种
 * 动作描写当成「他正在说的这句话」的唯一证据——那会把两个人的对白搞混。
 */
function speakerNear(window: string, roster: Roster, prefer: 'before' | 'after'): { name: string; id: string; player: boolean; at: number } | null {
  let best: { name: string; id: string; player: boolean; at: number } | null = null
  for (const cand of roster.names) {
    const at = prefer === 'before' ? window.lastIndexOf(cand.name) : window.indexOf(cand.name)
    if (at < 0) continue
    /* 引号前面：名字后面必须紧跟说话动词或标点，否则它只是在描述动作 */
    if (prefer === 'before') {
      const tail = window.slice(at + cand.name.length, at + cand.name.length + 3)
      const speaks =
        /^(说|道|问|答|喊|叫|笑|吼|骂|劝|应|叹|斥|讥|嘲|求|催|念|补|接|打断|解释|补充|提醒|喃喃|嘟囔|嘀咕|低声|沉声|厉声|柔声|轻声|冷笑|怒道|急道|笑着|开口|说道|问道|答道|应道|回道)/.test(
          tail.trim(),
        )
      const punctuated = tail === '' || /^[^一-龥]/.test(tail)
      if (!speaks && !punctuated) continue
    }
    if (!best || (prefer === 'before' ? at > best.at : at < best.at)) best = { ...cand, at }
  }
  return best
}

/** 这一段是不是「只有一句引号、没有别的字」。 */
function isQuoteOnly(p: string): boolean {
  const t = p.trim()
  if (!/^[“「]/.test(t)) return false
  QUOTE.lastIndex = 0
  const m = QUOTE.exec(t)
  QUOTE.lastIndex = 0
  if (!m) return false
  return m.index === 0 && m.index + m[0].length >= t.length - 1
}

/** 下一段开头的主语就是刚说话的人（只认人物表、而且必须真的在开头）。 */
function speakerAtHead(head: string, roster: Roster): { name: string; id: string; player: boolean } | null {
  if (!head || /^[“「]/.test(head)) return null
  for (const cand of roster.names) {
    if (!head.startsWith(cand.name)) continue
    const tail = head.slice(cand.name.length, cand.name.length + 4).trim()
    /* 「陈远一脸懵逼」这类动作描写可以；「陈远的早餐」这种所属关系不算 */
    if (/^(的|之)/.test(tail)) continue
    return cand
  }
  return null
}

/** 叙述：按句切，短句并成一条，避免「他。」这种一屏幕一个字。 */
function narrationBeats(text: string, out: Beat[], prefix: string, para: number): void {
  const clean = text.replace(/[ \t]+/g, ' ').trim()
  if (!clean) return
  const sentences = splitSentences(clean)
  let buf = ''
  let n = 0
  const flush = () => {
    const t = buf.trim()
    if (!t) return
    n += 1
    out.push({ id: `${prefix}_v${n}`, kind: 'view', text: t, source: 'origin', para })
    buf = ''
  }
  for (const s of sentences) {
    if (buf && buf.length + s.length > BEAT_CHARS) flush()
    buf += s
    if (buf.length >= BEAT_CHARS) flush()
  }
  flush()
}

/**
 * 把一场的原文段落拆成分镜。
 *
 * @param scene 已装订 passage 的场景
 * @param bible 用来认出说话人（只认人物表里的名字，表外一律不标）
 */
export function splitScript(scene: Scene, characters: Character[]): Beat[] {
  const roster = rosterOf(characters)
  const out: Beat[] = []
  const prefix = `${scene.id}_b`
  let lastWho: { name: string; id: string; player: boolean } | null = null
  /* 上一句台词在第几段：同一段里连着的两句引号，才是同一个人的续话 */
  let lastWhoPara = -1
  let qn = 0

  for (let pi = 0; pi < scene.passage.length; pi++) {
    const p = String(scene.passage[pi] ?? '')
    if (!p.trim()) continue
    QUOTE.lastIndex = 0
    let cursor = 0
    let m: RegExpExecArray | null
    let found = false
    const quoteOnly = isQuoteOnly(p)
    /* 只说了一句话的那一段，说话人常常写在下段的开头：「“……”」+「林书彤一脸嫌弃地看着他。」
       这是有据可查的写法（下一段的主语就是刚开口的人），仍然只认人物表里的名字。 */
    const nextHead = quoteOnly ? String(scene.passage[pi + 1] ?? '').trim().slice(0, 8) : ''
    while ((m = QUOTE.exec(p))) {
      found = true
      narrationBeats(p.slice(cursor, m.index), out, prefix, pi)
      const line = m[1].replace(/\s+/g, ' ').trim()
      const before = p.slice(Math.max(0, m.index - 32), m.index)
      const after = p.slice(m.index + m[0].length, m.index + m[0].length + 24)
      const nearBefore = speakerNear(before, roster, 'before')
      const nearAfter = speakerNear(after, roster, 'after')
      const near = nearBefore && nearBefore.at >= before.length - 20 ? nearBefore : nearAfter
      const byNextPara = near ? null : speakerAtHead(nextHead, roster)
      /* 找不到明写的说话人就不标：宁可没有名字，也不要安到错的人头上 */
      const who: { name: string; id: string; player: boolean } | null =
        near ?? byNextPara ?? (lastWhoPara === pi ? lastWho : null)
      if (who) {
        lastWho = who
        lastWhoPara = pi
      }
      qn += 1
      out.push({
        id: `${prefix}_d${qn}`,
        kind: 'dialogue',
        text: line || truncate(m[0], 40),
        /* 这里只写人名，不写「你」：玩家可能扮演其中任何一个。
           把「你」留到渲染层按当前存档的主角换算，同一份分镜才能被所有人复用。 */
        ...(who ? { who: who.name, characterId: who.id } : {}),
        para: pi,
        source: 'origin',
      })
      cursor = m.index + m[0].length
    }
    if (!found) narrationBeats(p, out, prefix, pi)
    else narrationBeats(p.slice(cursor), out, prefix, pi)
  }
  return out
}

/** 空分镜的兜底：至少让这一场读到它自己的原文。 */
function ensureScript(scene: Scene, characters: Character[]): Beat[] {
  if (scene.script?.length) return scene.script
  if (scene.passage?.length) return splitScript(scene, characters)
  return [{ id: `${scene.id}_b1`, kind: 'view', text: scene.summary || scene.title, source: 'origin' }]
}

export interface ScriptStats {
  scenes: number
  beats: number
  dialogue: number
  added: number
}

/**
 * 给全书的每一场建立分镜。
 *
 * 已经有 script 的场景不会被覆盖——那是分镜师（或作者）已经拆好的版本。
 */
export function attachScripts(blueprint: Blueprint, characters: Character[]): ScriptStats {
  let beats = 0
  let dialogue = 0
  let added = 0
  let scenes = 0
  for (const scene of blueprint.scenes) {
    if (!scene.script?.length) {
      scene.script = splitScript(scene, characters)
      scenes += 1
    }
    beats += scene.script.length
    dialogue += scene.script.filter((b) => b.kind === 'dialogue').length
    added += scene.script.filter((b) => b.source === 'added').length
  }
  return { scenes, beats, dialogue, added }
}

/** 改过 passage 之后重建这一场的分镜（只重建，不碰别的场）。 */
export function rebuildScript(blueprint: Blueprint, sceneId: string, characters: Character[]): Scene | null {
  const scene = blueprint.scenes.find((s) => s.id === sceneId)
  if (!scene) return null
  scene.script = splitScript(scene, characters)
  return scene
}

/** 拿到一场的分镜；老存档没有 script 时现拆一份，保证界面永远有东西可读。 */
export function scriptOf(blueprint: Blueprint, sceneId: string, characters: Character[]): Beat[] {
  const scene = blueprint.scenes.find((s) => s.id === sceneId)
  if (!scene) return []
  /* 老工程没有分镜：拆好之后写回蓝图，下一次直接读，不用再拆 */
  if (!scene.script?.length) scene.script = ensureScript(scene, characters)
  return scene.script
}

/* ───────────────────────────── 删除：只能提议，不能执行 ───────────────────────────── */

/** 把一个删除提议挂到蓝图里（编译期或分镜师提出）。 */
export function addOmissions(
  blueprint: Blueprint,
  sceneId: string,
  by: Omission['by'],
  items: { from: string; reason: string }[],
): Omission[] {
  const scene = blueprint.scenes.find((s) => s.id === sceneId)
  if (!scene) return []
  const made: Omission[] = []
  for (const item of items) {
    const from = String(item.from ?? '').trim()
    if (from.length < 4) continue
    /* 必须在原文里逐字存在，否则就是模型自己编的一句话，不能当删除提议 */
    if (!scene.passage.some((p) => p.includes(from))) continue
    if (made.some((o) => o.from === from)) continue
    if ((blueprint.omissions ?? []).some((o) => o.sceneId === sceneId && o.from === from && o.status === 'pending')) continue
    made.push({
      id: newId('om'),
      sceneId,
      from,
      reason: String(item.reason ?? '').trim().slice(0, 200) || '模型建议省略',
      status: 'pending',
      by,
      at: Date.now(),
    })
  }
  blueprint.omissions = [...(blueprint.omissions ?? []), ...made]
  return made
}

export function pendingOmissions(blueprint: Blueprint): Omission[] {
  return (blueprint.omissions ?? []).filter((o) => o.status === 'pending')
}

/**
 * 作者确认（或拒绝）一条删除。
 *
 * 只有 approve 才会真的动 passage：把那几个字从段落里去掉，段落太短就整段拿掉，
 * 然后重建这一场的分镜。reject 只是标记，原文一个标点都不动。
 */
export function resolveOmission(
  blueprint: Blueprint,
  characters: Character[],
  omissionId: string,
  approve: boolean,
): { omission: Omission; scene: Scene | null; removed: string[] } | null {
  const om = (blueprint.omissions ?? []).find((o) => o.id === omissionId)
  if (!om) return null
  const scene = blueprint.scenes.find((s) => s.id === om.sceneId)
  if (!scene) return null
  if (!approve) {
    om.status = 'rejected'
    return { omission: om, scene, removed: [] }
  }
  const removed: string[] = []
  scene.passage = scene.passage
    .map((p) => {
      if (!p.includes(om.from)) return p
      removed.push(om.from)
      return p.replace(om.from, '').replace(/\s{2,}/g, ' ').trim()
    })
    .filter((p) => {
      const cjk = (p.match(/[\u4e00-\u9fa5]/g) ?? []).length
      return cjk >= 8
    })
  om.status = 'approved'
  rebuildScript(blueprint, scene.id, characters)
  return { omission: om, scene, removed }
}

/** 判断两个段落是否「同一条原文」，给需要核对的地方用。 */
export function sameLine(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, '').trim()
  return norm(a) === norm(b)
}

/** 把一整场分镜拼回纯文本，便于存档与回看。 */
export function scriptText(beats: Beat[]): string {
  return beats
    .map((b) => (b.kind === 'dialogue' ? `「${b.text}」` : b.text))
    .join('\n\n')
}

/** 只保留段落里的汉字，用于「这段话还在不在原文里」的核对。 */
export function cjkOnly(text: string): string {
  return (text.match(/[\u4e00-\u9fa5]/g) ?? []).join('')
}
