/**
 * 章节切分
 *
 * 优先识别「第一章 / 第二回 / 第三幕 / Chapter 3」这类标题；没有标题就按段落
 * 聚合成大小均衡的章节。切分必须稳健：原文再脏也不能丢内容。
 */

import { paragraphs, truncate } from '../util/misc.ts'

export interface Chapter {
  index: number
  title: string
  text: string
}

const HEADING = /^[ \t　]*((?:第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节幕卷篇])|(?:Chapter\s+[0-9]{1,3})|(?:#{1,2}\s+\S.{0,30}))[ \t　]*(.*)$/gm

export function splitNovel(raw: string): Chapter[] {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []

  const marks: { start: number; title: string }[] = []
  HEADING.lastIndex = 0
  for (const m of text.matchAll(HEADING)) {
    const index = m.index ?? 0
    if (index === 0 && text.startsWith('#')) {
      // markdown 标题：把首行当标题，但内容从正文开始
    }
    const head = (m[1] ?? '').trim()
    const tail = (m[2] ?? '').trim()
    // 标题里只要名字：「第一章 舔狗系统」→「舔狗系统」；界面上会自己补「第 N 章」
    const bare = head
      .replace(/^第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节幕卷篇]\s*/, '')
      .replace(/^Chapter\s+[0-9]{1,3}\s*/i, '')
      .replace(/^#+\s*/, '')
      .trim()
    const title = tail || bare
    marks.push({ start: index, title: title.slice(0, 30) })
  }

  if (marks.length >= 2) {
    const deltas = marks.slice(1).map((m, i) => m.start - marks[i]!.start)
    const avg = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length)
    if (avg > 300) {
      const out: Chapter[] = []
      for (let i = 0; i < marks.length; i++) {
        const from = marks[i]!.start
        const to = i + 1 < marks.length ? marks[i + 1]!.start : text.length
        const body = text.slice(from, to)
        const firstLine = body.slice(0, body.indexOf('\n') + 1 || 40)
        const content = body.slice(firstLine.length).trim()
        out.push({
          index: out.length,
          title: marks[i]!.title || `第${out.length + 1}章`,
          text: content.length > 40 ? content : body.trim(),
        })
      }
      return out.filter((c) => c.text.length > 0)
    }
  }

  // 无标题：按段落聚合
  const paras = paragraphs(text)
  if (paras.length <= 6) return [{ index: 0, title: '全文', text }]

  const targetSize = Math.max(800, Math.min(3000, Math.ceil(text.length / Math.max(2, Math.min(8, Math.ceil(text.length / 1600))))))
  const chapters: Chapter[] = []
  let buf: string[] = []
  let size = 0
  const flush = () => {
    if (!buf.length) return
    const body = buf.join('\n\n').trim()
    if (body) chapters.push({ index: chapters.length, title: `第${chapters.length + 1}章`, text: body })
    buf = []
    size = 0
  }
  for (const p of paras) {
    buf.push(p)
    size += p.length
    if (size >= targetSize) flush()
  }
  flush()
  if (!chapters.length) return [{ index: 0, title: '全文', text }]
  return chapters
}

/** 抽取用作开篇引子的一段。 */
export function openingExcerpt(chapters: Chapter[], maxLen = 240): string {
  const first = chapters[0]?.text ?? ''
  return truncate(first.replace(/\s+/g, ' ').trim(), maxLen)
}
