import { useQuery } from '@tanstack/react-query'
import type { DashboardApi } from '@/lib/api/dashboard-api'
import type { LoopMember } from '@/lib/api/loop-types'

const names = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' }
export function clientName(id?: LoopMember['runtime_id']) {
  return id && names[id]
}

export function useTeamClients(api: DashboardApi) {
  const inventory = useQuery({
    queryKey: ['agent-inventory'], queryFn: () => api.runtimes({ all: true }), staleTime: 60_000,
  })
  return inventory.data?.runtimes.filter(item => item.capabilities?.collaboration) ?? []
}

export function ClientOptions({ clients, selected, planning }: {
  clients: ReturnType<typeof useTeamClients>
  selected: string
  planning?: boolean
}) {
  const choices = clients.filter(client => !planning || client.capabilities?.planning)
  return <>
    {!choices.some(client => client.id === selected) && <option disabled value={selected}>{selected} · 不可用</option>}
    {choices.map(client => <option value={client.id} key={client.id} disabled={client.state !== 'ready'}>
      {client.display_name}{client.state !== 'ready' ? ' · 不可用' : client.capabilities?.collaborationWrite === false ? ' · 只读' : ''}
    </option>)}
  </>
}
