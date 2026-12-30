import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Settings } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogTrigger,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { RuntimeModel, RuntimeStatus } from '@/lib/api/types'
import type { DashboardApi } from '@/lib/api/dashboard-api'
import { queryKeys } from '@/lib/query/keys'
import { useDashboardApi } from './app-providers'

function installationLabel(client: RuntimeStatus) {
  if (client.installation === 'missing') return '未检测到安装'
  if (client.installation !== 'installed') return '不可用'
  return client.state === 'ready' ? '已安装 · 登录状态未知' : '已安装 · 服务不可用'
}

export function SettingsDialog() {
  const api = useDashboardApi()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => api.settings(),
    enabled: open,
    staleTime: 0,
  })
  const save = useMutation({
    mutationFn: (patch: Parameters<DashboardApi['updateSettings']>[0]) => api.updateSettings(patch),
    onSuccess: (response, patch) => {
      queryClient.setQueryData(queryKeys.settings, response)
      if ('agent_default' in patch) {
        void queryClient.invalidateQueries({ queryKey: ['room-runtime', patch.agent_default.id] })
      }
    },
  })
  const inventory = useQuery({
    queryKey: ['agent-inventory'], queryFn: () => api.runtimes({ all: true }), enabled: open, retry: false,
  })
  const refresh = useMutation({
    mutationFn: () => api.runtimes({ all: true, refresh: true }),
    onSuccess: response => {
      queryClient.setQueryData(['agent-inventory'], response)
      void queryClient.invalidateQueries({ queryKey: ['room-runtime'] })
    },
  })
  const clients = inventory.data?.runtimes ?? []
  const codex = clients.find(client => client.capabilities?.summary)
  const busy = save.isPending || refresh.isPending || inventory.isFetching
  const summary = settings.data?.settings.summary_model
  const options = settings.data?.terminal_options ?? []

  return (
    <Dialog open={open} onOpenChange={(nextOpen, details) => {
      if (save.isPending) { details.cancel(); return }
      setOpen(nextOpen)
      save.reset()
    }}>
      <DialogTrigger render={<Button aria-label="打开设置" isIconOnly size="xs" variant="quiet" />}><Settings aria-hidden="true" /></DialogTrigger>
          <DialogContent className="settings-modal" aria-label="设置" showCloseButton={!save.isPending}>
            <DialogHeader>
              <DialogTitle>设置</DialogTitle>
              <DialogDescription>{settings.data?.local_actions_supported === false ? '复制 Session ID 后，在服务器终端恢复会话。' : '恢复 Codex 会话使用的终端'}</DialogDescription>
            </DialogHeader>
            <DialogBody>
              {settings.isPending ? <p role="status">正在读取设置…</p> : null}
              {settings.isError ? (
                <div role="alert">
                  <p>{settings.error.message}</p>
                  <Button size="sm" variant="secondary" onClick={() => void settings.refetch()}>重新读取</Button>
                </div>
              ) : null}
              {settings.data && settings.data.local_actions_supported !== false ? (
                <>
                  <Select
                    aria-label="恢复会话使用的终端"
                    value={settings.data.settings.resume_terminal}
                    disabled={save.isPending || settings.isFetching || settings.isError}
                    onValueChange={(key) => {
                      if (key !== null && key !== settings.data.settings.resume_terminal) save.mutate({ resume_terminal: String(key) })
                    }}
                  >
                    <SelectTrigger size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {options.map((option) => (
                        <SelectItem value={option.id} disabled={!option.available} key={option.id}>
                          {option.label}{option.available ? '' : ' · 未安装'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-fg-muted">选择后自动保存，下次恢复会话时生效。</p>
                </>
              ) : null}
              {settings.data && <section className="agent-settings" aria-label="本机客户端">
                <header><strong>本机客户端</strong>
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => refresh.mutate()}>
                    {inventory.isFetching || refresh.isPending ? '检测中…' : '重新检测'}
                  </Button>
                </header>
                <p>全局默认用于新会话，单独指定的模型优先。登录由客户端管理。</p>
                {(inventory.error || refresh.error) && <p role="alert">无法检测客户端，请重新检测。</p>}
                {clients.map(client => {
                  const { id, display_name: name, capabilities: caps } = client
                  const saved = settings.data.settings.agent_defaults?.[id]
                  const uses = [caps?.scheduledExecution && 'Actions', caps?.collaboration && (caps.collaborationWrite === false ? 'Teams 只读' : 'Teams'), caps?.planning && '引导建队', caps?.summary && '摘要'].filter(Boolean)
                  const installed = client.installation === 'installed'
                  return <div className="agent-row" key={id}>
                    <header><strong>{name}</strong>
                      <span>{installationLabel(client)}</span>
                    </header>
                    {installed && <p>{uses.join(' · ') || '仅支持向已有终端会话排队发送消息'}</p>}
                    {installed && caps?.modelSelection === true && !client.models?.length &&
                      <p role="status">{id === 'codex' ? '无法读取模型，请检查 Codex 共享服务。' : '未读取到可用模型。'}</p>}
                    {(saved || !!client.models?.length) && <ModelFields name={name} models={client.models ?? []}
                      model={saved?.model} effort={saved?.effort} variant={id === 'opencode'} disabled={busy}
                      onSave={(model, effort) => save.mutate({ agent_default: { id, model, effort } })} />}
                  </div>
                })}
                <div className="agent-row">
                  <strong>会话摘要 · Codex</strong>
                  <p>生成时将原会话节选交给 Codex，包括 Antigravity 会话。</p>
                  <ModelFields name="摘要" models={codex?.models ?? []} model={summary} disabled={busy}
                    effort={settings.data.settings.summary_effort}
                    onSave={(model, effort) => save.mutate({ summary_model: model ?? 'default', summary_effort: effort })} summary />
                </div>
              </section>}
              {save.isPending ? <p role="status">正在保存…</p> : null}
              {save.isSuccess ? <p role="status">设置已保存</p> : null}
              {save.isError ? <p role="alert">{save.error.message}</p> : null}
            </DialogBody>
          </DialogContent>

    </Dialog>
  )
}

function ModelFields({ name, models, model, effort, disabled, summary, variant, onSave }: {
  name: string
  models: RuntimeModel[]
  model?: string
  effort?: string | null
  disabled: boolean
  summary?: boolean
  variant?: boolean
  onSave: (model: string | null, effort: string | null) => void
}) {
  const selected = models.find(item => item.id === model)
  const levels = selected?.reasoningLevels ?? []
  const explicit = model && model !== 'default'
  return <div className="agent-fields">
    <label>模型
      <select aria-label={name + '模型'} value={model ?? ''} disabled={disabled || (summary && !models.length && !model)}
        onChange={event => onSave(event.target.value || null, null)}>
        {summary && <option value="" disabled>未启用</option>}
        <option value={summary ? 'default' : ''}>{summary ? '跟随 Codex 全局默认' : '跟随客户端默认'}</option>
        {explicit && !selected && <option value={model}>{model} · 未验证</option>}
        {models.map(item => <option key={item.id} value={item.id}>{item.displayName || item.id}</option>)}
      </select>
    </label>
    {(!!levels.length || !!effort) && <label>{variant ? 'Variant' : '推理强度'}
      <select aria-label={name + '推理强度'} value={effort ?? ''} disabled={disabled || !selected}
        onChange={event => onSave(model!, event.target.value || null)}>
        <option value="">模型默认</option>
        {effort && !levels.includes(effort) && <option value={effort}>{effort} · 未验证</option>}
        {levels.map(level => <option key={level}>{level}</option>)}
      </select>
    </label>}
  </div>
}
