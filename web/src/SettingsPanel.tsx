import { useState } from 'react'
import type { ProviderInfo, Settings } from '../../shared/types.ts'
import { postJson } from './api.ts'
import type { SettingsPayload } from './kinds.ts'
import { Modal } from './ui.tsx'

interface Props {
  payload: SettingsPayload
  providers: ProviderInfo[]
  onClose: () => void
  onSaved: (payload: SettingsPayload) => void
}

export default function SettingsPanel({ payload, providers, onClose, onSaved }: Props) {
  const s = payload.settings
  const [provider, setProvider] = useState(s.provider)
  const [model, setModel] = useState(s.model)
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(s.baseUrl)
  const [temperature, setTemperature] = useState(s.temperature)
  const [speed, setSpeed] = useState<Settings['speed']>(s.speed)
  const [verbosity, setVerbosity] = useState<Settings['verbosity']>(s.verbosity)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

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
    try {
      const patch: Partial<Settings> = { provider, model, baseUrl, temperature, speed, verbosity }
      if (apiKey.trim()) patch.apiKey = apiKey.trim()
      const next = await postJson<SettingsPayload>('/api/settings', patch)
      onSaved(next)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="接入模型"
      hint="墨境用 @earendil-works/pi-ai 统一接入各家模型。默认的「墨境本地引擎」不需要密钥，可以离线把整本书编译、游玩一遍；填入任意一家的密钥即可切换到真模型。"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={busy}>
            {busy ? '保存中…' : '保存并生效'}
          </button>
        </>
      }
    >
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
        <span className="sub">低一点更忠实于原著，高一点更像现场即兴。</span>
      </div>

      <div className="row2">
        <div className="field">
          <label>演绎密度</label>
          <div className="switch">
            <button className={speed === 'fast' ? 'on' : ''} onClick={() => setSpeed('fast')}>
              精简（少调用）
            </button>
            <button className={speed === 'full' ? 'on' : ''} onClick={() => setSpeed('full')}>
              完整（多智能体）
            </button>
          </div>
        </div>
        <div className="field">
          <label>叙事长度</label>
          <div className="switch">
            <button className={verbosity === 'brief' ? 'on' : ''} onClick={() => setVerbosity('brief')}>
              短
            </button>
            <button className={verbosity === 'normal' ? 'on' : ''} onClick={() => setVerbosity('normal')}>
              中
            </button>
            <button className={verbosity === 'rich' ? 'on' : ''} onClick={() => setVerbosity('rich')}>
              长
            </button>
          </div>
        </div>
      </div>

      {error ? <p className="cinnabar" style={{ fontSize: 13 }}>{error}</p> : null}
    </Modal>
  )
}
