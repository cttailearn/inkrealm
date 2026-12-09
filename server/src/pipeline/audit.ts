/**
 * 结构体检：把蓝图里的结构问题用确定性规则算出来——不是模型判断。
 *
 * 为什么需要它：模型编出来的关卡一定会有漏。指向不存在场景的分支、从开局走不到的场景、
 * 没有任何出口的死路、悄悄失效的条件（引用了不存在的属性或主角）——编译期不拦，
 * 游玩时才会以「点了没反应」「卡死在空白页」的形式暴露，而那时玩家已经读了一半。
 * 规则算一遍只要几毫秒，而且同样的蓝图永远得到同样的结论（只有 `at` 会变）。
 *
 * 纯函数：不读文件、不调模型、不改入参。
 *
 * 取舍（都是为了不误报）：
 * - 老工程没有 avatars：avatar / talent 条件一律不查——那时根本没有「可选主角」这回事。
 * - 属性表整个是空的：requires.stat / check.stat 一律不查——没有可比对的键，
 *   把每条分支都报一遍只是噪声，真正的问题是「属性表没配」。
 * - 开局场景不存在：不再逐场报 unreachable-scene（走不到是因为没有起点，opening-missing 已经说了）。
 * - 没有 canon 分支的场次只报 no-canon，不再重复报 canon-broken。
 * - 段内选择点里 to 等于本场 id 是合法的（「读完这一场再选」），只有章末分支才算 self-loop。
 * - dead-end 只看「有没有分支」，不看分支指向哪里——指向不存在的场景由 dangling-branch 单独报。
 * - requires.flag / requires.item 不做白名单校验：flag 由任意分支的 effects 写入，无法穷举；
 *   item 要翻世界圣经的物品表，而 bible 是可选参数。
 * - proposals（提议中、还没落库的分支）不参与体检：它们还没被作者点头。
 */

import type {
  Act,
  AuditCode,
  AuditIssue,
  AuditReport,
  AuditSeverity,
  Blueprint,
  Branch,
  BranchRequirement,
  Checkpoint,
  Scene,
  WorldBible,
} from '../../../shared/types.ts'
import { CONDITION_ALIASES } from '../game/conditions.ts'

/** 规则版本：任何一条判定改了就把这个数字 +1，旧报告随之作废。 */
export const AUDIT_RULES = 1

/** 严重度排序：error 在前，warn 居中，info 在后。 */
const SEVERITY_RANK: Record<AuditSeverity, number> = { error: 0, warn: 1, info: 2 }

/** 一条 issue 落在蓝图的哪个位置——排序靠它，结果才是确定的。 */
interface Where {
  sceneId?: string
  branchId?: string
  checkpointId?: string
  actId?: string
  /** 场景在 scenes 数组里的下标；不属于任何场景的问题（开局、幕）为 -1 */
  sceneIndex?: number
  /** 分支在本场里的序号（章末分支在前，段内选择点的分支接在后面）；场景级问题为 -1 */
  branchIndex?: number
}

interface Draft {
  issue: AuditIssue
  rank: number
  sceneIndex: number
  branchIndex: number
  /** 规则执行次序：同一位置上的几条按规则次序排 */
  seq: number
}

function hasText(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** 这个条件是不是真的挡住了什么人（空对象、空字符串都等于没挡）。 */
function hasGate(req: BranchRequirement | undefined): boolean {
  if (!req) return false
  return Object.values(req).some((v) => v !== undefined && v !== null && v !== '')
}

function sceneLabel(scene: Scene): string {
  return `「${scene.title || scene.id}」`
}

function branchLabel(branch: Branch): string {
  return `「${branch.text || branch.id}」`
}

/** 一场戏通向哪些场景：章末分支 + 段内选择点的分支。 */
function targetsOf(scene: Scene): string[] {
  const out: string[] = []
  for (const b of scene.branches ?? []) out.push(b.to)
  for (const cp of scene.checkpoints ?? []) for (const b of cp.branches ?? []) out.push(b.to)
  return out
}

/** 把一组 id 写进 fix 里，太多就截断——fix 要能照做，不是把整张表倒出来。 */
function listIds(ids: Iterable<string>, max = 8): string {
  const list = [...ids]
  if (!list.length) return '（现在一个都没有）'
  return list.slice(0, max).join('、') + (list.length > max ? ' 等' : '')
}

/**
 * 给一份蓝图做结构体检。
 *
 * @param blueprint 要检查的蓝图（只读，不会被改动）
 * @param bible 世界圣经。这一版的规则用不到它；签名先留在这里，是因为下一条规则
 *              （核对 requires.item 是不是真的存在）要翻它的物品表。
 */
export function auditBlueprint(blueprint: Blueprint, bible?: WorldBible): AuditReport {
  const scenes: Scene[] = Array.isArray(blueprint.scenes) ? blueprint.scenes : []
  const acts: Act[] = Array.isArray(blueprint.acts) ? blueprint.acts : []

  const sceneIds = new Set<string>(scenes.map((s) => s.id))
  const sceneById = new Map<string, Scene>()
  for (const scene of scenes) if (!sceneById.has(scene.id)) sceneById.set(scene.id, scene)
  const actIds = new Set<string>(acts.map((a) => a.id))

  const statKeys = new Set<string>((blueprint.systems?.stats ?? []).map((d) => d.key))
  /** 属性表整个是空的：没有可比对的键，此时把每条分支都报一遍只是噪声 */
  const statTableKnown = statKeys.size > 0

  const avatars = blueprint.avatars ?? []
  /** 老工程没有 avatars：avatar / talent 条件一律跳过 */
  const avatarsKnown = avatars.length > 0
  const avatarIds = new Set<string>(avatars.map((a) => a.id))
  const talentIds = new Set<string>(avatars.flatMap((a) => (a.talents ?? []).map((t) => t.id)))

  const sceneList = listIds(sceneIds)
  const statList = listIds(statKeys)
  const avatarList = listIds(avatarIds)
  const talentList = listIds(talentIds)

  const drafts: Draft[] = []
  let seq = 0
  const push = (
    code: AuditCode,
    severity: AuditSeverity,
    message: string,
    fix: string,
    where: Where = {},
  ): void => {
    const issue: AuditIssue = { code, severity, message, fix }
    if (where.sceneId !== undefined) issue.sceneId = where.sceneId
    if (where.branchId !== undefined) issue.branchId = where.branchId
    if (where.checkpointId !== undefined) issue.checkpointId = where.checkpointId
    if (where.actId !== undefined) issue.actId = where.actId
    drafts.push({
      issue,
      rank: SEVERITY_RANK[severity],
      sceneIndex: where.sceneIndex ?? -1,
      branchIndex: where.branchIndex ?? -1,
      seq: seq++,
    })
  }

  /* ───────────── 开局 ───────────── */

  const openingId = blueprint.opening?.sceneId ?? ''
  if (!sceneIds.has(openingId)) {
    push(
      'opening-missing',
      'error',
      `开局场景「${openingId || '（空）'}」不在场景表里，游戏从第一幕就走不动。`,
      `把 opening.sceneId 改成真实存在的场景 id（现有：${sceneList}），或补上「${openingId || '（空）'}」这一场。`,
    )
  }

  /* ───────────── 逐场 ───────────── */

  /** 分支的开启条件有没有引用不存在的东西（只在有据可查时才查）。 */
  const auditRequires = (req: BranchRequirement, from: string, where: Where): void => {
    if (req.avatar !== undefined && avatarsKnown && !avatarIds.has(req.avatar)) {
      push(
        'unknown-requires',
        'error',
        `${from}要求扮演「${req.avatar}」，但主角表里没有这个人，这个条件永远不会成立。`,
        `把 requires.avatar 改成现有主角之一（${avatarList}），或在 avatars 里补上「${req.avatar}」。`,
        where,
      )
    }
    if (req.talent !== undefined && avatarsKnown && !talentIds.has(req.talent)) {
      push(
        'unknown-requires',
        'error',
        `${from}要求能力「${req.talent}」，但没有任何主角带这项能力，这个条件永远不会成立。`,
        `把 requires.talent 改成现有能力之一（${talentList}），或给某个主角补上「${req.talent}」这项能力。`,
        where,
      )
    }
    if (req.stat !== undefined && statTableKnown && !statKeys.has(req.stat)) {
      push(
        'unknown-requires',
        'error',
        `${from}的条件要求属性「${req.stat}」，系统属性表里没有这个键，条件会被静默当成 0。`,
        `把 requires.stat 改成现有属性之一（${statList}），或在 systems.stats 里补上「${req.stat}」。`,
        where,
      )
    }
    if (req.visited !== undefined && !sceneIds.has(req.visited)) {
      push(
        'unknown-requires',
        'error',
        `${from}要求先去过「${req.visited}」，但场景表里没有这一场，这个条件永远不会成立。`,
        `把 requires.visited 改成真实存在的场景 id（${sceneList}），或删掉这个条件。`,
        where,
      )
    }
  }

  scenes.forEach((scene, index) => {
    const isLast = index === scenes.length - 1
    const next: Scene | undefined = scenes[index + 1]
    const branches: Branch[] = scene.branches ?? []
    const checkpoints: Checkpoint[] = scene.checkpoints ?? []
    const passage: string[] = scene.passage ?? []
    const coverage = blueprint.coverage
    const partial = !!coverage && coverage.to < coverage.total

    /* 正文 */
    if (passage.length === 0) {
      push(
        'empty-passage',
        'error',
        `${sceneLabel(scene)}没有正文（passage 是空的），玩家翻到这一场只看到一片空白。`,
        '给这一场装上原文段落（passage 至少一段）；如果这一场本就不该存在，把它从 scenes 和所属幕的 sceneIds 里一起去掉。',
        { sceneId: scene.id, sceneIndex: index },
      )
    }

    /* 出口：章末分支，或带选项的段内选择点 */
    const hasExit = branches.length > 0 || checkpoints.some((cp) => (cp.branches?.length ?? 0) > 0)
    if (!hasExit) {
      if (isLast && partial) {
        push(
          'dead-end',
          'info',
          `${sceneLabel(scene)}没有出口，但它是只编到第 ${coverage?.to} 章（全书 ${coverage?.total} 章）的最后一场：连载到此为止，续编后接上。`,
          '续编时在它后面追加新场景，并把它的原典分支接到新场景上。',
          { sceneId: scene.id, sceneIndex: index },
        )
      } else {
        push(
          'dead-end',
          'error',
          `${sceneLabel(scene)}没有任何出口（既没有章末分支，也没有带选项的段内选择点），玩家会卡死在这一场。`,
          '给它至少加一条章末分支（to 指向真实存在的场景），或加一个带选项的段内选择点。',
          { sceneId: scene.id, sceneIndex: index },
        )
      }
    }

    /* 场景级检定用的属性 */
    if (scene.check && statTableKnown && !statKeys.has(scene.check.stat)) {
      push(
        'check-stat-unknown',
        'error',
        `${sceneLabel(scene)}的检定用了属性「${scene.check.stat}」，系统属性表里没有这个键，掷骰时会被悄悄当成默认值。`,
        `把 check.stat 改成现有属性之一（${statList}），或在 systems.stats 里补上「${scene.check.stat}」。`,
        { sceneId: scene.id, sceneIndex: index },
      )
    }

    /* 原典：一条都不能多，一条都不能少，而且必须接到下一场 */
    const canons = branches.filter((b) => b.kind === 'canon')
    if (!isLast && canons.length === 0) {
      push(
        'no-canon',
        'warn',
        `${sceneLabel(scene)}没有原典分支，顺着原典读不到下一场${next ? sceneLabel(next) : ''}。`,
        `加一条 kind 为 canon 的章末分支，to 指向${next ? `下一场 ${sceneLabel(next)}（${next.id}）` : '下一场'}。`,
        { sceneId: scene.id, sceneIndex: index },
      )
    }
    if (canons.length >= 2) {
      push(
        'multi-canon',
        'warn',
        `${sceneLabel(scene)}有 ${canons.length} 条原典分支（${canons.map(branchLabel).join('、')}），主线被拆成了几条互相竞争的「正史」。`,
        '只留一条 canon，其余改成 side / secret / leave，或者直接删掉。',
        { sceneId: scene.id, sceneIndex: index },
      )
    }
    if (!isLast && next && canons.length > 0 && !canons.some((b) => b.to === next.id)) {
      const targets = [...new Set(canons.map((b) => b.to))].join('、')
      push(
        'canon-broken',
        'warn',
        `${sceneLabel(scene)}的原典分支指向「${targets}」，没有接上下一场 ${sceneLabel(next)}，原典链在这里断了。`,
        `把原典分支的 to 改成「${next.id}」，让这一场顺着原典读到下一场。`,
        { sceneId: scene.id, sceneIndex: index },
      )
    }

    /* 分支：章末在前，段内选择点的分支接在后面，共用一个序号 */
    let ordinal = 0
    const checkBranch = (branch: Branch, branchIndex: number, checkpoint?: Checkpoint): void => {
      const where: Where = { sceneId: scene.id, branchId: branch.id, sceneIndex: index, branchIndex }
      if (checkpoint) where.checkpointId = checkpoint.id
      const from = checkpoint
        ? `${sceneLabel(scene)}的段内选择点「${checkpoint.id}」里的选项${branchLabel(branch)}`
        : `${sceneLabel(scene)}的选项${branchLabel(branch)}`

      if (!sceneIds.has(branch.to)) {
        push(
          'dangling-branch',
          'error',
          `${from}指向不存在的场景「${branch.to}」，玩家点了会走进空白。`,
          `把 to 改成真实存在的场景 id（${sceneList}），或补上「${branch.to}」这一场。`,
          where,
        )
      }
      /*
       * 段内选择点里 to 等于本场 id 通常是合法的（「读完这一段再选」）——
       * 但有一个例外：选择点压在本场**最后一段**上时，本场已经读完了，
       * 它和章末选项站在同一个位置，「留在本场」只会推一个空游标出去，
       * 屏幕上不出现新字、同一批选项原样再来一遍。这种和章末自环一样要报。
       *
       * 最后一场是唯一的例外：那儿的正文读到末尾就直接收尾了，
       * 这些选项玩家一次都点不到（结局先弹出来）。作者改不了，也不该改——
       * 所以只留一句提醒，别让它混进「建议修」里催人。
       */
      const atSceneEnd = Boolean(checkpoint && checkpoint.para >= scene.passage.length - 1)
      if ((!checkpoint || atSceneEnd) && branch.to === scene.id) {
        if (isLast) {
          push(
            'self-loop',
            'info',
            `${from}指向本场自己。它就在收尾处——玩家读到这一场末尾就直接拿到结局了，这条选项其实点不到。`,
            '不用改：留在原处不会让人卡住。若想让它真的算一次抉择，得在它后面再补一场正文，让它不站在末段上。',
            where,
          )
        } else {
          push(
            'self-loop',
            'warn',
            checkpoint
              ? `${from}指向本场自己，而这个选择点已经在本场最后一段上——本场没有下一段可读了，玩家选它只会原地打转。`
              : `${from}指向本场自己，玩家选它只会原地打转。`,
            '把 to 改成别的场景；如果只是想「读完这一场再选」，把它放进段内选择点里——那里 to 等于本场 id 是合法的（前提是后面还有段落没读）。',
            where,
          )
        }
      }
      if (branch.kind === 'secret' && !hasGate(branch.requires)) {
        push(
          'secret-no-gate',
          'warn',
          `${from}是隐秘分支却没有任何条件，谁都看得见，它就不隐秘了。`,
          "给它加 requires（例如 { stat: 'insight', min: 8 }、{ avatar: '…' } 或 { talent: '…' }），或者把 kind 改成 side。",
          where,
        )
      }
      if (branch.requires) auditRequires(branch.requires, from, where)
      if (branch.check && statTableKnown && !statKeys.has(branch.check.stat)) {
        push(
          'check-stat-unknown',
          'error',
          `${from}的检定用了属性「${branch.check.stat}」，系统属性表里没有这个键，掷骰时会被悄悄当成默认值。`,
          `把 check.stat 改成现有属性之一（${statList}），或在 systems.stats 里补上「${branch.check.stat}」。`,
          where,
        )
      }
      if (!hasText(branch.evidence) && branch.by !== 'author') {
        push(
          'no-evidence',
          'info',
          `${from}没有写依据，看不出它在替原文里的哪一句话说话。`,
          '给 evidence 写一句原文摘句，或一句「因为第 N 章里他确实这么做了」；如果这是你自己写的分支，把 by 标成 author 就不必写依据。',
          where,
        )
      }
    }

    for (const branch of branches) {
      checkBranch(branch, ordinal)
      ordinal++
    }

    for (const cp of checkpoints) {
      const cpBranches: Branch[] = cp.branches ?? []
      const base = ordinal
      const where: Where = { sceneId: scene.id, checkpointId: cp.id, sceneIndex: index, branchIndex: base }

      if (cpBranches.length === 0) {
        push(
          'checkpoint-branch',
          'error',
          `${sceneLabel(scene)}的段内选择点「${cp.id}」没有任何选项，玩家读到这里会停在一个空菜单上。`,
          '给这个选择点至少加一条分支（to 可以是本场 id，表示读完这一场再选），或者把它删掉。',
          where,
        )
      }

      /* 锚点必须逐字取自本场正文，而且必须就在 para 指的那一段里 */
      const anchor = typeof cp.anchor === 'string' ? cp.anchor : ''
      const foundAt = hasText(anchor) ? passage.findIndex((para) => para.includes(anchor)) : -1
      const paraOk = Number.isInteger(cp.para) && cp.para >= 0 && cp.para < passage.length
      if (foundAt < 0) {
        push(
          'checkpoint-anchor',
          'error',
          `${sceneLabel(scene)}的段内选择点「${cp.id}」的锚点${hasText(anchor) ? `「${anchor}」不在本场正文里逐字存在` : '是空的'}，运行时找不到它，选项永远不会出现。`,
          '把 anchor 改成从本场 passage 里逐字抄下来的一句（一个字都不要改），并把 para 改成它所在的段号。',
          where,
        )
      } else if (!paraOk) {
        push(
          'checkpoint-anchor',
          'error',
          `${sceneLabel(scene)}的段内选择点「${cp.id}」的 para=${cp.para} 越界（本场只有 ${passage.length} 段）。`,
          `把 para 改成锚点所在的段号 ${foundAt}。`,
          where,
        )
      } else {
        const target: string | undefined = passage[cp.para]
        if (target === undefined || !target.includes(anchor)) {
          push(
            'checkpoint-anchor',
            'error',
            `${sceneLabel(scene)}的段内选择点「${cp.id}」的锚点「${anchor}」不在第 ${cp.para} 段里（它在第 ${foundAt} 段）。`,
            `把 para 改成 ${foundAt}，或把 anchor 换成第 ${cp.para} 段里逐字存在的一句。`,
            where,
          )
        }
      }

      for (const branch of cpBranches) {
        checkBranch(branch, ordinal, cp)
        ordinal++
      }
    }
  })

  /* ───────────── 可达性：从开局沿所有分支目标走一遍 ───────────── */

  if (sceneIds.has(openingId)) {
    const reached = new Set<string>([openingId])
    const queue: string[] = [openingId]
    while (queue.length > 0) {
      const id = queue.shift()
      if (id === undefined) break
      const scene = sceneById.get(id)
      if (!scene) continue
      for (const target of targetsOf(scene)) {
        if (!sceneIds.has(target) || reached.has(target)) continue
        reached.add(target)
        queue.push(target)
      }
    }
    scenes.forEach((scene, index) => {
      if (reached.has(scene.id)) return
      push(
        'unreachable-scene',
        'warn',
        `${sceneLabel(scene)}从开局走不到：没有任何一条分支（章末或段内选择点）通向它。`,
        `从某一场加一条 to 指向「${scene.id}」的分支，或把 opening.sceneId 改成它；如果它本就不该存在，删掉它。`,
        { sceneId: scene.id, sceneIndex: index },
      )
    })
  }

  /* ───────────── 结局 ───────────── */

  /*
   * 结局长着一个 condition 字段，但那是人话，不是判据。
   * 真正的问题在于：条件里提到的那些名字，全书有没有被写过一次？
   * 「赵玉琪好感度 >= 60」写在一个一条 relations 都没加过的书里，
   * 这个结局就永远不会照条件发生——玩家打出来的永远是别的结局。
   * 这类问题在编译期就该暴露，而不是等玩到最后一页才觉得不对。
   */
  const writtenFlags = new Set<string>()
  const writtenClocks = new Set<string>()
  const writtenRelations = new Set<string>()
  const writtenStats = new Set<string>()
  const collectWrites = (delta: Branch['effects']): void => {
    if (!delta) return
    for (const k of Object.keys(delta.flags ?? {})) writtenFlags.add(k)
    for (const k of Object.keys(delta.clocks ?? {})) writtenClocks.add(k)
    for (const k of Object.keys(delta.relations ?? {})) writtenRelations.add(k)
    for (const k of Object.keys(delta.stats ?? {})) writtenStats.add(k)
  }
  for (const scene of scenes) {
    for (const b of scene.branches ?? []) {
      collectWrites(b.effects)
      collectWrites(b.failEffects)
    }
    for (const cp of scene.checkpoints ?? []) {
      for (const b of cp.branches ?? []) {
        collectWrites(b.effects)
        collectWrites(b.failEffects)
      }
    }
  }
  const clockKeys = new Set((blueprint.systems?.clocks ?? []).map((c) => c.key))

  /* 人名 → 人物 id：结局条件写的是「赵玉琪好感度」，分支效果记的是 relations.char_2，
     不建这张表就永远对不上，会误报成「没人写过」。 */
  const nameToId = new Map<string, string>()
  for (const c of bible?.characters ?? []) {
    if (!c?.id) continue
    for (const n of [c.name, ...(c.aliases ?? [])]) if (n) nameToId.set(n, c.id)
  }
  /** 把「赵玉琪」这种写法解析成 relations 表里真正用的键；解析不出来就原样返回。 */
  const resolveRelKey = (who: string): string => {
    if (writtenRelations.has(who)) return who
    const byName = nameToId.get(who)
    if (byName && writtenRelations.has(byName)) return byName
    /* 别名/简称：找关系表里包含这个字的那个键 */
    const fuzzy = [...writtenRelations].find((k) => k.includes(who) || (byName ? k.includes(byName) : false))
    return fuzzy ?? who
  }

  /**
   * 条件里提到、但全书从没被写过的字段。空数组表示这个结局至少是被写过的世界能走到的。
   */
  const neverWritten = (condition: string): string[] => {
    const out: string[] = []
    /* relations.x 与「某某好感度」 */
    for (const m of condition.matchAll(/relations\.([^\s&|,，。]+)/g)) {
      const key = resolveRelKey(m[1]!)
      if (!writtenRelations.has(key)) out.push(`relations.${m[1]}`)
    }
    for (const m of condition.matchAll(/([\u4e00-\u9fa5]{2,4})(?:好感度|好感|关系)/g)) {
      const who = m[1]!
      const key = resolveRelKey(who)
      if (!writtenRelations.has(key)) out.push(`${who}好感度`)
    }
    /* flags.x：同一个量被写成两个名字时（flags.exposed / clocks.expose），
       别因为名字不同就判成「没人写过」 */
    for (const m of condition.matchAll(/flags\.([A-Za-z_][\w]*)/g)) {
      const key = m[1]!
      if (writtenFlags.has(key) || writtenClocks.has(key)) continue
      const alias = CONDITION_ALIASES[key] ?? []
      if (alias.some((a) => writtenFlags.has(a) || writtenClocks.has(a))) continue
      out.push(`flags.${key}`)
    }
    /* 裸属性键：既不是属性也不是时钟，也不是认识的那几个表 */
    for (const m of condition.matchAll(/(?:^|[^.\w])([A-Za-z_][\w]*)\s*(?:>=|<=|==|!=|>|<)/g)) {
      const name = m[1]!
      if (['flags', 'clocks', 'relations', 'stats', 'true', 'false'].includes(name)) continue
      if (!writtenStats.has(name) && !clockKeys.has(name) && (blueprint.systems?.stats ?? []).every((s) => s.key !== name)) {
        out.push(name)
      }
    }
    return [...new Set(out)]
  }

  /*
   * 光有「有人写」还不够，还要看**加起来够不够**。
   * 关系账本里每一笔最多 3，全书八百条分支加起来也许刚够 60；
   * 但如果一百条分支加起来才 12，那「>= 60」这个结局仍然是画出来的饼。
   * 这里按上限估一遍：把同一张表里同一把键的正增量全加起来，跟门槛比一比。
   */
  const reach = new Map<string, number>()
  const tally = (delta: Branch['effects'], positiveOnly: boolean): void => {
    if (!delta) return
    for (const [k, v] of Object.entries(delta.relations ?? {})) {
      const n = Number(v)
      if (!Number.isFinite(n)) continue
      if (positiveOnly && n <= 0) continue
      reach.set(`relations.${k}`, (reach.get(`relations.${k}`) ?? 0) + n)
    }
    for (const [k, v] of Object.entries(delta.stats ?? {})) {
      const n = Number(v)
      if (!Number.isFinite(n)) continue
      if (positiveOnly && n <= 0) continue
      reach.set(`stats.${k}`, (reach.get(`stats.${k}`) ?? 0) + n)
    }
  }
  for (const scene of scenes) {
    for (const b of scene.branches ?? []) {
      tally(b.effects, true)
      tally(b.failEffects, true)
    }
    for (const cp of scene.checkpoints ?? []) {
      for (const b of cp.branches ?? []) {
        tally(b.effects, true)
        tally(b.failEffects, true)
      }
    }
  }

  /** 条件里对某个量要求的下限，够不够全书加起来写出来。够不到就返回那句说明。 */
  const outOfReach = (condition: string): string[] => {
    const out: string[] = []
    for (const m of condition.matchAll(/([A-Za-z_][\w.]*)\s*>=\s*(\d+(?:\.\d+)?)/g)) {
      const key = m[1]!
      const need = Number(m[2])
      const have = reach.get(key) ?? (writtenStats.has(key) ? reach.get(`stats.${key}`) : undefined)
      if (have === undefined) continue
      if (have < need) out.push(`${key} 全书最多只能加到 ${have}，条件却要求 >= ${need}`)
    }
    /* 「赵玉琪好感度 >= 60」这种人话 */
    for (const m of condition.matchAll(/([\u4e00-\u9fa5]{2,4})(?:好感度|好感)\s*>=?\s*(\d+)/g)) {
      const who = m[1]!
      const need = Number(m[2])
      const entry = [...reach.entries()].find(([k]) => k.startsWith('relations.') && k.includes(who))
      if (!entry) continue
      if (entry[1] < need) out.push(`${who}的好感度全书最多只能加到 ${entry[1]}，条件却要求 >= ${need}`)
    }
    return out
  }

  /*
   * 「这个量没人写」最容易让人一头雾水：作者看到 `flags.zhengbin_grudge` 会想
   * 「我明明写过郑斌这条线啊」。所以顺手从书里已经记账的名字里挑几个最像的，
   * 直接摆在报告里——多数时候是同一个概念换了名字（grudge / provoked / humiliated），
   * 作者看一眼就知道该把条件改成哪个，或者该在哪条分支上补一笔。
   */
  const namePool = (): string[] => {
    const out = new Set<string>()
    for (const k of writtenFlags) out.add(k)
    for (const k of writtenClocks) out.add(k)
    for (const k of writtenRelations) out.add(k)
    for (const k of writtenStats) out.add(k)
    return [...out]
  }
  const tokensOf = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .split(/[_\-.\s]+|(?=[\u4e00-\u9fa5])/u)
        .filter((t) => t.length > 1),
    )
  const nearbyHint = (missing: string[]): string => {
    const pool = namePool()
    const hints: string[] = []
    for (const name of missing) {
      const bare = name.replace(/^(flags|clocks|relations|stats)\./, '').replace(/好感度$/, '')
      const want = tokensOf(bare)
      if (!want.size) continue
      const scored = pool
        .map((cand) => {
          const have = tokensOf(cand.replace(/^(flags|clocks|relations|stats)\./, ''))
          let hit = 0
          for (const t of want) if (have.has(t)) hit += 1
          return { cand, hit }
        })
        .filter((r) => r.hit > 0)
        .sort((a, b) => b.hit - a.hit)
        .slice(0, 3)
        .map((r) => r.cand.replace(/^(flags|clocks|relations|stats)\./, ''))
      if (scored.length) hints.push(`「${bare}」——书里最接近的是 ${scored.join('、')}`)
    }
    return hints.length ? `书里记账过的相近名字：${hints.join('；')}。可能是同一个意思换了个写法，把条件改成它就行。` : ''
  }

  for (const ending of blueprint.endings ?? []) {
    const missing = neverWritten(ending.condition ?? '')
    /* 只对真正的技术引用报警：条件全是大白话（「走完终幕」）时 missing 为空，不吵 */
    if (missing.length) {
      push(
        'ending-unreachable',
        'warn',
        `结局「${ending.title || ending.id}」的条件写着「${ending.condition}」，但全书没有任何一条分支写过 ${missing.join('、')}——这个结局不会照条件发生。${nearbyHint(missing)}`,
        `在合适的分支 effects 里补上 ${missing.map((m) => (m.includes('好感度') ? 'relations.{人物id}: 数值' : m)).join('、')}，或把这个结局的条件改成书里真的有人在维护的量。`,
      )
      continue
    }
    const short = outOfReach(ending.condition ?? '')
    if (short.length) {
      push(
        'ending-unreachable',
        'warn',
        `结局「${ending.title || ending.id}」的条件够不着：${short.join('；')}。`,
        '把门槛降到全书加得出来的数，或给通向这个结局的那几条分支加大 effects——否则玩家打不到这个结局。',
      )
    }
  }

  /* ───────────── 幕 ───────────── */

  for (const act of acts) {
    const ids = act.sceneIds ?? []
    if (ids.length === 0) {
      push(
        'act-orphan',
        'warn',
        `「${act.title || act.id}」这一幕里没有任何场景。`,
        '把属于这一幕的场景 id 填进 sceneIds，或者把这一幕删掉。',
        { actId: act.id },
      )
    }
    for (const id of ids) {
      if (sceneIds.has(id)) continue
      push(
        'act-orphan',
        'warn',
        `「${act.title || act.id}」引用了不存在的场景「${id}」。`,
        `把 sceneIds 里的「${id}」改成真实存在的场景 id（${sceneList}），或补上那一场。`,
        { actId: act.id },
      )
    }
  }
  scenes.forEach((scene, index) => {
    if (actIds.has(scene.actId)) return
    push(
      'act-orphan',
      'warn',
      `${sceneLabel(scene)}的 actId「${scene.actId || '（空）'}」不属于任何一幕。`,
      '把它的 actId 改成现有某一幕的 id，或新建一幕并把这一场写进那一幕的 sceneIds。',
      { sceneId: scene.id, actId: scene.actId, sceneIndex: index },
    )
  })

  /* ───────────── 排序：先 error，再 warn，再 info；同类按场景顺序、分支顺序 ───────────── */

  drafts.sort(
    (a, b) => a.rank - b.rank || a.sceneIndex - b.sceneIndex || a.branchIndex - b.branchIndex || a.seq - b.seq,
  )

  return { issues: drafts.map((d) => d.issue), at: Date.now(), rules: AUDIT_RULES }
}
