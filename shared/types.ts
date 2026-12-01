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

export interface Choice {
  id: string
  text: string
  intent: string
}

export interface Blueprint {
  acts: Act[]
  scenes: Scene[]
  endings: Ending[]
  systems: { stats: StatDef[]; clocks: ClockDef[] }
  opening: { sceneId: string; situation: string; hook: string }
  victory: string
  defeat: string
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
}

/** 参与调度的智能体标识 */
export type AgentKey =
  | 'compiler'
  | 'splitter'
  | 'worldsmith'
  | 'castforge'
  | 'cartographer'
  | 'levelwright'
  | 'arbiter'
  | 'director'
  | 'actor'
  | 'narrator'
  | 'archivist'
  | 'foreseer'


export interface TurnRecord {
  id: string
  turn: number
  at: string
  playerInput: string
  narration: string
  npcs: NpcLine[]
  check?: CheckOutcome
  delta: StateDelta
  choices: Choice[]
  sceneBefore: string
  sceneAfter: string
  trace: AgentTrace[]
  usage: { input: number; output: number; ms: number; model: string }
}

export interface SessionData {
  id: string
  projectId: string
  state: GameState
  turns: TurnRecord[]
  createdAt: string
  updatedAt: string
}

/* ─────────────────────────── 设置 ─────────────────────────── */

export interface ModelChoice {
  provider: string
  model: string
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
}

/* ─────────────────────────── SSE 事件 ─────────────────────────── */

export type CompileEvent =
  | { type: 'state'; state: CompileState }
  | { type: 'step'; step: CompileStep }
  | { type: 'log'; entry: CompileLogEntry }
  | { type: 'artifact'; name: string; preview: string }
  | { type: 'done'; meta: ProjectMeta }
  | { type: 'error'; message: string }

export type TurnEvent =
  | { type: 'phase'; phase: string; label: string; status: 'start' | 'done'; ms?: number }
  | { type: 'trace'; trace: AgentTrace }
  | { type: 'npc'; npc: NpcLine }
  | { type: 'token'; text: string }
  | { type: 'check'; check: CheckOutcome }
  | { type: 'scene'; sceneId: string; title: string; locationId: string; actId: string }
  | { type: 'state'; state: GameState }
  | { type: 'choices'; choices: Choice[] }
  | { type: 'done'; record: TurnRecord; ending?: Ending }
  | { type: 'error'; message: string }

/* ─────────────────────────── 常量 ─────────────────────────── */

export const STEP_LABELS: Record<string, string> = {
  ingest: '文本摄入',
  chapters: '章节切分',
  tone: '基调判定',
  world: '世界构架',
  cast: '人物铸形',
  plot: '情节测绘',
  level: '关卡设计',
  validate: '因果校验',
  assemble: '蓝图装订',
}

export const AGENT_NAMES: Record<string, string> = {
  compiler: '编译总控',
  splitter: '章节辑录官',
  worldsmith: '世界观构架师',
  castforge: '人物铸形师',
  cartographer: '情节测绘师',
  levelwright: '关卡设计师',
  arbiter: '因果校验官',
  director: '司命',
  actor: '角色演员',
  narrator: '叙事者',
  archivist: '史官',
  foreseer: '伏笔官',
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
