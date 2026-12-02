import { useEffect, useState } from 'react'
import type {
  ProfileEntry,
  ProbeResult,
  ProviderInfo,
  ReasoningEffort,
  Settings,
  TestResult,
} from '../../shared/types.ts'
import { REASONING_LABELS, REASONING_LEVELS } from '../../shared/types.ts'
import { getJson, postJson } from './api.ts'
import type { SettingsPayload } from './kinds.ts'
import PromptsPanel from './PromptsPanel.tsx'
import { Modal } from './ui.tsx'

interface Props {
  payload: SettingsPayload
  providers: ProviderInfo[]
  onClose: () => void
  onSaved: (payload: SettingsPayload) => void
}

type Tab = 'model' | 'compile' | 'prompts'

/** 毫秒数转成人看的长度：1707 → 1.7s，25152 → 25.2s */
function ms(value?: number): string {
  if (!value || value < 0) return '—'
  return value < 1000 ? `${Math.round(value)}ms` : `${(value / 1000).toFixed(1)}s`
}

const TABS: { key: Tab; label: string; hint: string }[] = [
  { key: 'model', label: '模型', hint: '接哪家的模型、密钥、能力与推理强度' },
  { key: 'compile', label: '编译与游玩', hint: '分批粒度、超时、一局多少回合' },
  { key: 'prompts', label: '智能体提示词', hint: '九个角色各自怎么想事' },
]

export default function SettingsPanel({ payload, providers, onClose, onSaved }: Props) {
  const s = payload.settings
  const [tab, setTab] = useState<Tab>('model')
  const [provider, setProvider] = useState(s.provider)
  const [model, setModel] = useState(s.model)
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(s.baseUrl)
  const [temperature, setTemperature] = useState(s.temperature)
  const [chaptersPerBatch, setChaptersPerBatch] = useState(s.chaptersPerBatch)
  const [scenesPerBatch, setScenesPerBatch] = useState(s.scenesPerBatch)
  const [levelConcurrency, setLevelConcurrency] = useState(s.levelConcurrency)
  const [timeoutSec, setTimeoutSec] = useState(s.timeoutSec)
  const [maxTokens, setMaxTokens] = useState(s.maxTokens)
  const [maxTurns, setMaxTurns] = useState(s.maxTurns)
  const [reasoning, setReasoning] = useState<ReasoningEffort>(s.reasoning)
  const [contextWindow, setContextWindow] = useState(s.contextWindow)
  const [vision, setVision] = useState(s.vision)
  const [probed, setProbed] = useState<ProbeResult | null>(null)
  const [probing, setProbing] = useState(false)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const current = providers.find((p) => p.id === provider)
  const isLocal = Boolean(current?.local)
  const choices = probed?.models?.length ? probed.models.map((m) => m.id) : (current?.models ?? []).map((m) => m.id)

  // 换模型 / 换来源时把这个模型已经存过的能力画像读回来，省得每次重填
  useEffect(() => {
    if (isLocal || !model.trim()) return
    let alive = true
    getJson<{ profile: ProfileEntry | null }>(
      `/api/models/profile?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model.trim())}`,
    )
      .then((res) => {
        if (!alive || !res.profile) return
        setContextWindow(res.profile.contextWindow)
        setMaxTokens(res.profile.maxTokens)
        setVision(res.profile.vision)
        setReasoning(res.profile.effort)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // 只在来源或模型名变化时回读，改别的字段不该触发
  }, [provider, model, isLocal])

  // 自定义端点在目录里没有模型清单；一打开就自动拉一次，省得用户先点按钮才知道有这个功能
  useEffect(() => {
    if (isLocal) return
    if (probed) return
    if (!baseUrl.trim() && !current?.baseUrl) return
    if (current?.models.length) return
    void pullModels()
    // 只在切换来源时试一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, isLocal])

  function chooseProvider(id: string) {
    setProvider(id)
    const next = providers.find((p) => p.id === id)
    if (id === 'inkrealm-local') setModel('inkrealm-storyteller')
    else if (next?.defaultModel) setModel(next.defaultModel)
    else setModel('')
    // 换来源意味着换端点：清掉上一次拉取的结果，别让旧列表误导人
    setProbed(null)
    setBaseUrl(next?.baseUrl ?? '')
  }

  async function pullModels() {
    setProbing(true)
    setError('')
    try {
      const res = await postJson<ProbeResult>('/api/models/probe', {
        baseUrl,
        provider,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      setProbed(res)
      if (res.ok && res.models.length) {
        if (!model || !res.models.some((m) => m.id === model)) setModel(res.models[0]!.id)
        setNote(
          res.via === 'models'
            ? `拉到 ${res.models.length} 个模型（${res.ms ?? 0}ms）。`
            : res.error ?? `目录里有 ${res.models.length} 个模型名。`,
        )
      } else {
        setError(res.error ?? '没拉到模型')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  async function runTest() {
    setTesting(true)
    setError('')
    setTestResult(null)
    try {
      const res = await postJson<TestResult>('/api/models/test', {
        provider,
        model,
        baseUrl,
        temperature,
        reasoning,
        contextWindow,
        maxTokens,
        vision,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      setTestResult(res)
      if (!res.ok && res.error) setError('')
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  async function save() {
    setBusy(true)
    setError('')
    setNote('')
    try {
      const patch: Partial<Settings> = {
        provider,
        model,
        baseUrl,
        temperature,
        chaptersPerBatch,
        scenesPerBatch,
        levelConcurrency,
        timeoutSec,
        maxTokens,
        maxTurns,
        reasoning,
        contextWindow,
        vision,
      }
      if (apiKey.trim()) patch.apiKey = apiKey.trim()
      const next = await postJson<SettingsPayload>('/api/settings', patch)
      onSaved(next)
      // 模型画像单独存：它描述的是「这个模型能干什么」，而不是「这次用哪些参数」
      if (!isLocal && model.trim()) {
        await postJson('/api/models/profile', {
          provider,
          model: model.trim(),
          contextWindow,
          maxTokens,
          vision,
          reasoning: reasoning !== 'off',
          effort: reasoning,
        }).catch(() => undefined)
      }
      setApiKey('')
      setNote('已保存。下一次编译按新参数走。')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="设置"
      size="huge"
      hint="模型只在编译期用一次——读完小说，定下世界、人物、场景与每个选项的走向，然后落盘。之后游玩时没有任何模型调用。"
      onClose={onClose}
      footer={
        tab === 'prompts' ? (
          <button className="btn ghost" onClick={onClose}>
            关闭
          </button>
        ) : (
          <>
            {note ? <span className="jade small" style={{ marginRight: 'auto' }}>{note}</span> : null}
            <button className="btn ghost" onClick={onClose}>
              取消
            </button>
            <button className="btn primary" onClick={save} disabled={busy}>
              {busy ? '保存中…' : '保存并生效'}
            </button>
          </>
        )
      }
    >
      <div className="settings-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={`settings-tab${tab === t.key ? ' on' : ''}`}
            onClick={() => setTab(t.key)}
            title={t.hint}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'model' ? (
        <>
          <div className="field">
            <label>模型来源</label>
            <select className="select" value={provider} onChange={(e) => chooseProvider(e.target.value)}>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.local ? '（离线）' : p.configured ? '（已配置密钥）' : ''}
                </option>
              ))}
            </select>
            {current && !isLocal ? (
              <span className="sub">
                密钥也可以放在环境变量里。{payload.source === 'env' ? '当前正在使用环境变量中的密钥。' : ''}
              </span>
            ) : (
              <span className="sub">本地引擎用规则与语料演绎，零依赖、零密钥，结果对同一本书保持稳定。</span>
            )}
          </div>

          <div className="row2">
            <div className="field">
              <label>模型名</label>
              <div className="row-inline" style={{ width: '100%' }}>
                <input
                  className="input"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={isLocal ? 'inkrealm-storyteller' : '例如 deepseek-chat / gpt-5-mini'}
                  disabled={isLocal}
                  style={{ flex: 1 }}
                />
                <select
                  className="select"
                  style={{ width: 214, flex: 'none' }}
                  value={choices.includes(model) ? model : ''}
                  onChange={(e) => e.target.value && setModel(e.target.value)}
                  disabled={isLocal || !choices.length}
                  title={choices.length ? '从拉取到的模型里挑一个' : '先点「拉取模型」'}
                >
                  <option value="">{isLocal ? '—' : choices.length ? `选一个（${choices.length}）` : '先拉取模型'}</option>
                  {choices.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>
              <span className="sub">
                {probed?.models?.length
                  ? `已从端点拉到 ${choices.length} 个模型；也可以直接手填任意模型名。`
                  : current?.models.length
                    ? `内置目录里有 ${choices.length} 个模型名；点「拉取模型」可换成端点真实列表。`
                    : '直接手填模型名即可；填好地址与密钥后可以点「拉取模型」。'}
              </span>
            </div>
            <div className="field">
              <label>接口地址（可选）</label>
              <input
                className="input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={current?.baseUrl ? `留空使用 ${current.baseUrl}` : 'https://…/v1'}
              />
              <span className="sub">填好后点下面的「拉取模型」，就能看到这个端点真正提供哪些模型。</span>
            </div>
          </div>

          <div className="field">
            <label>API 密钥</label>
            <input
              className="input"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={isLocal ? '本地引擎不需要密钥' : payload.hasKey ? '已保存，留空则保持不变' : '粘贴你的密钥'}
              disabled={isLocal}
            />
            <div className="row-inline" style={{ marginTop: 8, flexWrap: 'wrap' }}>
              <button
                className="btn ghost small"
                type="button"
                onClick={pullModels}
                disabled={probing || isLocal || (!baseUrl.trim() && !current?.baseUrl)}
              >
                {probing ? '正在拉取…' : '拉取模型'}
              </button>
              <button className="btn ghost small" type="button" onClick={runTest} disabled={testing}>
                {testing ? '正在测试…' : '测试连接'}
              </button>
              {probed?.models.length ? (
                <span className={probed.via === 'models' ? 'jade small' : 'sub'}>
                  {probed.via === 'models'
                    ? `${probed.models.length} 个模型 · ${ms(probed.ms)}`
                    : `${probed.models.length} 个内置模型名（端点没返回列表）`}
                </span>
              ) : null}
              {!probed?.models.length && !testResult ? (
                <span className="sub">密钥只写入本机 data/settings.json，不会随工程一起导出。</span>
              ) : null}
            </div>
            {testResult ? (
              <div className={`test-line ${testResult.ok ? 'ok' : 'no'}`}>
                <b>{testResult.ok ? '连通' : '不通'}</b>
                <span className="who">{testResult.model}</span>
                <span className="ms">{ms(testResult.ms)}</span>
                {testResult.ok ? (
                  <>
                    <span className="said">回「{testResult.sample}」</span>
                    <span className="tokens">
                      输入 {testResult.usage?.input ?? 0} / 输出 {testResult.usage?.output ?? 0}
                      {testResult.usage?.reasoning ? ` （其中思维链 ${testResult.usage.reasoning}）` : ''}
                    </span>
                  </>
                ) : (
                  <span className="said">{testResult.error ?? '失败'}</span>
                )}
              </div>
            ) : null}
          </div>

          <div className="row3">
            <div className="field">
              <label>推理强度</label>
              <select
                className="select"
                value={reasoning}
                onChange={(e) => setReasoning(e.target.value as ReasoningEffort)}
                disabled={isLocal}
              >
                {REASONING_LEVELS.map((lv) => (
                  <option key={lv} value={lv}>
                    {REASONING_LABELS[lv]}
                    {lv === 'off' ? '（不请求思维链）' : ''}
                  </option>
                ))}
              </select>
              <span className="sub">推理型模型按这个强度思考；非推理模型会自动忽略。</span>
            </div>
            <div className="field">
              <label>上下文窗口 · {contextWindow > 0 ? `${contextWindow.toLocaleString()} token` : '用目录默认'}</label>
              <input
                className="input"
                type="number"
                min={0}
                max={4000000}
                step={1000}
                value={contextWindow}
                onChange={(e) => setContextWindow(Number(e.target.value))}
                disabled={isLocal}
              />
              <span className="sub">填 0 表示沿用模型目录里的值；编译时长书要靠它决定塞几章。</span>
            </div>
            <div className="field">
              <label>单次输出上限 · {maxTokens.toLocaleString()} token</label>
              <input
                className="input"
                type="number"
                min={512}
                max={200000}
                step={1024}
                value={maxTokens}
                onChange={(e) => setMaxTokens(Number(e.target.value))}
                disabled={isLocal}
              />
              <span className="sub">推理型模型要留够余量——思维链也吃这一份预算。</span>
            </div>
          </div>

          <div className="field">
            <label>输入模态</label>
            <div className="row-inline">
              <button
                type="button"
                className={`chip toggle${vision ? ' on' : ''}`}
                onClick={() => setVision(!vision)}
                disabled={isLocal}
              >
                {vision ? '✓ ' : ''}支持图像输入（多模态）
              </button>
              <span className="sub">
                打开后这一模型会被当作多模态模型；本产品目前只送文字，留着以备图片附件。
              </span>
            </div>
          </div>

          <div className="field">
            <label>温度 · {temperature.toFixed(2)}</label>
            <input
              type="range"
              min={0}
              max={1.4}
              step={0.05}
              value={temperature}
              onChange={(e) => setTemperature(Number(e.target.value))}
              style={{ accentColor: '#d3a86a' }}
            />
            <span className="sub">只影响编译时对世界与选项的推断；正文段落始终是小说原文。</span>
          </div>
        </>
      ) : null}

      {tab === 'compile' ? (
        <>
          <div className="row3">
            <div className="field">
              <label>一次问几章 · {chaptersPerBatch}</label>
              <input
                className="input"
                type="number"
                min={1}
                max={30}
                value={chaptersPerBatch}
                onChange={(e) => setChaptersPerBatch(Number(e.target.value))}
              />
              <span className="sub">越大越快，但单次输出越容易被思维链吃穿。</span>
            </div>
            <div className="field">
              <label>一次几场 · {scenesPerBatch}</label>
              <input
                className="input"
                type="number"
                min={2}
                max={12}
                value={scenesPerBatch}
                onChange={(e) => setScenesPerBatch(Number(e.target.value))}
              />
              <span className="sub">每一卷里让关卡设计师写几场。</span>
            </div>
            <div className="field">
              <label>同时跑几卷 · {levelConcurrency}</label>
              <input
                className="input"
                type="number"
                min={1}
                max={4}
                value={levelConcurrency}
                onChange={(e) => setLevelConcurrency(Number(e.target.value))}
              />
              <span className="sub">并发越高越吃限流；被限流时会自动劈半重试。</span>
            </div>
          </div>

          <div className="row3">
            <div className="field">
              <label>单次超时 · {timeoutSec} 秒</label>
              <input
                className="input"
                type="number"
                min={30}
                max={1800}
                step={30}
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(Number(e.target.value))}
              />
              <span className="sub">一个智能体这么久没响应就当它挂住了。</span>
            </div>
            <div className="field">
              <label>一局回合上限 · {maxTurns}</label>
              <input
                className="input"
                type="number"
                min={10}
                max={5000}
                step={10}
                value={maxTurns}
                onChange={(e) => setMaxTurns(Number(e.target.value))}
              />
              <span className="sub">走到这个回合数就收尾。对下一次开局生效。</span>
            </div>
          </div>

          <div className="note-block">
            编译参数只在你点「编译」时读取一次，改完不用重启服务。超时作用在所有智能体；
            输出上限与推理强度在「模型」页设置；分批粒度只影响关卡设计那一步，长书用默认值就够稳。
          </div>
        </>
      ) : null}

      {tab === 'prompts' ? <PromptsPanel /> : null}

      {error ? (
        <p className="cinnabar" style={{ fontSize: 13 }}>
          {error}
        </p>
      ) : null}
    </Modal>
  )
}
