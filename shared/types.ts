/**
 * 墨境 InkRealm — 共享契约
 * 服务端与前端共用的类型定义。纯类型 + 少量常量，无运行时依赖。
 */

/* ─────────────────────────── 通用 ─────────────────────────── */

export type Lang = 'zh-CN' | 'en'

export type ProjectStatus = 'draft' | 'compiling' | 'ready' | 'error'

export interface ProjectStats {
  sourceChars: number
  chapters: number
  scenes: number
  characters: number
  turns: number
}

/**
 * 已编译的章节范围。
 *
 * 长篇可以只先编一段（`to` < `total`），剩下的以后接着编；
 * 续编时只在末尾追加新场景，已经读过的正文一个字都不动。
 */
export interface ChapterCoverage {
  /** 从第几章开始（目前总是 1） */
  from: number
  /** 编到第几章（含） */
  to: number
  /** 全书一共多少章 */
  total: number
}

export interface ProjectMeta {
  id: string
  title: string
  author: string
  createdAt: string
  updatedAt: string
  status: ProjectStatus
  hue: number
  glyph: string
  stats: ProjectStats
  logline?: string
  /** 有存档可直接续玩 */
  hasSave: boolean
  /** 用户提出的改编要求；为空表示一字不改地照原文生成 */
  adaptation?: string
  /** 实际在原文里改动了几处（0 表示提了要求但没能落地） */
  adaptationApplied?: number
  /**
   * 已经编进游戏里的章节范围。
   * 长篇可以先编前 N 章，之后再「续编」把后面的章节接上去。
   */
  coverage?: ChapterCoverage
  /** 这一版是用什么配方编出来的（模型、参数、提示词快照）。改配方就该重编。 */
  recipe?: CompileRecipe
  error?: string
  /**
   * 编译进度（0-100）。编译要跑几十分钟，这期间随时能关页面：
   * 回来时不用重跑，看一眼这里就知道编到哪一步了。
   */
  progress?: number
  /** 正在跑的那一步叫什么（没有就是还没开始或已经结束） */
  stage?: string
  /** 每一步的状态与耗时。断点续编时也用它告诉用户「上次编到哪」 */
  steps?: CompileStep[]
  /** 上次中断时有没有留下能接着用的断点（有就不必重跑已编好的部分） */
  resumable?: boolean
  /**
   * 断点里编到第几章。
   *
   * 断点的指纹把章数算在内（同一段原文编 30 章与编 100 章不是同一件事），
   * 所以重试时必须按这个章数重新发起，否则指纹对不上，几十卷已编好的内容直接作废。
   */
  resumeChapters?: number
}

/* ─────────────────────────── 世界圣经 ─────────────────────────── */

export interface Faction {
  id: string
  name: string
  goal: string
  stance: string
  desc: string
}

export interface WorldRule {
  name: string
  desc: string
  constraint: string
}

export interface Conflict {
  name: string
  sides: string
  stakes: string
}

export interface WorldCore {
  name: string
  era: string
  synopsis: string
  geography: { name: string; desc: string }[]
  factions: Faction[]
  rules: WorldRule[]
  conflicts: Conflict[]
}

export interface Personality {
  traits: string[]
  values: string[]
  fears: string[]
  voice: string
}

export type CharacterRole = 'player' | 'ally' | 'antagonist' | 'neutral'

export interface Character {
  id: string
  name: string
  aliases: string[]
  role: CharacterRole
  title: string
  age: string
  appearance: string
  personality: Personality
  motivation: string
  secret: string
  relationships: { target: string; type: string; note: string }[]
  arc: { start: string; turn: string; end: string }
  stats: Record<string, number>
  hue: number
  /**
   * 这个人在第几章第一次出场（1 基）。
   *
   * 长篇靠它做「滚动名册」：编到第 30 章时只把 firstChapter <= 30 的人交给关卡设计师，
   * 否则后面才登场的人会提前出现在前面的场景里——那是剧透，也是不忠于原文。
   */
  firstChapter?: number
}

/**
 * 一项能力：玩家开局时从同一个主角的几项里挑一项。
 *
 * 能力只做三件事，而且都不碰正文：给开局加成、给某一类检定加值、
 * 解锁别人看不到的选项。它永远不会改变你读到的原文。
 */
export interface Talent {
  id: string
  name: string
  /** 一句话说清「你为什么能做到这件事」 */
  blurb: string
  /** 长一点的解释，给选择界面用 */
  desc: string
  /** 开局一次性的加成 */
  grant?: StateDelta
  /** 常驻检定加值：某一类掷骰永远 +value */
  bonus?: { stat: string; value: number }
  /** 解锁哪些分支（在 reset 里与 requires.talent 对齐） */
  unlocks?: string[]
}

/**
 * 一个可以扮演的人。
 *
 * characterId 指向人物表里真实存在的人——名字、关系、说话方式全都是原文里有的，
 * 所以换主角不需要改一个字原文，只是换了一个视角去读同一本书。
 */
export interface Avatar {
  id: string
  characterId: string
  /** 选择界面上的一句话：这个人开局站在哪里、身上压着什么 */
  situation: string
  /** 他为什么要往下走（作为开局目标写进 agenda） */
  drive: string
  /** 选他时额外给的初始属性（在人物卡换算之后再叠） */
  stats?: Record<string, number>
  /** 开局就有的东西 */
  items?: string[]
  /** 这个视角下，谁最容易先找上你（仅用于界面提示） */
  focus?: string[]
  /** 2-3 项能力，玩家挑一项 */
  talents: Talent[]
}

/** 开局选择：扮演谁、带哪项能力。 */
export interface AvatarPick {
  avatarId: string
  talentId: string
}

export interface GameLocation {
  id: string
  name: string
  region: string
  desc: string
  atmosphere: string
  connections: string[]
  danger: number
  tags: string[]
  /** 这个地点在第几章第一次出现（1 基）；同 Character.firstChapter 的用途 */
  firstChapter?: number
}

export type ItemKind = 'weapon' | 'relic' | 'token' | 'tool' | 'lore'

export interface Item {
  id: string
  name: string
  kind: ItemKind
  desc: string
  significance: string
  power: string
}

export interface GlossaryEntry {
  term: string
  category: string
  definition: string
}

export interface WorldBible {
  title: string
  logline: string
  genre: string[]
  tone: string
  themes: string[]
  source: { chars: number; chapters: number; excerpt: string }
  world: WorldCore
  characters: Character[]
  locations: GameLocation[]
  items: Item[]
  glossary: GlossaryEntry[]
}

/* ─────────────────────────── 游戏蓝图 ─────────────────────────── */

export interface StatDef {
  key: string
  label: string
  min: number
  max: number
  start: number
  desc: string
}

export interface ClockDef {
  key: string
  label: string
  max: number
  start: number
  desc: string
}

export interface SceneExit {
  to: string
  label: string
  condition: string
}

export interface SceneCheck {
  stat: string
  dc: number
  success: string
  failure: string
}

/** 一个选项的开启条件；全部满足才可选。 */
export interface BranchRequirement {
  /** 属性键（系统键，如 insight） */
  stat?: string
  min?: number
  flag?: string
  item?: string
  visited?: string
  /**
   * 只有扮演这个主角才走得到这条路。
   *
   * 与 talent 的区别很重要：主角专属选项在别人手里**根本不显示**——
   * 你不是那个人，就不该看见那条路的影子。显示一排「只有另一个人走得通」
   * 的灰选项，只会让玩家觉得自己玩错了人。
   */
  avatar?: string
  /**
   * 只有带着这项能力才可选。
   *
   * 这一条**会显示为灰选项并给出理由**：能力是玩家自己选的，
   * 取舍必须看得见，否则玩家根本不知道自己错过了什么。
   */
  talent?: string
}

/** 这条分支是谁写的。用来在编辑器里区分「模型给的」和「你自己改的」，也用来重跑某一步时只替换自己那部分。 */
export type BranchOrigin = 'levelwright' | 'threadweaver' | 'branchsmith' | 'author'

/**
 * 一个选项。编译期就把 to 全部定好——游玩时不生成任何新场景，也不调用模型。
 */
export interface Branch {
  id: string
  text: string
  intent: string
  kind: 'canon' | 'side' | 'secret' | 'leave'
  to: string
  requires?: BranchRequirement
  check?: { stat: string; dc: number }
  effects?: StateDelta
  failEffects?: StateDelta
  /** 这个选项复现了原典里的第几件事（mustEvents 下标） */
  covers?: number[]
  hint?: string
  /** 谁写的这条分支（老数据没有这个字段，按 levelwright 看待） */
  by?: BranchOrigin
  /**
   * 依据：这条分支为什么成立。
   *
   * 一句原文摘句，或一句「因为第 12 章里他确实这么做了」。作者改分支时能看见它在替谁说话，
   * 校验也能据此判断「这条路是不是编出来的」。
   */
  evidence?: string
}

export interface SourceRef {
  chapter: number
  /** 这一场跨越到第几章（与 chapter 相同时省略） */
  chapterTo?: number
  title: string
  excerpt: string
}

/**
 * 段内选择点：读到正文里的某个位置时停下来，让玩家选一次。
 *
 * 一场戏过去是「读完一整章 → 在章末选」，两千多字才轮到你一次。
 * 有了它，选择可以落在真正要紧的那一句之后——而且**不新增任何文字**：
 * 锚点必须逐字取自本场正文，选项的后果只走已有的机制（属性、时钟、印记、跳转）。
 *
 * 选项的目标语义：
 * - `to` 等于本场 id：读完这一场再选（等于「继续读」）
 * - `to` 是别的场景：现在就跳过去（后面的段落标记为跳过，不改原文）
 */
export interface Checkpoint {
  id: string
  /** 逐字取自本场正文的锚点（12–40 字）；编译期会校验它真的存在 */
  anchor: string
  /** 锚点所在段落的序号（0 基，编译期算好） */
  para: number
  /** 停下来时给玩家的一句提示，可留空 */
  prompt?: string
  branches: Branch[]
}

export interface Scene {
  id: string
  actId: string
  title: string
  locationId: string
  summary: string
  atmosphere: string
  beats: string[]
  participants: string[]
  objective: string
  exits: SceneExit[]
  check?: SceneCheck
  /** 原典里这一场必须发生的事（按顺序） */
  mustEvents: string[]
  /** 原文出处：第几章、章名、原句 */
  sourceRef?: SourceRef
  /** 这一场呈现的原文段落（逐段，未经模型改写） */
  passage: string[]
  /**
   * 原文的其它版本：换个人来走、带着另一项能力、从另一条路过来，读到的可能是另一版。
   *
   * 空数组（老工程）表示这一场只有一种读法。变体只在条件命中时叠加上去，
   * 没命中的段落仍是 passage 里的原文，一个字都不差。
   */
  variants?: PassageVariant[]
  /** 从原文里抽出来的对白（说话人 + 原句） */
  lines: NpcLine[]
  /** 分镜脚本：旁白 / 台词 / 动作 / 补写，游玩时按这个顺序铺开 */
  script: Beat[]
  /** AVG 选项（编译期全部定好目标） */
  branches: Branch[]
  /** 段内选择点（可为空：没有就退化成「读完再选」） */
  checkpoints?: Checkpoint[]
}

export interface Act {
  id: string
  title: string
  summary: string
  sceneIds: string[]
  chapterRange: [number, number]
}

export interface Ending {
  id: string
  title: string
  kind: 'good' | 'bad' | 'secret' | 'neutral'
  condition: string
  epilogue: string
}

/**
 * 一场戏的基本单位：一句话、一段旁白、一句台词。
 *
 * 正文（passage）是原文的段落；script 是把它按「谁在说、谁在看」拆开之后的样子。
 * 拆开不是为了改故事，是为了让它读起来像在玩：旁白是画外音，台词是有人站在你对面说话。
 */
export type BeatKind = 'view' | 'dialogue' | 'action' | 'inner' | 'added'

export interface Beat {
  id: string
  kind: BeatKind
  text: string
  /** 说话人（dialogue 才有） */
  who?: string
  characterId?: string
  /**
   * 这一拍来自原文的第几段（0 基）。
   *
   * 一段原文里常常是「叙述 + 引号 + 叙述 + 引号」，拆成拍之后必须记住自己属于同一段，
   * 否则渲染时每一拍都变成新起的一段，把作者原本的一整段切碎了——那不是「正文即原文」。
   * added（补写）没有对应段落，不带这个字段。
   */
  para?: number
  /** origin = 原文原句；rewrite = 照原文改写（意思不变）；added = 补写 */
  source: 'origin' | 'rewrite' | 'added'
  /** rewrite 时的原文出处 */
  from?: string
  /** added 的一句话理由：为什么这里需要补这一句 */
  why?: string
  /**
   * 说话人是谁定的。
   *
   * script = 拆句时的规则认出来的；voicemaster = 台词归因师看上下文补的；
   * author = 人在编辑器里改的。归因只标注、不改字，所以要能一眼看出这行是谁标的。
   */
  by?: 'script' | 'voicemaster' | 'author'
}

/**
 * 想删掉的原文片段——**不自动生效**，要作者确认。
 *
 * 编译期任何一步都不许动删除；它只能提出「这一句想省掉，因为……」，
 * 由人在编辑器里点确认，才真的从 passage 里拿掉。
 */
export interface Omission {
  id: string
  sceneId: string
  /** 打算删掉的原文片段（必须在 passage 里逐字存在） */
  from: string
  reason: string
  status: 'pending' | 'approved' | 'rejected'
  by: AgentKey
  at: number
}

/** 「分支设计师」提议的一条分支——等作者点头，不自动落库。 */
export interface BranchProposal {
  id: string
  sceneId: string
  branch: Branch
  /** 提议的理由 */
  note?: string
  /** 依据：原文摘句或一句理由 */
  evidence?: string
  status: 'pending' | 'accepted' | 'rejected'
  at: number
}

/* ─────────────────────── 结构体检：规则算出来的，不是模型说的 ─────────────────────── */

export type AuditSeverity = 'error' | 'warn' | 'info'

export type AuditCode =
  /** 分支指向不存在的场景 */
  | 'dangling-branch'
  /** 场景没有任何出口 */
  | 'dead-end'
  /** 场景没有原典分支 */
  | 'no-canon'
  /** 场景有两条以上原典分支 */
  | 'multi-canon'
  /** 原典链断了：原典分支没指向下一场 */
  | 'canon-broken'
  /** 隐秘分支没有条件（那它就不隐秘） */
  | 'secret-no-gate'
  /** 条件引用了不存在的主角 / 能力 / 属性 */
  | 'unknown-requires'
  /** 检定用了系统里没有的属性 */
  | 'check-stat-unknown'
  /** 场景没有正文 */
  | 'empty-passage'
  /** 从开局走不到这一场 */
  | 'unreachable-scene'
  /** 分支没有依据（看不出它替谁说话） */
  | 'no-evidence'
  /** 分支指向自己（段内选择点除外） */
  | 'self-loop'
  /** 段内选择点的锚点不在正文里 */
  | 'checkpoint-anchor'
  /** 段内选择点的分支不合法 */
  | 'checkpoint-branch'
  /** 开局场景不存在 */
  | 'opening-missing'
  /** 幕里没有场景，或场景不属于任何一幕 */
  | 'act-orphan'
  /** 结局条件引用了全书从没被写过的状态（这个结局永远不会照条件发生） */
  | 'ending-unreachable'

export interface AuditIssue {
  code: AuditCode
  severity: AuditSeverity
  /** 一句话说清问题 */
  message: string
  /** 怎么改 */
  fix?: string
  sceneId?: string
  branchId?: string
  checkpointId?: string
  actId?: string
}

export interface AuditReport {
  issues: AuditIssue[]
  /** 体检的时间 */
  at: number
  /** 规则版本：规则一改，旧报告作废 */
  rules: number
}

/**
 * 卷宗官按卷留下的账本。
 *
 * 长篇里每一卷是分开编的；没有账本，后一卷不知道前一卷结束时谁还在场、
 * 哪几条线头没收——于是人物凭空出现、伏笔凭空消失。账本就是接缝处的那份交接单。
 */
export interface VolumeLedger {
  from: number
  to: number
  /** 这一卷发生了什么（≤300 字） */
  summary: string
  /** 这一卷结束时在场的人物 id */
  present: string[]
  /** 离场、此后不再出现的人物 id */
  departed: string[]
  /** 还没收的线头 */
  open: string[]
  /** 已经收掉的线头 */
  closed: string[]
}

/** 一步是用什么跑的：重跑某一步之后，能一眼看出前后差异。 */
export interface StepStamp {
  at: number
  agent: string
  provider: string
  model: string
  temperature: number
  /** 提示词指纹（改过提示词就变了） */
  prompt: string
}

/**
 * 一次编译的配方：模型 + 参数 + 提示词指纹。
 *
 * 断点续跑只在配方一致时才复用中间结果——否则「换了个模型接着跑」会得到
 * 半旧半新的一本书，而且没有任何地方告诉你。
 */
export interface CompileRecipe {
  /** 结构版本：编译算法一改，旧断点一律作废 */
  version: number
  provider: string
  model: string
  temperature: number
  maxTokens: number
  chaptersPerBatch: number
  scenesPerBatch: number
  levelConcurrency: number
  /** 角色 → 提示词指纹 */
  prompts: Record<string, string>
  /** 角色 → 单独指定的模型（没配的不写） */
  roleModels?: Record<string, RoleModel>
}

export interface Choice {
  id: string
  text: string
  intent: string
  /** 选项性质：原典 / 岔路 / 隐秘 / 收束 */
  kind?: Branch['kind']
  /** 条件不满足时置 true，前端灰显 */
  locked?: boolean
  hint?: string
  check?: { stat: string; label: string; dc: number }
}

export interface Blueprint {
  acts: Act[]
  scenes: Scene[]
  endings: Ending[]
  systems: { stats: StatDef[]; clocks: ClockDef[] }
  opening: { sceneId: string; situation: string; hook: string }
  victory: string
  defeat: string
  /**
   * 可以扮演的人。每一个人都指向人物表里的真实角色，各自带 2-3 项能力。
   *
   * 为空表示这本书还没有做「多主角」处理（老工程），此时退回老行为：
   * 直接扮演人物表里 role === 'player' 的那一个，一项能力都不带。
   */
  avatars?: Avatar[]
  /** 编译期提出、还没被作者确认的删除项 */
  omissions?: Omission[]
  /**
   * 已编到第几章。`to < total` 表示这是连载中的半本书：
   * 走到最后一场只会「暂停」，不会判定通关，等续编之后再往下读。
   */
  coverage?: ChapterCoverage
  /**
   * 「分支设计师」提议的分支——**不自动落库**，要作者点头。
   *
   * 与 omissions 同一个道理：AI 可以提，但改关卡结构这件事必须有人负责。
   */
  proposals?: BranchProposal[]
  /** 结构体检的结果（确定性规则算出来的，不是模型说的）。编辑器据此列出待办。 */
  audit?: AuditReport
  /** 卷宗官留下的故事账本：每一卷结束时谁在场、哪些线头没收 */
  ledger?: VolumeLedger[]
  /** 每一步是用什么跑的（模型 + 提示词指纹 + 时间），重跑某一步时能看出前后差异 */
  steps?: Record<string, StepStamp>
}

/* ─────────────────────────── 编译流程 ─────────────────────────── */

export type StepStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped'

export interface CompileStep {
  id: string
  label: string
  agent: string
  desc: string
  status: StepStatus
  startedAt?: number
  endedAt?: number
  note?: string
}

export interface CompileLogEntry {
  t: number
  agent: string
  level: 'info' | 'warn' | 'error' | 'artifact'
  text: string
}

export interface CompileState {
  steps: CompileStep[]
  log: CompileLogEntry[]
  artifacts: string[]
  progress: number
  startedAt?: number
  endedAt?: number
  error?: string
}

/* ─────────────────────────── 运行时状态 ─────────────────────────── */

export interface GameState {
  turn: number
  actId: string
  sceneId: string
  locationId: string
  stats: Record<string, number>
  clocks: Record<string, number>
  inventory: { itemId: string; qty: number }[]
  flags: Record<string, boolean | number | string>
  relations: Record<string, number>
  agenda: string[]
  foreshadow: string[]
  visitedScenes: string[]
  endingId?: string
  /**
   * 这一局你在扮演谁、带着哪项能力。
   *
   * 存进状态而不是存在界面上：选项的可用性、检定的加值、分镜里谁是「你」，
   * 全都要在服务端算——界面骗不了规则。
   */
  avatarId?: string
  talentId?: string
  /**
   * 本场已经读到第几段（下一段的下标）。
   *
   * 有段内选择点之后，一局不再只是「一场一次选择」：读完这一段就停，
   * 选完再往下读。cursor 记的就是这个位置——它只影响读到哪一段，
   * 段落本身永远是原文，一个字都不变。
   */
  cursor: number
  /** 正停在哪个段内选择点上（没有就为空） */
  checkpointId?: string
}

export interface NpcLine {
  characterId: string
  name: string
  line: string
  action?: string
  mood?: string
}

export interface CheckOutcome {
  stat: string
  label: string
  roll: number
  dc: number
  total: number
  success: boolean
  /** 主角能力给的加值（没有就是 0，不写这个字段） */
  bonus?: number
  note: string
}

export interface StateDelta {
  stats?: Record<string, number>
  clocks?: Record<string, number>
  inventoryAdd?: { itemId: string; qty: number }[]
  inventoryRemove?: { itemId: string; qty: number }[]
  flags?: Record<string, boolean | number | string>
  relations?: Record<string, number>
  agendaAdd?: string[]
  agendaDone?: string[]
  foreshadowAdd?: string[]
  sceneId?: string
  endingId?: string
  note?: string
}

export interface AgentTrace {
  agent: string
  label: string
  ms: number
  inputChars: number
  outputChars: number
  /** 该智能体的原始输出（已截断），供调试面板 */
  raw: string
  ok: boolean
  /** 模型停止原因；空输出时靠它判断是预算耗尽还是模型真没说话 */
  stopReason?: string
  /** 本次调用消耗的 token 总数 */
  tokens?: number
}

/** 参与编译的智能体标识；游玩期不调用任何智能体 */
export type AgentKey =
  | 'compiler'
  | 'splitter'
  | 'worldsmith'
  | 'castforge'
  | 'cartographer'
  | 'avatarmaker'
  | 'levelwright'
  | 'scriptor'
  | 'adapter'
  | 'variantor'
  | 'branchsmith'
  | 'threadweaver'
  | 'arbiter'
  /** 卷宗官：按卷滚动名册 + 写故事账本（谁在场、哪些线头没收） */
  | 'rosterkeeper'
  /** 台词归因师：给「谁在说话」补标，只标注不改字 */
  | 'voicemaster'

/** 全部编译期智能体：设置面板按角色分档模型时按这张表遍历。 */
export const AGENT_KEYS: AgentKey[] = [
  'compiler',
  'splitter',
  'worldsmith',
  'castforge',
  'cartographer',
  'avatarmaker',
  'levelwright',
  'scriptor',
  'adapter',
  'variantor',
  'branchsmith',
  'threadweaver',
  'arbiter',
  'rosterkeeper',
  'voicemaster',
]

/* ─────────────────────── 原文变体：谁在走，决定读到哪一版 ─────────────────────── */

/**
 * 一段原文在某个条件下的另一个版本。
 *
 * 只允许用 from→to 的就地替换来表达：`from` 必须是这一场原始正文里逐字存在的片段。
 * 因此「没有条件命中时」，玩家读到的仍然是一个字都没变的原文——变体是叠加上去的，
 * 不是替换掉的。
 */
export interface PassageVariant {
  id: string
  /** 什么时候用这一版（空 conditions 表示无条件，通常不会出现） */
  when: VariantCondition
  /** 只改这几段（下标，0 基）；空表示全场的段落都可以按 edits 改 */
  paras?: number[]
  /** 就地替换：每一条只命中一次 */
  edits: EditPair[]
  /** 为什么会有这一版，给编辑器和日志看 */
  why?: string
  /** 谁写的这一版（重跑「原文变体」这一步时只替换 variantor 自己那部分） */
  by?: 'variantor' | 'author'
}

/**
 * 变体的触发条件。
 *
 * 三种条件刻意分开，因为它们在游玩时的语义不同：
 * - avatar：换成这个人才看得到（别人根本不会读到这一版）
 * - talent：带着这项能力才看得到
 * - branch：从这个选项走过来才看得到（同一场，进来的路不同，读到的也不同）
 */
export interface VariantCondition {
  avatar?: string
  talent?: string
  branch?: string
  /** 需要置位的 flag（全部满足） */
  flags?: string[]
}

/** 原文替换对：把 from 就地换成 to。 */
export interface EditPair {
  /** 哪一场（变体里省略，因为变体本身挂在场景上） */
  sceneId?: string
  from: string
  to: string
}

export interface TurnRecord {
  id: string
  turn: number
  at: string
  /** 这一回合点了哪个选项 */
  choiceId?: string
  choiceText?: string
  /** 这一场呈现的原文段落 */
  passage: string[]
  /** 旁白 / 台词 / 动作的分镜（游玩时按这个顺序铺开） */
  beats: Beat[]
  /** passage 的整段文本，便于直接渲染 */
  narration: string
  npcs: NpcLine[]
  check?: CheckOutcome
  delta: StateDelta
  choices: Choice[]
  sceneBefore: string
  sceneAfter: string
  /**
   * 这一幕用的是哪一版原文（变体 id）。
   *
   * 没有变体命中就不写这个字段——那就意味着屏幕上每一个字都是原始正文。
   * 记下来是为了让人随时能回头核对「这一版到底改了哪几句」。
   */
  variantIds?: string[]
  /** 这一版相对原始正文改了什么（逐条，便于界面标注与核对） */
  variantEdits?: EditPair[]
  /** 这一回合是在哪个段内选择点上做的选择（没有就是章末分支） */
  checkpointId?: string
  /** 这一回合读到的正文段落里，从第几段开始是新读到的（之前已读过的不重复渲染） */
  fromPara?: number
}

export interface SessionData {
  id: string
  projectId: string
  /** 玩家自己起的名字，空则由界面按场景推一个 */
  title?: string
  state: GameState
  turns: TurnRecord[]
  createdAt: string
  updatedAt: string
}

/** 存档列表里的一条：只放界面上要显示的，不放整份状态。 */
export interface SaveInfo {
  id: string
  title?: string
  createdAt: string
  updatedAt: string
  turns: number
  sceneId: string
  sceneTitle: string
  chapter?: string
  ended: boolean
  endingTitle?: string
  /** 这一局扮演的是谁、带着哪项能力（老存档没有） */
  avatarName?: string
  avatarHue?: number
  talentName?: string
}

/* ─────────────────────────── 设置 ─────────────────────────── */

export interface ModelChoice {
  provider: string
  model: string
}

/** 推理强度。off 表示不请求思维链；xhigh / max 只有模型声明支持时才发得出去。 */
export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const REASONING_LEVELS: ReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export const REASONING_LABELS: Record<ReasoningEffort, string> = {
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
}

/** 一次探测：填好 URL 与 Key 之后，问这个端点有哪些模型 */
export interface ProbeRequest {
  baseUrl: string
  apiKey?: string
  provider?: string
}

export interface ProbeModel {
  id: string
  name: string
  /** 端点自己报的上下文长度（有的端点不报） */
  contextWindow?: number
}

export interface ProbeResult {
  ok: boolean
  /** 走的是哪个接口：/models 或目录 */
  via: 'models' | 'catalog'
  models: ProbeModel[]
  /** 端点返回的原始条数（去重前） */
  raw?: number
  /** 失败时的可读原因 */
  error?: string
  /** 探测耗时 */
  ms?: number
}

/** 一次真实调用：拿当前这套配置问一句最短的话，看它到底通不通 */
export interface TestRequest {
  baseUrl?: string
  apiKey?: string
  provider?: string
  model?: string
  temperature?: number
  reasoning?: ReasoningEffort
  contextWindow?: number
  maxTokens?: number
  vision?: boolean
}

export interface TestResult {
  ok: boolean
  /** 端到端耗时（含往返） */
  ms?: number
  /** 实际用的模型 */
  model?: string
  /** 模型回的第一句话（截断） */
  sample?: string
  /** 这一问消耗的 token */
  usage?: { input: number; output: number; reasoning?: number }
  /** 失败原因，直接显示给用户 */
  error?: string
}

/** 一个模型在我们这边的能力声明；用户可覆盖 pi-ai 目录里的值 */
export interface ModelProfile {
  /** 上下文窗口（token） */
  contextWindow: number
  /** 单次最大输出（token） */
  maxTokens: number
  /** 是否支持图像输入 */
  vision: boolean
  /** 是否推理型（会吐思维链） */
  reasoning: boolean
  /** 这个模型用多强的推理 */
  effort: ReasoningEffort
}

export interface ProfileEntry extends ModelProfile {
  provider: string
  model: string
  updatedAt: string
}

export interface Settings {
  provider: string
  model: string
  apiKey: string
  baseUrl: string
  temperature: number
  lang: Lang
  /** fast: 合并演员与叙事者；full: 全链路 */
  speed: 'fast' | 'full'
  /** 叙事长度 */
  verbosity: 'brief' | 'normal' | 'rich'
  /** 关卡设计一次问几章（1–30） */
  chaptersPerBatch: number
  /** 一次最多要几场（2–12） */
  scenesPerBatch: number
  /** 同时跑几卷（1–4） */
  levelConcurrency: number
  /** 单个智能体多久没响应就判超时（秒，30–1800） */
  timeoutSec: number
  /** 单次输出上限（token，512–200000） */
  maxTokens: number
  /** 一局最多走多少回合（10–5000） */
  maxTurns: number
  /** 推理强度；off = 不请求思维链 */
  reasoning: ReasoningEffort
  /** 上下文窗口（token）。0 表示沿用目录里的值 */
  contextWindow: number
  /** 是否支持图像输入；用户可覆盖目录里的判定 */
  vision: boolean
  /**
   * 按角色分档的模型。
   *
   * 结构关卡要的是稳、台词归因要的是快、原文校订要的是听话——
   * 拿同一个模型跑所有角色，要么贵要么糙。没配的角色沿用上面的全局设置。
   */
  roleModels?: Record<string, RoleModel>
}

/** 某个角色单独指定的模型与参数；留空的字段沿用全局设置。 */
export interface RoleModel {
  provider?: string
  model?: string
  temperature?: number
  maxTokens?: number
}

/** 设置面板里一个智能体的提示词条目 */
export interface PromptInfo {
  key: AgentKey
  name: string
  blurb: string
  /** 这个角色输出的是不是 JSON */
  json: boolean
  /** 内置原文 */
  defaultText: string
  /** 被改成什么了；没改就是空串 */
  customText: string
  edited: boolean
}

export interface ProviderInfo {
  id: string
  name: string
  configured: boolean
  local: boolean
  /** 密钥来源提示，例如 DEEPSEEK_API_KEY */
  hint?: string
  /** 目录里推荐的默认模型 */
  defaultModel?: string
  models: { id: string; name: string; contextWindow?: number }[]
  /** 这个来源的官方 baseUrl；自定义端点为空 */
  baseUrl?: string
}

/* ─────────────────────────── SSE 事件 ─────────────────────────── */

/**
 * 编译失败的原因分类。
 *
 * 这几种失败的处理方式完全不同：输出被思维链吃穿要调大上限，密钥不对要去改设置，
 * 网络抖动直接重试就好。把它们混成一句「编译失败」等于什么都没说。
 */
export type FailureKind = 'truncated' | 'auth' | 'rate' | 'network' | 'timeout' | 'json' | 'config' | 'aborted' | 'unknown'

export interface FailureAdvice {
  kind: FailureKind
  /** 一句话说清是什么问题 */
  title: string
  /** 原样保留的技术细节，给想细看的人 */
  detail: string
  /** 可操作的建议，每条都能照着做 */
  hints: string[]
  /** 如果调大输出上限就能解决，这里给出建议值 */
  raiseMaxTokensTo?: number
}

export type CompileEvent =
  | { type: 'state'; state: CompileState }
  | { type: 'step'; step: CompileStep }
  | { type: 'log'; entry: CompileLogEntry }
  | { type: 'artifact'; name: string; preview: string }
  | { type: 'done'; meta: ProjectMeta }
  | { type: 'error'; message: string; advice?: FailureAdvice }
  /** 这次编译复用了上次的哪些步骤（断点续跑） */
  | { type: 'resume'; reused: string[]; savedChars: number }

/* ─────────────────────────── 接口返回 ─────────────────────────── */

/** 一次选择之后服务端返回的完整回合结果（纯计算，无模型调用） */
export interface TurnResponse {
  record: TurnRecord
  state: GameState
  ending?: Ending
  /** 正停在哪个段内选择点上（没有就是章末分支） */
  checkpoint?: Checkpoint | null
  /** 本场还剩多少段没读（0 = 读完了，可以选章末分支） */
  remaining?: number
}

/** 「接着往下读」之后服务端返回的东西：只推进阅读游标，不消耗回合、不掷骰、不改数值。 */
export interface ReadResponse {
  state: GameState
  /** 这一口气新读到的原文（已套用身份变体） */
  passage: string[]
  beats: Beat[]
  npcs: NpcLine[]
  checkpoint?: Checkpoint | null
  /** 本场还剩多少段没读 */
  remaining: number
  choices: Choice[]
  /** 这一口气读完终幕：此刻故事收尾（读了却没判，玩家会卡在空屏上） */
  ending?: Ending
}

/** 开局信息 */
export interface OpeningInfo {
  title: string
  situation: string
  hook: string
  sceneId: string
  locationId: string
  actId: string
  passage: string[]
  lines: NpcLine[]
  script: Beat[]
  choices: Choice[]
  /** 正停在哪个段内选择点上（没有就是章末分支） */
  checkpoint?: Checkpoint | null
  /** 本场还剩多少段没读（0 = 读完了，可以选章末分支） */
  remaining?: number
  /** 这一局你扮演的人与带着的能力 */
  actor: {
    avatarId: string
    characterId: string
    name: string
    hue: number
    situation: string
    drive: string
    talentId: string
    talentName: string
    talentDesc: string
    /** 这项能力在数值上给了什么（已经写进 state，这里只是让玩家看清楚） */
    talentNote: string
  }
}

/** 「选谁、带什么能力」的候选清单。 */
export interface AvatarOption {
  avatar: Avatar
  /** 这个人的名字与色相（从人物表来） */
  name: string
  hue: number
  title: string
  /** 这个人的一句话介绍，用于选择界面 */
  appearance: string
  /** 每项能力在界面上的可读摘要 */
  talents: (Talent & { summary: string })[]
}

/* ─────────────────────────── 常量 ─────────────────────────── */

export const STEP_LABELS: Record<string, string> = {
  ingest: '文本摄入',
  chapters: '章节切分',
  tone: '基调判定',
  world: '世界构架',
  cast: '人物铸形',
  avatar: '主角铸形',
  plot: '情节测绘',
  level: '关卡设计',
  options: '逐场选项',
  passage: '原文装订',
  script: '分镜拆解',
  adapt: '原文校订',
  variant: '原文变体',
  threads: '人物支线',
  validate: '因果校验',
  assemble: '蓝图装订',
  roster: '名册与账本',
  voice: '台词归因',
  checkpoints: '段内选择点',
  audit: '结构体检',
}

export const AGENT_NAMES: Record<string, string> = {
  compiler: '编译总控',
  splitter: '章节辑录官',
  worldsmith: '世界观构架师',
  castforge: '人物铸形师',
  cartographer: '情节测绘师',
  avatarmaker: '主角铸形师',
  levelwright: '关卡设计师',
  scriptor: '分镜师',
  adapter: '原文校订者',
  variantor: '原文变体师',
  branchsmith: '分支设计师',
  threadweaver: '人物支线编织师',
  arbiter: '因果校验官',
  rosterkeeper: '卷宗官',
  voicemaster: '台词归因师',
}

export const BEAT_KIND_LABELS: Record<BeatKind, string> = {
  view: '旁白',
  dialogue: '台词',
  action: '动作',
  inner: '心声',
  added: '补写',
}

export const BRANCH_KIND_LABELS: Record<Branch['kind'], string> = {
  canon: '原典',
  side: '岔路',
  secret: '隐秘',
  leave: '收束',
}

/* ── 编辑器 ─────────────────────────────────────────────────────────────
 * 编译完成之后，关卡就不是模型说了算了：玩家/作者可以自己改分支，
 * 也可以让「分支设计师」在一个场景里补上缺的那几条路。
 * 这里的所有改动都直接落到 blueprint.json，游玩时读的就是改后的这份。
 */

/** 手动新增/修改一条分支时提交的内容（id 由服务端给）。 */
export interface BranchDraft {
  text: string
  to: string
  kind?: Branch['kind']
  intent?: string
  requires?: BranchRequirement
  check?: { stat: string; dc: number }
  effects?: StateDelta
  failEffects?: StateDelta
  hint?: string
  /** 依据：原文摘句或一句理由 */
  evidence?: string
}

/** 场景本身可编辑的字段（正文 passage 不在此列——那是原文，不在这里改）。 */
export interface ScenePatch {
  title?: string
  summary?: string
  objective?: string
  atmosphere?: string
  mustEvents?: string[]
}

/** 编辑接口统一返回整份蓝图，前端直接换掉，不用自己拼。 */
export interface EditResult {
  blueprint: Blueprint
  scene: Scene
}

/** 「让 AI 补分支」的结果：这次**提议**了哪几条、说了什么（要作者点头才落库）。 */
export interface BranchSuggestResult {
  proposals: BranchProposal[]
  note: string
}

export const DEFAULT_STATS: StatDef[] = [
  { key: 'vigor', label: '元气', min: 0, max: 20, start: 12, desc: '躯体与精神的总量，归零即败。' },
  { key: 'will', label: '心志', min: 0, max: 10, start: 5, desc: '抵抗恐惧、诱惑与崩溃的力量。' },
  { key: 'insight', label: '洞察', min: 0, max: 10, start: 5, desc: '看破谎言、线索与伏笔的能力。' },
  { key: 'guile', label: '机变', min: 0, max: 10, start: 4, desc: '周旋、欺骗与临场应变的巧力。' },
]

export const DEFAULT_CLOCKS: ClockDef[] = [
  { key: 'danger', label: '危机', max: 10, start: 0, desc: '累积到顶，局势崩坏。' },
  { key: 'renown', label: '声名', max: 10, start: 0, desc: '你在这方世界里留下的分量。' },
]

export const ITEM_KIND_LABELS: Record<ItemKind, string> = {
  weapon: '兵刃',
  relic: '遗物',
  token: '信物',
  tool: '器物',
  lore: '典籍',
}

export const ROLE_LABELS: Record<CharacterRole, string> = {
  player: '主角',
  ally: '同盟',
  antagonist: '敌手',
  neutral: '旁支',
}

export const ENDING_LABELS: Record<Ending['kind'], string> = {
  good: '善终',
  bad: '败亡',
  secret: '隐秘',
  neutral: '平局',
}

/* ─────────────────────── 主角与能力：可读摘要 ─────────────────────── */

/**
 * 把一项能力的规则翻译成一句人话，给选择界面用。
 *
 * 「元气 +2、危机 -1、识见检定 +2、解锁一条隐秘」这种机器话，
 * 玩家在选之前根本不知道自己选了会怎样——这里负责把它说出来。
 */
export function talentSummary(
  t: Talent,
  stats: StatDef[] = DEFAULT_STATS,
  clocks: ClockDef[] = DEFAULT_CLOCKS,
  items: Item[] = [],
): string {
  const label = (key: string) => stats.find((s) => s.key === key)?.label ?? clockLabel(key, clocks)
  const parts: string[] = []
  const g = t.grant
  if (g) {
    for (const [key, value] of Object.entries(g.stats ?? {})) {
      if (typeof value === 'number' && value !== 0) parts.push(`${label(key)} ${value > 0 ? '+' : ''}${value}`)
    }
    for (const [key, value] of Object.entries(g.clocks ?? {})) {
      if (typeof value === 'number' && value !== 0) parts.push(`${clockLabel(key, clocks)} ${value > 0 ? '+' : ''}${value}`)
    }
    for (const entry of g.inventoryAdd ?? []) {
      const name = items.find((it) => it.id === entry.itemId)?.name ?? entry.itemId
      parts.push(`带着「${name}」`)
    }
    for (const flag of Object.keys(g.flags ?? {})) parts.push(`记下「${flag}」`)
  }
  if (t.bonus && t.bonus.value) parts.push(`${label(t.bonus.stat)}检定 +${t.bonus.value}`)
  if (t.unlocks?.length) parts.push(`解锁 ${t.unlocks.length} 条别人看不见的路`)
  return parts.length ? parts.join(' · ') : t.blurb
}

function clockLabel(key: string, clocks: ClockDef[]): string {
  return clocks.find((c) => c.key === key)?.label ?? DEFAULT_CLOCKS.find((c) => c.key === key)?.label ?? key
}
