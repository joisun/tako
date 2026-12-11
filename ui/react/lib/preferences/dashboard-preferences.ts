export type DashboardView = 'actions' | 'sessions' | 'teams'
export type SessionGroupMode = 'workspace' | 'branch' | 'list'
const SESSIONS_GROUP_KEY = 'tako.sessions-group'

export function readSessionsGroup(location = window.location): SessionGroupMode {
  const group = new URLSearchParams(location.search).get('group') ?? window.localStorage.getItem(SESSIONS_GROUP_KEY)
  if (group === 'branch' || group === 'list') return group
  return 'workspace'
}

export function persistSessionsGroup(group: SessionGroupMode) {
  window.localStorage.setItem(SESSIONS_GROUP_KEY, group)
  const url = new URL(window.location.href)
  url.searchParams.set('group', group)
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

export function readDashboardView(location = window.location): DashboardView {
  const view = new URLSearchParams(location.search).get('view')
  if (view === 'rooms') return 'teams'
  if (view === 'scheduled') return 'actions'
  return view === 'actions' || view === 'teams' ? view : 'sessions'
}

export function persistDashboardView(view: DashboardView, history = window.history) {
  const url = new URL(window.location.href)
  if (url.searchParams.get('view') === view) return
  url.searchParams.set('view', view)
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
}
