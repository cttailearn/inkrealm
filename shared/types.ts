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
  error?: string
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
}

export interface SourceRef {
  chapter: number
  /** 这一场跨越到第几章（与 chapter 相同时省略） */
  chapterTo?: number
  title: string
  excerpt: string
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
  passage: '原文装订',
  script: '分镜拆解',
  adapt: '原文校订',
  variant: '原文变体',
  threads: '人物支线',
  validate: '因果校验',
  assemble: '蓝图装订',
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

/** 「让 AI 补分支」的结果：这次补了哪几条、说了什么。 */
export interface BranchSuggestResult {
  branches: Branch[]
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
