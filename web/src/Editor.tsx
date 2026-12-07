/**
 * 关卡编辑器
 *
 * 编译完成之后，蓝图层就是作者手里的一份数据：改一场的标题与目标、改一条选项的去向、
 * 加一条选项、删一条选项，或者让「分支设计师」在缺路的场景里补几条。
 * 改动立刻写回 blueprint.json——已经在游玩的存档，下一次选择就用上新分支。
 *
 * 正文 passage 是原文，不在这里改：要改原文只能走编译期的「原文校订者」。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  AuditIssue,
  AuditReport,
  Blueprint,
  Branch,
  BranchProposal,
  Checkpoint,
  Scene,
  ScenePatch,
  WorldBible,
} from '../../shared/types.ts'
import { BRANCH_KIND_LABELS } from '../../shared/types.ts'
import { del, getJson, patchJson, postJson } from './api.ts'
import { Spinner } from './ui.tsx'

interface Props {
  projectId: string
  title: string
  onBack: () => void
  onPlay: () => void
}

interface EditResult {
  blueprint: Blueprint
  scene: Scene
}

const KINDS: Branch['kind'][] = ['canon', 'side', 'secret', 'leave']

interface BranchForm {
  text: string
  to: string
  kind: Branch['kind']
  stat: string
  dc: string
  reqStat: string
  reqMin: string
  hint: string
}

function formOf(branch: Branch): BranchForm {
  return {
    text: branch.text,
    to: branch.to,
    kind: branch.kind,
    stat: branch.check?.stat ?? '',
    dc: branch.check ? String(branch.check.dc) : '10',
    reqStat: branch.requires?.stat ?? '',
    reqMin: branch.requires?.min !== undefined ? String(branch.requires.min) : '',
    hint: branch.hint ?? '',
  }
}

function draftOf(form: BranchForm) {
  return {
    text: form.text,
    to: form.to,
    kind: form.kind,
    ...(form.stat.trim() ? { check: { stat: form.stat.trim(), dc: Number(form.dc) || 10 } } : {}),
    ...(form.reqStat.trim() || form.reqMin.trim()
      ? {
          requires: {
            ...(form.reqStat.trim() ? { stat: form.reqStat.trim() } : {}),
            ...(form.reqMin.trim() ? { min: Number(form.reqMin) || 0 } : {}),
          },
        }
      : {}),
    ...(form.hint.trim() ? { hint: form.hint.trim() } : {}),
  }
}

const SEVERITY_LABEL: Record<AuditIssue['severity'], string> = {
  error: '必须修',
  warn: '建议修',
  info: '提醒',
}

/**
 * 结构体检的结果。
 *
 * 一条问题点一下就跳到它所在的场景——报告里说的是「第几场哪条选项」，
 * 手里能做的却是「去那一场把它改掉」，中间不该再让人自己找。
 */
function AuditSummary({ audit, onJump }: { audit: AuditReport; onJump: (sceneId: string) => void }) {
  const counts = {
    error: audit.issues.filter((i) => i.severity === 'error').length,
    warn: audit.issues.filter((i) => i.severity === 'warn').length,
    info: audit.issues.filter((i) => i.severity === 'info').length,
  }
  return (
    <>
      <div className="audit-counts">
        <span className="audit-count error">{counts.error} 必须修</span>
        <span className="audit-count warn">{counts.warn} 建议修</span>
        <span className="audit-count info">{counts.info} 提醒</span>
      </div>
      {audit.issues.length ? (
        audit.issues.slice(0, 40).map((issue, i) => (
          <div
            key={`${issue.code}-${i}`}
            className={`audit-row ${issue.severity}${issue.sceneId ? ' jumpable' : ''}`}
            onClick={issue.sceneId ? () => onJump(issue.sceneId ?? '') : undefined}
            role={issue.sceneId ? 'button' : undefined}
            tabIndex={issue.sceneId ? 0 : undefined}
          >
            <span className="audit-sev">{SEVERITY_LABEL[issue.severity]}</span>
            <span className="audit-msg">{issue.message}</span>
            {issue.fix ? <span className="audit-fix">{issue.fix}</span> : null}
          </div>
        ))
      ) : (
        <p className="faint small">没查出问题来。改动之后再跑一次。</p>
      )}
      {audit.issues.length > 40 ? <p className="faint small">…还有 {audit.issues.length - 40} 条</p> : null}
    </>
  )
}

export default function Editor({ projectId, title, onBack, onPlay }: Props) {
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null)
  const [bible, setBible] = useState<WorldBible | null>(null)
  const [sceneId, setSceneId] = useState('')
  const [error, setError] = useState('')
  const [flash, setFlash] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  const [form, setForm] = useState<{ title: string; summary: string; objective: string; atmosphere: string }>({
    title: '',
    summary: '',
    objective: '',
    atmosphere: '',
  })
  const [branchForms, setBranchForms] = useState<Record<string, BranchForm>>({})
  const [adding, setAdding] = useState<BranchForm | null>(null)
  /* 正文全文：默认收起（一场二十多段，铺开会把选项挤到屏幕外） */
  const [showPassage, setShowPassage] = useState(false)
  /* 结构体检、提议：都是「看一眼、点一下」的东西，按需拉 */
  const [audit, setAudit] = useState<AuditReport | null>(null)
  const [proposals, setProposals] = useState<BranchProposal[]>([])
  const [splitAt, setSplitAt] = useState('')
  const [mergeInto, setMergeInto] = useState('')

  const load = useCallback(async () => {
    try {
      const [bp, proj] = await Promise.all([
        getJson<{ blueprint: Blueprint }>(`/api/projects/${projectId}/blueprint`),
        getJson<{ bible: WorldBible | null }>(`/api/projects/${projectId}`),
      ])
      setBlueprint(bp.blueprint)
      setBible(proj.bible)
      setSceneId((cur) => cur || bp.blueprint.scenes[0]?.id || '')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  /* 只拉提议列表（补分支之后刷新用）。体检不动，它对应的是整份蓝图的结构。 */
  const reloadProposals = useCallback(async () => {
    try {
      const res = await getJson<{ proposals: BranchProposal[] }>(`/api/projects/${projectId}/proposals`)
      setProposals(res.proposals)
    } catch {
      /* 提议列表拉不到不该挡住编辑 */
    }
  }, [projectId])

  useEffect(() => {
    void reloadProposals()
  }, [reloadProposals])

  const scene = useMemo(() => blueprint?.scenes.find((s) => s.id === sceneId) ?? null, [blueprint, sceneId])

  /* 场景标题查表：删掉场景的那一瞬，别的面板还在按 id 查它，查不到就退回 id */
  const sceneTitle = useCallback(
    (id: string) => blueprint?.scenes.find((s) => s.id === id)?.title ?? id,
    [blueprint],
  )

  /* 待点头的提议：分支设计师补出来的路，作者不点头就永远停在提议里 */
  const pendingProposals = useMemo(() => proposals.filter((p) => p.status === 'pending'), [proposals])

  /* 只有这一场、还没处理的删除提议：删的是原文，必须一条一条让人点头 */
  const pendingHere = useMemo(
    () => (blueprint?.omissions ?? []).filter((o) => o.sceneId === sceneId && o.status === 'pending'),
    [blueprint, sceneId],
  )

  const decideOmission = (omissionId: string, approve: boolean) =>
    run(async () => {
      const res = await postJson<{ blueprint: Blueprint; removed: string[] }>(
        `/api/projects/${projectId}/omissions/${omissionId}`,
        { approve },
      )
      setBlueprint(res.blueprint)
      setFlash(
        approve
          ? res.removed.length
            ? `删掉了 ${res.removed.length} 处，这一场的正文已经跟着更新`
            : '标记为已删除，但正文里没找到那几句（可能已经被改过）'
          : '保留这一句，正文一个字没动',
      )
    })

  useEffect(() => {
    if (!scene) return
    setForm({ title: scene.title, summary: scene.summary, objective: scene.objective, atmosphere: scene.atmosphere })
    setBranchForms(Object.fromEntries(scene.branches.map((b) => [b.id, formOf(b)])))
    setAdding(null)
  }, [scene])

  const apply = (res: EditResult) => {
    setBlueprint(res.blueprint)
    setSceneId(res.scene.id)
    setError('')
  }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveScene = () =>
    run(async () => {
      if (!scene) return
      const patch: ScenePatch = {
        title: form.title,
        summary: form.summary,
        objective: form.objective,
        atmosphere: form.atmosphere,
      }
      apply(await patchJson<EditResult>(`/api/projects/${projectId}/scenes/${scene.id}`, patch))
      setFlash('这一场存好了')
    })

  const saveBranch = (branchId: string) =>
    run(async () => {
      if (!scene) return
      const form = branchForms[branchId]
      if (!form) return
      apply(
        await patchJson<EditResult>(
          `/api/projects/${projectId}/scenes/${scene.id}/branches/${branchId}`,
          draftOf(form),
        ),
      )
      setFlash('选项改好了')
    })

  const deleteBranch = (branchId: string) =>
    run(async () => {
      if (!scene) return
      if (!window.confirm('删掉这条选项？玩家就再也看不到它了。')) return
      apply(await del<EditResult>(`/api/projects/${projectId}/scenes/${scene.id}/branches/${branchId}`))
      setFlash('删掉了')
    })

  const createBranch = () =>
    run(async () => {
      if (!scene || !adding) return
      apply(await postJson<EditResult>(`/api/projects/${projectId}/scenes/${scene.id}/branches`, draftOf(adding)))
      setAdding(null)
      setFlash('加了一条新路')
    })

  const suggest = () =>
    run(async () => {
      if (!scene) return
      const res = await postJson<{ branches: Branch[]; note: string; blueprint: Blueprint }>(
        `/api/projects/${projectId}/scenes/${scene.id}/suggest`,
        { note },
      )
      setBlueprint(res.blueprint)
      setSceneId(scene.id)
      await reloadProposals()
      setFlash(res.note || (res.branches.length ? `补了 ${res.branches.length} 条` : '这次没有补出新路'))
    })

  /* 结构体检：纯代码算的，随时能重跑；结果写回蓝图，也留在这一屏给人看 */
  const runAudit = () =>
    run(async () => {
      const res = await getJson<{ audit: AuditReport }>(`/api/projects/${projectId}/audit`)
      setAudit(res.audit)
      const errors = res.audit.issues.filter((i) => i.severity === 'error').length
      const warns = res.audit.issues.filter((i) => i.severity === 'warn').length
      setFlash(
        res.audit.issues.length
          ? `体检完了：${errors} 处必须修、${warns} 处建议修`
          : '体检完了：结构上没有发现问题',
      )
    })

  /* 拆分：把正文从第 N 段切到一场新戏里，一个字都不改，只搬归属 */
  const split = () =>
    run(async () => {
      if (!scene) return
      const at = Number(splitAt)
      if (!Number.isInteger(at) || at <= 0 || at >= scene.passage.length) {
        setError(`第几段要填 1 到 ${scene.passage.length - 1} 之间的整数（这一场有 ${scene.passage.length} 段）`)
        return
      }
      const res = await postJson<{ blueprint: Blueprint; scene: Scene; created: Scene }>(
        `/api/projects/${projectId}/scenes/${scene.id}/split`,
        { atPara: at },
      )
      setBlueprint(res.blueprint)
      setSplitAt('')
      setFlash(`拆出来了：从第 ${at} 段往后另起一场「${res.created.title}」`)
    })

  const merge = () =>
    run(async () => {
      if (!scene || !mergeInto) return
      if (!window.confirm(`把这一场并进「${sceneTitle(mergeInto)}」？两场的正文会按顺序接起来，一个字都不改。`)) return
      const res = await postJson<{ blueprint: Blueprint; scene: Scene }>(
        `/api/projects/${projectId}/scenes/${scene.id}/merge`,
        { into: mergeInto },
      )
      setBlueprint(res.blueprint)
      setSceneId(res.scene.id)
      setMergeInto('')
      setFlash('两场合成了一场，正文按顺序接上了')
    })

  const removeThis = () =>
    run(async () => {
      if (!scene || !blueprint) return
      if (blueprint.scenes.length <= 1) {
        setError('这是最后一场，删掉就没得玩了')
        return
      }
      if (!window.confirm(`删掉「${scene.title}」这一场？它的 ${scene.passage.length} 段原文会从这条线里消失，指向它的选项也会一起清掉。`)) return
      const res = await del<{ blueprint: Blueprint; removed: Scene }>(`/api/projects/${projectId}/scenes/${scene.id}`)
      setBlueprint(res.blueprint)
      setSceneId(res.blueprint.scenes[0]?.id ?? '')
      setFlash('删掉了这一场')
    })

  const decideProposal = (proposalId: string, accept: boolean) =>
    run(async () => {
      const res = await postJson<{ proposal: BranchProposal; blueprint: Blueprint }>(
        `/api/projects/${projectId}/proposals/${proposalId}`,
        { accept },
      )
      setBlueprint(res.blueprint)
      await reloadProposals()
      setFlash(accept ? '采纳了，这条选项已经进这一场' : '驳回了，蓝图一个字没动')
    })

  if (!blueprint) {
    return (
      <div className="page">
        {error ? (
          <div className="warnline">{error}</div>
        ) : (
          <div className="row-inline">
            <Spinner />
            <span className="faint">正在读蓝图…</span>
          </div>
        )}
      </div>
    )
  }

  const acts = blueprint.acts.length
    ? blueprint.acts
    : [{ id: 'all', title: '全部场景', summary: '', sceneIds: blueprint.scenes.map((s) => s.id), chapterRange: '' }]
  const noBranches = blueprint.scenes.filter((s) => s.branches.length === 0).length
  const dangling = blueprint.scenes.reduce(
    (n, s) => n + s.branches.filter((b) => !blueprint.scenes.some((x) => x.id === b.to)).length,
    0,
  )

  return (
    <div className="page editor-page">
      <div className="editor-head">
        <div>
          <div className="eyebrow">关卡编辑器</div>
          <h1 className="editor-title">《{title}》</h1>
          <p className="faint" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
            一共 {blueprint.scenes.length} 场 · {blueprint.scenes.reduce((n, s) => n + s.branches.length, 0)} 条选项 ·
            改动立刻生效，存档下次选择就用上
            {noBranches ? ` · ${noBranches} 场还没有选项` : ''}
            {dangling ? ` · ${dangling} 条指向已不存在的场景` : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn ghost" onClick={onBack}>
            回到书架
          </button>
          <button className="btn primary" onClick={onPlay}>
            开始游玩
          </button>
        </div>
      </div>

      {error ? <div className="warnline">{error}</div> : null}
      {flash ? (
        <div className="flashline" onClick={() => setFlash('')}>
          {flash}
        </div>
      ) : null}

      <div className="editor-grid">
        <aside className="editor-list">
          {acts.map((act) => (
            <div key={act.id}>
              <div className="editor-act">{act.title}</div>
              {act.sceneIds.map((id) => {
                const s = blueprint.scenes.find((x) => x.id === id)
                if (!s) return null
                return (
                  <button
                    key={id}
                    className={`editor-scene ${id === sceneId ? 'on' : ''}`}
                    onClick={() => setSceneId(id)}
                  >
                    <span className="es-title">{s.title}</span>
                    <span className="es-meta">
                      {s.branches.length ? `${s.branches.length} 条` : '无选项'}
                      {s.branches.length === 0 ? ' ⚠' : ''}
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
        </aside>

        <section className="editor-main">
          {scene ? (
            <>
              <div className="field">
                <label>标题</label>
                <input
                  className="input"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </div>
              <div className="field">
                <label>这一场要发生什么（给玩家看的不是这句，这句是给你自己看的）</label>
                <textarea
                  className="textarea"
                  rows={2}
                  value={form.summary}
                  onChange={(e) => setForm({ ...form, summary: e.target.value })}
                />
              </div>
              <div className="row2">
                <div className="field">
                  <label>目标</label>
                  <input
                    className="input"
                    value={form.objective}
                    onChange={(e) => setForm({ ...form, objective: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>气氛</label>
                  <input
                    className="input"
                    value={form.atmosphere}
                    onChange={(e) => setForm({ ...form, atmosphere: e.target.value })}
                  />
                </div>
              </div>

              <div className="row-inline">
                <span className="faint" style={{ fontSize: 12 }}>
                  这一场装了 {scene.passage.length} 段原文（
                  {scene.sourceRef ? `第 ${scene.sourceRef.chapter} 章 · ${scene.sourceRef.title}` : '原文出处未知'}）
                </span>
                <span style={{ flex: 1 }} />
                <button className="btn small" onClick={() => setShowPassage((v) => !v)} disabled={busy}>
                  {showPassage ? '收起正文' : `读全文（${scene.passage.length} 段）`}
                </button>
                <button className="btn small primary" onClick={saveScene} disabled={busy}>
                  保存这一场
                </button>
              </div>

              {showPassage ? (
                <div className="passage-full">
                  {scene.passage.map((para, i) => (
                    <p key={i} className="passage-para">
                      <span className="para-no">{i}</span>
                      {para}
                    </p>
                  ))}
                </div>
              ) : (
                <div className="passage-preview">{scene.passage.slice(0, 2).join('')}</div>
              )}
              <p className="faint" style={{ fontSize: 11.5, margin: '6px 0 18px' }}>
                正文是原文，不在这里改。要改原文，只能重新编译时提「改编要求」，由原文校订者逐句替换；
                要调整这一场读多长，就用下面的拆分与合并——那只是把段落换个归属，一个字都不动。
              </p>

              <div className="editor-section-head">
                <b>这一段的分寸</b>
                <span style={{ flex: 1 }} />
                <span className="faint" style={{ fontSize: 11.5 }}>
                  一场读 20 段太长、读 3 段太短，都在这里调
                </span>
              </div>
              <div className="row-inline split-row">
                <label className="faint" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                  从第
                </label>
                <input
                  className="input"
                  style={{ maxWidth: 76 }}
                  inputMode="numeric"
                  placeholder="N"
                  value={splitAt}
                  onChange={(e) => setSplitAt(e.target.value)}
                />
                <label className="faint" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                  段切出去
                </label>
                <button className="btn small" onClick={split} disabled={busy || scene.passage.length < 2}>
                  拆分
                </button>
                <span className="faint" style={{ opacity: 0.4 }}>
                  |
                </span>
                <select
                  className="select"
                  style={{ maxWidth: 190 }}
                  value={mergeInto}
                  onChange={(e) => setMergeInto(e.target.value)}
                >
                  <option value="">并进哪一场…</option>
                  {blueprint.scenes
                    .filter((s) => s.id !== scene.id)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        并进「{s.title}」
                      </option>
                    ))}
                </select>
                <button className="btn small" onClick={merge} disabled={busy || !mergeInto}>
                  合并
                </button>
                <span style={{ flex: 1 }} />
                <button className="btn small danger" onClick={removeThis} disabled={busy}>
                  删掉这一场
                </button>
              </div>
              <p className="faint" style={{ fontSize: 11.5, margin: '6px 0 18px' }}>
                拆分把第 N 段起（含第 N 段）之后的段落另起一场，合并把这一场的段落接到目标场后面。
                两种都只搬段落归属，正文逐字不变；指向被删场景的选项会被一起清掉。
              </p>

              <div className="editor-section-head">
                <b>选项（{scene.branches.length}）</b>
                <span style={{ flex: 1 }} />
                <button
                  className="btn small"
                  onClick={() =>
                    setAdding({
                      text: '',
                      to: blueprint.scenes.find((s) => s.id !== scene.id)?.id ?? scene.id,
                      kind: 'side',
                      stat: '',
                      dc: '10',
                      reqStat: '',
                      reqMin: '',
                      hint: '',
                    })
                  }
                  disabled={busy}
                >
                  加一条
                </button>
              </div>

              {scene.branches.map((branch) => {
                const f = branchForms[branch.id] ?? formOf(branch)
                const set = (patch: Partial<BranchForm>) =>
                  setBranchForms({ ...branchForms, [branch.id]: { ...f, ...patch } })
                return (
                  <div key={branch.id} className="branch-row">
                    <div className="branch-line">
                      <span className={`kind-tag ${branch.kind}`}>{BRANCH_KIND_LABELS[branch.kind]}</span>
                      <input className="input" value={f.text} onChange={(e) => set({ text: e.target.value })} />
                      <select
                        className="select"
                        value={f.to}
                        onChange={(e) => set({ to: e.target.value })}
                        title="通向哪一场"
                      >
                        {blueprint.scenes.map((s) => (
                          <option key={s.id} value={s.id}>
                            → {s.title}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select narrow"
                        value={f.kind}
                        onChange={(e) => set({ kind: e.target.value as Branch['kind'] })}
                      >
                        {KINDS.map((k) => (
                          <option key={k} value={k}>
                            {BRANCH_KIND_LABELS[k]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="branch-line sub">
                      <label className="mini">
                        检定
                        <input
                          className="input tiny"
                          placeholder="属性 key"
                          value={f.stat}
                          onChange={(e) => set({ stat: e.target.value })}
                          list="editor-stats"
                        />
                        <input
                          className="input tiny"
                          value={f.dc}
                          onChange={(e) => set({ dc: e.target.value })}
                          style={{ width: 56 }}
                        />
                      </label>
                      <label className="mini">
                        条件
                        <input
                          className="input tiny"
                          placeholder="属性 key"
                          value={f.reqStat}
                          onChange={(e) => set({ reqStat: e.target.value })}
                          list="editor-stats"
                        />
                        <input
                          className="input tiny"
                          placeholder="下限"
                          value={f.reqMin}
                          onChange={(e) => set({ reqMin: e.target.value })}
                          style={{ width: 56 }}
                        />
                      </label>
                      <label className="mini grow">
                        锁住时的提示
                        <input className="input" value={f.hint} onChange={(e) => set({ hint: e.target.value })} />
                      </label>
                      <button className="btn small primary" onClick={() => saveBranch(branch.id)} disabled={busy}>
                        保存
                      </button>
                      <button className="btn small" onClick={() => deleteBranch(branch.id)} disabled={busy}>
                        删除
                      </button>
                    </div>
                  </div>
                )
              })}

              {adding ? (
                <div className="branch-row new">
                  <div className="branch-line">
                    <span className="kind-tag side">新</span>
                    <input
                      className="input"
                      autoFocus
                      placeholder="玩家看到的选项文字，比如：把灯举高，看清墙上的字"
                      value={adding.text}
                      onChange={(e) => setAdding({ ...adding, text: e.target.value })}
                    />
                    <select className="select" value={adding.to} onChange={(e) => setAdding({ ...adding, to: e.target.value })}>
                      {blueprint.scenes.map((s) => (
                        <option key={s.id} value={s.id}>
                          → {s.title}
                        </option>
                      ))}
                    </select>
                    <select
                      className="select narrow"
                      value={adding.kind}
                      onChange={(e) => setAdding({ ...adding, kind: e.target.value as Branch['kind'] })}
                    >
                      {KINDS.map((k) => (
                        <option key={k} value={k}>
                          {BRANCH_KIND_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="branch-line sub">
                    <button className="btn small primary" onClick={createBranch} disabled={busy || !adding.text.trim()}>
                      加进去
                    </button>
                    <button className="btn small" onClick={() => setAdding(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="editor-section-head">
                <b>段内选择点（{scene.checkpoints?.length ?? 0}）</b>
                <span style={{ flex: 1 }} />
                <span className="faint" style={{ fontSize: 11.5 }}>
                  读到这里会停下来让人选，而不是等到读完这一场
                </span>
              </div>
              {(scene.checkpoints ?? []).length ? (
                (scene.checkpoints ?? []).map((cp: Checkpoint) => (
                  <div key={cp.id} className="cp-row">
                    <div className="cp-anchor">
                      <span className="cp-para">第 {cp.para} 段</span>「{cp.anchor}」
                    </div>
                    {cp.prompt ? <div className="faint small">{cp.prompt}</div> : null}
                    {cp.branches.map((b) => (
                      <div key={b.id} className="go-row">
                        <span className={`kind-tag ${b.kind}`}>{BRANCH_KIND_LABELS[b.kind]}</span>
                        <span className="go-text">{b.text}</span>
                        <span className="faint">→ {sceneTitle(b.to)}</span>
                      </div>
                    ))}
                  </div>
                ))
              ) : (
                <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>
                  这一场没有段内选择点：玩家会一口气把这一场读完，再在结尾选下一步。
                </p>
              )}

              <div className="editor-section-head">
                <b>让 AI 补分支</b>
              </div>
              <div className="row-inline">
                <input
                  className="input"
                  placeholder="想补什么路？（可留空）比如：让主角能去问那个卖灯的老太婆"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <button className="btn small primary" onClick={suggest} disabled={busy}>
                  {busy ? '分支设计师在想…' : '补几条'}
                </button>
              </div>
              <p className="faint" style={{ fontSize: 11.5, marginTop: 6 }}>
                分支设计师只会往这一场加选项，不会改正文、不会删已有选项。没配密钥时本地引擎也能补一版确定性的路。
                补出来的选项先停在「提议」里，你点头才会真的进这一场。
              </p>

              <datalist id="editor-stats">
                {blueprint.systems.stats.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </datalist>
            </>
          ) : (
            <p className="faint">这一本还没有场景。</p>
          )}
        </section>

        <aside className="editor-side">
          <div className="side-block">
            <div className="side-title">这一场出场的人</div>
            {(scene?.participants ?? []).map((id) => {
              const c = bible?.characters.find((x) => x.id === id)
              return (
                <div key={id} className="chip">
                  {c?.name ?? id}
                  <em>{c?.role === 'player' ? '你' : c?.title ?? ''}</em>
                </div>
              )
            })}
          </div>
          <div className="side-block">
            <div className="side-title">
              待你点头的提议（{pendingProposals.length}）
            </div>
            {pendingProposals.length ? (
              pendingProposals.map((p) => (
                <div key={p.id} className="proposal-row">
                  <div className="proposal-head">
                    <span className={`kind-tag ${p.branch.kind}`}>{BRANCH_KIND_LABELS[p.branch.kind]}</span>
                    <span className="proposal-text">{p.branch.text}</span>
                  </div>
                  <div className="faint small">
                    → {sceneTitle(p.branch.to)} · 为「{sceneTitle(p.sceneId)}」补的
                  </div>
                  {p.note || p.evidence ? <div className="proposal-why">{p.note ?? p.evidence}</div> : null}
                  <div className="row-inline">
                    <button className="btn small primary" disabled={busy} onClick={() => decideProposal(p.id, true)}>
                      采纳
                    </button>
                    <button className="btn small" disabled={busy} onClick={() => decideProposal(p.id, false)}>
                      驳回
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <p className="faint small">
                没有待定的提议。让 AI 补分支之后，新路会先停在这里，等你点头才进选项——它不会自己改你的关卡。
              </p>
            )}
          </div>

          <div className="side-block">
            <div className="side-title">
              结构体检
              <button className="btn small" style={{ float: 'right' }} onClick={runAudit} disabled={busy}>
                跑一次
              </button>
            </div>
            {audit ? <AuditSummary audit={audit} onJump={(id) => setSceneId(id)} /> : (
              <p className="faint small">
                纯代码算的确定性检查：指向不存在的场景、走不到的场景、断掉的原典链、锚点对不上正文……
                不花模型调用，几毫秒出结果。改完记得再跑一次。
              </p>
            )}
          </div>

          <div className="side-block">
            <div className="side-title">这一场的分镜</div>
            {(scene?.script ?? []).slice(0, 24).map((b) => (
              <div key={b.id} className={`beat-row ${b.kind}${b.source === 'added' ? ' added' : ''}`}>
                <span className="beat-kind">{b.kind === 'dialogue' ? '台词' : b.kind === 'added' ? '补写' : '旁白'}</span>
                <span className="beat-who">{b.who ?? ''}</span>
                <span className="beat-text">{b.text}</span>
              </div>
            ))}
            {scene && scene.script.length > 24 ? <p className="faint small">…还有 {scene.script.length - 24} 句</p> : null}
            {scene && !scene.script.length ? <p className="faint small">这一场还没有分镜，重新编译一次就会拆好。</p> : null}
          </div>

          <div className="side-block">
            <div className="side-title">想删的地方（{pendingHere.length}）</div>
            {pendingHere.map((o) => (
              <div key={o.id} className="omit-row">
                <div className="omit-from">「{o.from}」</div>
                <div className="omit-why">{o.reason || '没有写理由'} · {o.by === 'scriptor' ? '分镜师' : o.by === 'adapter' ? '原文校订者' : '编译期'}</div>
                <div className="row-inline">
                  <button className="btn small" disabled={busy} onClick={() => decideOmission(o.id, false)}>
                    保留
                  </button>
                  <button className="btn small danger" disabled={busy} onClick={() => decideOmission(o.id, true)}>
                    确认删除
                  </button>
                </div>
              </div>
            ))}
            {!pendingHere.length ? <p className="faint small">没有人提议删掉这一场的句子。删除只能提议，要点「确认删除」才会真的从原文里拿掉。</p> : null}
          </div>

          <div className="side-block">
            <div className="side-title">选项去向一览</div>
            {(scene?.branches ?? []).map((b) => (
              <div key={b.id} className="go-row">
                <span className={`kind-tag ${b.kind}`}>{BRANCH_KIND_LABELS[b.kind]}</span>
                <span className="go-text">{b.text}</span>
                <span className="faint">→ {sceneTitle(b.to)}</span>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  )
}
