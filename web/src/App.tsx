import { useCallback, useEffect, useState } from 'react'
import type { ProjectMeta, ProviderInfo } from '../../shared/types.ts'
import { del, getJson, postJson } from './api.ts'
import type { SettingsPayload } from './kinds.ts'
import Library from './Library.tsx'
import Compile, { type CompileMode } from './Compile.tsx'
import Game from './Game.tsx'
import Editor from './Editor.tsx'
import SettingsPanel from './SettingsPanel.tsx'
import ThemeSwitch from './ThemeSwitch.tsx'

type View =
  | { name: 'library' }
  | { name: 'compile'; project: ProjectMeta; mode?: CompileMode }
  | { name: 'game'; project: ProjectMeta; saveId?: string }
  | { name: 'editor'; project: ProjectMeta }

export default function App() {
  const [view, setView] = useState<View>({ name: 'library' })
  const [projects, setProjects] = useState<ProjectMeta[]>([])
  const [settings, setSettings] = useState<SettingsPayload | null>(null)
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [showSettings, setShowSettings] = useState(false)
  const [booted, setBooted] = useState(false)
  const [compileStage, setCompileStage] = useState<'running' | 'ready' | 'error'>('running')

  const refreshProjects = useCallback(async () => {
    try {
      const res = await getJson<{ projects: ProjectMeta[] }>('/api/projects')
      setProjects(res.projects)
    } catch {
      /* 服务尚未就绪时静默 */
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const [s, p] = await Promise.all([
          getJson<SettingsPayload>('/api/settings'),
          getJson<{ providers: ProviderInfo[] }>('/api/providers'),
        ])
        setSettings(s)
        setProviders(p.providers)
      } catch {
        /* 稍后重试由用户操作触发 */
      }
      await refreshProjects()
      setBooted(true)
    })()
  }, [refreshProjects])

  const openProject = useCallback((project: ProjectMeta) => {
    if (project.status === 'ready') {
      const fresh = project
      setView({ name: 'game', project: fresh })
    } else {
      setCompileStage('running')
      setView({ name: 'compile', project })
    }
  }, [])

  const removeProject = useCallback(
    async (project: ProjectMeta) => {
      try {
        await del(`/api/projects/${project.id}`)
      } catch {
        /* 忽略 */
      }
      await refreshProjects()
    },
    [refreshProjects],
  )

  const toLibrary = useCallback(() => {
    setView({ name: 'library' })
    void refreshProjects()
  }, [refreshProjects])

  /** 重新开始：新开一份存档，然后直接进这一局（旧存档留着）。 */
  const restartProject = useCallback(
    async (project: ProjectMeta) => {
      try {
        const res = await postJson<{ session: { id: string } }>(`/api/projects/${project.id}/sessions`, {})
        await refreshProjects()
        setView({ name: 'game', project, saveId: res.session.id })
      } catch {
        setView({ name: 'game', project })
      }
    },
    [refreshProjects],
  )

  const openEditor = useCallback((project: ProjectMeta) => {
    setView({ name: 'editor', project })
  }, [])

  /** 续编：只追加后面的章节，已经编好的正文与选项保持原样。 */
  const extendProject = useCallback((project: ProjectMeta) => {
    setCompileStage('running')
    setView({ name: 'compile', project, mode: 'extend' })
  }, [])

  const isGame = view.name === 'game'
  const providerName =
    providers.find((p) => p.id === settings?.settings.provider)?.name ?? settings?.settings.provider ?? ''
  const local = settings?.settings.provider === 'inkrealm-local'

  return (
    <div className="shell" style={{ height: '100vh' }}>
      <header className="topbar">
        <div className="brand" onClick={toLibrary} title="回到书架">
          <div className="seal">墨</div>
          <div className="brand-text">
            <b>墨境</b>
            <span>InkRealm</span>
          </div>
        </div>

        {view.name !== 'library' ? (
          <div className="faint" style={{ fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ opacity: 0.4 }}>/</span>
            <span style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {view.project.title}
            </span>
            <span className="tag">
              {view.name === 'game'
                ? '游玩中'
                : view.name === 'editor'
                  ? '编辑中'
                  : compileStage === 'ready'
                    ? '已就绪'
                    : compileStage === 'error'
                      ? '编译中断'
                      : view.mode === 'extend'
                        ? '续编中'
                        : '编译中'}
            </span>
          </div>
        ) : null}

        <div className="topbar-spacer" />

        <div className="model-pill" title={local ? '本地引擎：不联网、不需要密钥' : `${providerName} · ${settings?.settings.model ?? ''}`}>
          <span className={`dot ${local ? 'local' : ''}`} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {booted
              ? local
                ? '本地编译引擎 · 无需密钥'
                : `${providerName} · ${settings?.settings.model ?? ''}${settings?.hasKey ? '' : ' · 未配置密钥'}`
              : '连接中…'}
          </span>
        </div>

        <ThemeSwitch />

        <button className="btn ghost small" onClick={() => setShowSettings(true)} disabled={!settings}>
          模型设置
        </button>
      </header>

      <div style={{ flex: 1, minHeight: 0, overflow: isGame ? 'hidden' : 'auto', display: 'flex', flexDirection: 'column' }}>
        {view.name === 'library' ? (
          <Library
            projects={projects}
            onOpen={openProject}
            onEdit={openEditor}
            onExtend={extendProject}
            onRestart={(p) => void restartProject(p)}
            onDelete={removeProject}
            onRefresh={refreshProjects}
          />
        ) : view.name === 'compile' ? (
          <Compile
            projectId={view.project.id}
            title={view.project.title}
            mode={view.mode ?? 'compile'}
            onPlay={(meta) => {
              void refreshProjects()
              setView({ name: 'game', project: meta })
            }}
            onBack={toLibrary}
            onChanged={refreshProjects}
            onStage={setCompileStage}
          />
        ) : view.name === 'editor' ? (
          <Editor
            projectId={view.project.id}
            title={view.project.title}
            onBack={toLibrary}
            onPlay={() => setView({ name: 'game', project: view.project })}
          />
        ) : (
          <Game
            projectId={view.project.id}
            onBack={toLibrary}
            onEdit={() => openEditor(view.project)}
            onExtend={() => extendProject(view.project)}
            saveId={view.saveId}
          />
        )}
      </div>

      {showSettings && settings ? (
        <SettingsPanel
          payload={settings}
          providers={providers}
          onClose={() => setShowSettings(false)}
          onSaved={setSettings}
        />
      ) : null}
    </div>
  )
}
