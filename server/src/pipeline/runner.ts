/**
 * 编译进度机：把「步骤状态 / 进度 / 日志 / 产物」这套广播逻辑抽出来，
 * 首次编译与后续续编共用同一套事件协议，前端不需要知道是第几次编。
 */

import type {
  AgentKey,
  CompileEvent,
  CompileLogEntry,
  CompileState,
  CompileStep,
} from '../../../shared/types.ts'
import { AGENT_NAMES, STEP_LABELS } from '../../../shared/types.ts'
import { truncate } from '../util/misc.ts'

export interface StepDef {
  id: string
  agent: AgentKey
  desc: string
  label?: string
}

export interface Runner {
  state: CompileState
  log: (agent: string, level: CompileLogEntry['level'], text: string) => void
  step: <T>(id: string, agent: AgentKey, fn: () => Promise<T>) => Promise<T>
  artifact: (name: string, preview: string) => void
  publish: () => void
  finish: () => void
  setProgress: (value: number) => void
}

export function stepDefsFor(defs: StepDef[]): CompileStep[] {
  return defs.map((s) => ({
    id: s.id,
    label: s.label ?? STEP_LABELS[s.id] ?? s.id,
    agent: s.agent,
    desc: s.desc,
    status: 'pending' as const,
  }))
}

export function makeRunner(
  defs: StepDef[],
  emit: (event: CompileEvent) => void,
  onProgress?: (progress: number, label: string) => void,
  /** 一步跑完之后的通知：用来记「这一步是用什么配方跑的」 */
  onStepDone?: (id: string) => void,
): Runner {
  const steps = stepDefsFor(defs)
  const state: CompileState = { steps, log: [], artifacts: [], progress: 0, startedAt: Date.now() }

  const snapshot = (): CompileState => ({
    ...state,
    steps: steps.map((s) => ({ ...s })),
    log: state.log.slice(),
  })

  const publish = () => emit({ type: 'state', state: snapshot() })

  const log = (agent: string, level: CompileLogEntry['level'], text: string) => {
    const entry: CompileLogEntry = { t: Date.now(), agent, level, text }
    state.log.push(entry)
    if (state.log.length > 200) state.log.splice(0, state.log.length - 200)
    emit({ type: 'log', entry })
  }

  const step = async <T,>(id: string, agent: AgentKey, fn: () => Promise<T>): Promise<T> => {
    const ref = steps.find((s) => s.id === id)
    if (!ref) return fn()
    ref.status = 'running'
    ref.startedAt = Date.now()
    emit({ type: 'step', step: { ...ref } })
    onProgress?.(state.progress, ref.label)
    log(agent, 'info', `${AGENT_NAMES[agent] ?? agent} 开始：${ref.desc}`)
    try {
      const out = await fn()
      ref.status = 'done'
      ref.endedAt = Date.now()
      ref.note = `${((ref.endedAt - (ref.startedAt ?? ref.endedAt)) / 1000).toFixed(1)}s`
      const done = steps.filter((s) => s.status === 'done').length
      state.progress = Math.round((done / Math.max(1, steps.length)) * 100)
      emit({ type: 'step', step: { ...ref } })
      publish()
      try {
        onStepDone?.(id)
      } catch {
        /* 记录配方失败不该让编译挂掉 */
      }
      return out
    } catch (err) {
      ref.status = 'error'
      ref.endedAt = Date.now()
      ref.note = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      emit({ type: 'step', step: { ...ref } })
      publish()
      throw err
    }
  }

  const artifact = (name: string, preview: string) => {
    if (!state.artifacts.includes(name)) state.artifacts.push(name)
    emit({ type: 'artifact', name, preview: truncate(preview, 400) })
  }

  const finish = () => {
    state.endedAt = Date.now()
    state.progress = 100
    publish()
  }

  return { state, log, step, artifact, publish, finish, setProgress: (v) => (state.progress = v) }
}
