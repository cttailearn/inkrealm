import { useState } from 'react'
import type { ProviderInfo, Settings } from '../../shared/types.ts'
import { postJson } from './api.ts'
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

const TABS: { key: Tab; label: string; hint: string }[] = [
  { key: 'model', label: '模型', hint: '接哪家的模型、密钥、温度' },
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const current = providers.find((p) => p.id === provider)
  const isLocal = Boolean(current?.local)

  function chooseProvider(id: string) {
    setProvider(id)
    const next = providers.find((p) => p.id === id)
    if (id === 'inkrealm-local') setModel('inkrealm-storyteller')
    else if (next?.defaultModel) setModel(next.defaultModel)
    else setModel('')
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
      }
      if (apiKey.trim()) patch.apiKey = apiKey.trim()
      const next = await postJson<SettingsPayload>('/api/settings', patch)
      onSaved(next)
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
              <input
                className="input"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={isLocal ? 'inkrealm-storyteller' : '例如 deepseek-chat / gpt-5-mini'}
                list={isLocal ? undefined : 'inkrealm-models'}
                disabled={isLocal}
              />
              {!isLocal && current?.models.length ? (
                <>
                  <datalist id="inkrealm-models">
                    {current.models.map((m) => (
                      <option key={m.id} value={m.id} />
                    ))}
                  </datalist>
                  <span className="sub">
                    目录里有 {current.models.length} 个模型可选，输入框支持下拉提示；也可以手填任意模型名。
                  </span>
                </>
              ) : null}
            </div>
            <div className="field">
              <label>接口地址（可选）</label>
              <input
                className="input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="留空使用官方地址"
              />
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
            <span className="sub">密钥只写入本机 data/settings.json，不会随工程一起导出。</span>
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
              <label>输出上限 · {maxTokens} token</label>
              <input
                className="input"
                type="number"
                min={512}
                max={200000}
                step={1024}
                value={maxTokens}
                onChange={(e) => setMaxTokens(Number(e.target.value))}
              />
              <span className="sub">推理型模型要留够余量，思维链也吃这一份。</span>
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
            编译参数只在你点「编译」时读取一次，改完不用重启服务。超时与输出上限同时作用于所有智能体；
            分批粒度只影响关卡设计那一步，长书用默认值就够稳。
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
