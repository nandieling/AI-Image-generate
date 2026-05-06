import { useEffect, useState } from 'react'
import type { AppSettings } from '../types'
import { clearSettings, deriveIdentityTokenFromPassword, IDENTITY_TOKEN_MIN_LENGTH, isValidIdentityToken, maskSecret, normalizeIdentityToken, validateSpacePassword } from '../lib/storage'

interface Props {
  open: boolean
  settings: AppSettings
  onClose: () => void
  onSave: (settings: AppSettings) => void
  onMessage: (message: string, type?: 'ok' | 'error') => void
}

export function SettingsModal({ open, settings, onClose, onSave, onMessage }: Props) {
  const [draft, setDraft] = useState(settings)
  const [spacePasswordDraft, setSpacePasswordDraft] = useState('')
  const [showSecrets, setShowSecrets] = useState(false)

  useEffect(() => {
    if (open) {
      setDraft(settings)
      setSpacePasswordDraft('')
    }
  }, [open, settings])

  if (!open) return null

  async function save() {
    let identityToken = normalizeIdentityToken(draft.identityToken)
    const nextPassword = spacePasswordDraft.trim()
    if (nextPassword) {
      const validation = validateSpacePassword(nextPassword)
      if (!validation.ok) {
        onMessage(validation.message || `空间密码至少需要 ${IDENTITY_TOKEN_MIN_LENGTH} 位`, 'error')
        return
      }
      try {
        identityToken = await deriveIdentityTokenFromPassword(nextPassword)
      } catch (error) {
        onMessage(error instanceof Error ? error.message : '空间密码处理失败', 'error')
        return
      }
    }
    if (!isValidIdentityToken(identityToken)) {
      onMessage(`请设置至少 ${IDENTITY_TOKEN_MIN_LENGTH} 位的复杂空间密码`, 'error')
      return
    }
    onSave({ ...draft, identityToken })
    onClose()
    onMessage('设置已保存到浏览器本地', 'ok')
  }

  function clearLocal() {
    clearSettings()
    onSave({ ...settings, apiKey: '', identityToken: '' })
    onMessage('已清空浏览器内保存的配置', 'ok')
    onClose()
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <section className="settings-modal" role="dialog" aria-modal="true" aria-label="设置">
        <header className="modal-header">
          <div>
            <h2>设置</h2>
            <p>API Key / URL 保存在浏览器里；空间密码只保存不可逆派生结果。</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>×</button>
        </header>

        <div className="settings-grid">
          <div className="field full">
            <span>请求方式</span>
            <div className="request-mode-tabs">
              <button
                type="button"
                className={draft.requestMode === 'worker' ? 'active' : ''}
                onClick={() => setDraft((prev) => ({ ...prev, requestMode: 'worker' }))}
              >
                流式代理
              </button>
              <button
                type="button"
                className={draft.requestMode === 'background' ? 'active' : ''}
                onClick={() => setDraft((prev) => ({ ...prev, requestMode: 'background' }))}
              >
                后台任务
              </button>
              <button
                type="button"
                className={draft.requestMode === 'direct' ? 'active' : ''}
                onClick={() => setDraft((prev) => ({ ...prev, requestMode: 'direct' }))}
              >
                浏览器直连
              </button>
            </div>
            <small>
              流式代理可绕过 CORS 并 SSE 保活；后台任务适合 App 切后台，Worker 部署会写入 D1，Node 部署会写入服务器本地目录；浏览器直连链路更短但上游必须允许 CORS。
            </small>
          </div>

          <label className="field full">
            <span>API URL</span>
            <input
              value={draft.baseUrl}
              placeholder="https://ai.nandielinghai.de/v1"
              onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
            />
            <small>填写 API 根地址，例如 <code>https://api.example.com/v1</code>。</small>
          </label>

          <label className="field full">
            <span>API Key</span>
            <input
              type={showSecrets ? 'text' : 'password'}
              value={draft.apiKey}
              placeholder="sk-..."
              autoComplete="off"
              onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
            />
            <small>当前：{maskSecret(draft.apiKey)}</small>
          </label>

          <label className="field full">
            <span>空间密码</span>
            <input
              type={showSecrets ? 'text' : 'password'}
              value={spacePasswordDraft}
              placeholder={`留空不修改；新密码至少 ${IDENTITY_TOKEN_MIN_LENGTH} 位，并包含多种字符`}
              autoComplete="new-password"
              onChange={(e) => setSpacePasswordDraft(e.target.value)}
            />
            <small>
              当前：{isValidIdentityToken(draft.identityToken) ? '已用不可逆算法保存' : '未设置'}。输入完全相同的空间密码会进入同一个云端任务空间；不同密码任务互相隔离。
            </small>
          </label>

          <label className="field">
            <span>默认模型</span>
            <input
              value={draft.model}
              placeholder="gpt-image-2"
              onChange={(e) => setDraft({ ...draft, model: e.target.value })}
            />
          </label>

          <label className="field">
            <span>超时时间（秒）</span>
            <input
              type="number"
              min={10}
              max={900}
              value={draft.timeoutSec}
              onChange={(e) => setDraft({ ...draft, timeoutSec: Number(e.target.value) })}
            />
          </label>

          <label className="field">
            <span>默认生成张数</span>
            <input
              type="number"
              min={1}
              max={12}
              value={draft.count}
              onChange={(e) => setDraft({ ...draft, count: Number(e.target.value) })}
            />
          </label>

          <label className="field">
            <span>并发数</span>
            <input
              type="number"
              min={1}
              max={6}
              value={draft.concurrency}
              onChange={(e) => setDraft({ ...draft, concurrency: Number(e.target.value) })}
            />
          </label>

          <label className="check-field full">
            <input
              type="checkbox"
              checked={showSecrets}
              onChange={(e) => setShowSecrets(e.target.checked)}
            />
            显示密钥和空间密码
          </label>

          <label className="check-field full">
            <input
              type="checkbox"
              checked={draft.autoUploadPixhost}
              onChange={(e) => setDraft({ ...draft, autoUploadPixhost: e.target.checked })}
            />
            生成成功后自动上传到 PiXhost 图床，结果图悬浮时可复制 URL
          </label>
          <small className="settings-note full">
            自动上传会把生成图片发送到第三方图床；Worker 后台任务会自动上传并保存图床直链，Node 后台任务默认保存到服务器本地。
          </small>

          <label className="check-field full">
            <input
              type="checkbox"
              checked={draft.rememberSecrets}
              onChange={(e) => setDraft({ ...draft, rememberSecrets: e.target.checked })}
            />
            长期保存到 localStorage；关闭后只保存到当前会话 sessionStorage
          </label>
        </div>

        <footer className="modal-actions">
          <button type="button" className="ghost-btn danger" onClick={clearLocal}>清空本地配置</button>
          <div className="spacer" />
          <button type="button" className="ghost-btn" onClick={onClose}>取消</button>
          <button type="button" className="primary-btn" onClick={save}>保存</button>
        </footer>
      </section>
    </div>
  )
}
