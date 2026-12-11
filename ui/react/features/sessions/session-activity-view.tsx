import { m } from 'motion/react'
import { transition } from '@/lib/motion'
import { ChevronDown, ChevronRight, Folder, Trash2, UsersRound } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { SessionAgent } from '@/components/agents/session-agent'
import { ProviderIcon } from '@/components/agents/provider-icon'
import { Button } from '@/components/ui/button'
import type { DashboardApi } from '@/lib/api/dashboard-api'
import type { BrowserSession, SessionActivityPage, SessionPage, SessionRef, SessionRelation } from '@/lib/api/types'
import { SessionActivity } from './session-activity'
import { AutoPager } from './session-auto-pager'
import { SessionOrigin } from './session-origin'
import { SessionResumeButton } from './session-resume-button'
import { SessionSummary } from './session-summary'
import { SessionPinButton } from './session-pins'
import { formatSessionTime, sessionKey } from './session-format'
import { projectSessionTree, type SessionTreeNode } from './session-projection'
import { SessionChildrenSource } from './session-children'
import { SessionFamilyBadges } from './session-family-badges'
import type { SessionRelationIndex } from './session-projection'
import { compareSessions, sessionStatusGroup, sessionWithStatus, type SessionStatusGroup } from './session-status'

export function SessionActivityView({ revealHit, revealRow, api, sessions, relations, relationIndex, knownSessions, onChildren, canResume = true, canDelete = false, batchMode = false, selectedKeys, onToggleSelect, onDeleteSession, ancestorState = 'complete', activity, statuses, statusSort, selection, onSelect, onLatest, onReadSession, hasMore = false, loadingMore = false, onMore = () => {}, pinnedOnly = false, pinnedKeys, flat = false, providerNames }: {
  pinnedOnly?: boolean; pinnedKeys?: Set<string>; flat?: boolean; providerNames?: Map<string, string>
  canDelete?: boolean; batchMode?: boolean; selectedKeys?: Set<string>
  onToggleSelect?: (session: BrowserSession) => void
  onDeleteSession?: (session: BrowserSession) => void
  api: DashboardApi; canResume?: boolean; sessions: BrowserSession[]; relations: SessionRelation[]; ancestorState?: 'pending' | 'unavailable' | 'complete'; relationIndex: SessionRelationIndex; knownSessions: Map<string, BrowserSession>; onChildren: (key: string, pages: SessionPage[]) => void; activity?: SessionActivityPage; statuses: Map<string, BrowserSession>; statusSort: SessionStatusGroup | null
  revealHit: BrowserSession | null
  revealRow: (row: HTMLElement | null) => void
  selection: BrowserSession | null
  onLatest: (session: BrowserSession) => void
  onSelect: (session: BrowserSession) => void
  onReadSession: (ref: SessionRef) => void
  hasMore?: boolean; loadingMore?: boolean; onMore?: () => unknown
}) {
  const [expanded, setExpanded] = useState(new Set<string>())
  const [collapsedTeams,setCollapsedTeams]=useState(new Set<string>())
  const allSessions = sessions
  const allRelations = relations
  const roots = useMemo(() => {
    const nodes = projectSessionTree(allSessions.map(session => sessionWithStatus(session, activity, statuses)), allRelations)
    function promote(node: SessionTreeNode): boolean {
      const childMatches = node.children.map(promote).some(Boolean)
      node.children.sort(compareNodes)
      matches.set(node.key, childMatches || Boolean(node.session && sessionStatusGroup(node.session) === statusSort))
      return matches.get(node.key)!
    }
    const matches = new Map<string, boolean>()
    function compareNodes(left: SessionTreeNode, right: SessionTreeNode): number {
      const priority = Number(matches.get(right.key)) - Number(matches.get(left.key))
      return priority || (left.session && right.session ? compareSessions(left.session, right.session, statusSort) : 0)
    }
    nodes.forEach(promote)
    function containsPin(node: SessionTreeNode): boolean { return Boolean(pinnedKeys?.has(node.key)) || node.children.some(containsPin) }
    return nodes.filter(node => !pinnedOnly || containsPin(node)).sort(compareNodes)
  }, [allSessions, allRelations, activity?.available, activity?.store_id, statuses, statusSort, pinnedOnly, pinnedKeys])
  const groups = new Map<string, SessionTreeNode[]>()
  for (const root of roots) {
    const path = root.session?.team ? 'team:'+root.session.team.id : root.session?.workspace ?? ''
    groups.set(path, [...(groups.get(path) ?? []), root])
  }
  const selectedKey = selection ? sessionKey(selection) : null
  function selectionPath(nodes: SessionTreeNode[]): string[] | null {
    if (!selectedKey) return null
    for (const node of nodes) {
      if (node.key === selectedKey) return []
      const path = selectionPath(node.children)
      if (path) return [node.key, ...path]
    }
    return null
  }
  const path = selectionPath(roots)
  const ancestorKey = JSON.stringify(path ?? [])
  const rootKey = path?.[0] ?? selectedKey
  const team = revealHit && roots.find(node => node.key === rootKey)?.session?.team
  const teamKey = team ? 'team:' + team.id : null
  useEffect(() => {
    const ancestors: string[] = JSON.parse(ancestorKey)
    if (!ancestors.length) return
    setExpanded(current => ancestors.every(key => current.has(key)) ? current : new Set([...current, ...ancestors]))
  }, [ancestorKey, revealHit])
  useEffect(() => {
    if (teamKey) setCollapsedTeams(current => {
      if (!current.has(teamKey)) return current
      const next = new Set(current)
      next.delete(teamKey)
      return next
    })
  }, [teamKey, revealHit])
  function toggle(key: string) {
    setExpanded(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  function renderNode(node: SessionTreeNode, depth: number, lastSibling = false) {
    const session = node.session
    if (!session) return null
    const children = node.children.filter(child => child.session)
    const isExpanded = expanded.has(node.key)
    return <m.div layout="position" transition={transition.standard} className="session-tree__branch" key={node.key}>
      {depth > 0 ? <span className="session-tree__connector" data-last={lastSibling || undefined} aria-hidden="true" style={{ left: 9 + (depth - 1) * 18 }} /> : null}
      <div className="session-tree__row" ref={revealHit && node.key === selectedKey ? revealRow : undefined} data-selected={node.key === selectedKey || undefined} data-depth={depth} style={{ marginInlineStart: depth * 18 }}>
        <div className="session-tree__title-row">
          {batchMode ? (
            <input
              type="checkbox"
              className="session-batch-checkbox"
              aria-label={`选择 ${session.title}`}
              disabled={session.state === 'active' || Boolean(pinnedKeys?.has(node.key))}
              checked={Boolean(selectedKeys?.has(node.key))}
              onChange={() => onToggleSelect?.(session)}
            />
          ) : null}
          <span className="session-tree__toggle-slot">{children.length ? <button className="session-tree__toggle" type="button" aria-label={(isExpanded ? '折叠 ' : '展开 ') + session.title} aria-expanded={isExpanded} onClick={() => toggle(node.key)}>{isExpanded ? <ChevronDown /> : <ChevronRight />}</button> : null}</span>
          <SessionActivity session={session} />
          {session.team?<SessionAgent team={session.team}/>:null}
          <button type="button" className="session-tree__title" title={session.title} aria-pressed={node.key === selectedKey} onClick={() => onSelect(session)}>{session.title}</button>
          <SessionFamilyBadges session={session} index={relationIndex} knownSessions={knownSessions} onReadSession={onReadSession} />
          {node.conflict ? <span className="session-source-error" role="img" aria-label="关系冲突" title="关系冲突，未推断父级">!</span> : null}
          <span className="session-tree__sources">{session.state !== 'unavailable' ? <SessionChildrenSource api={api} session={session} expanded={isExpanded} onData={onChildren} /> : null}</span>
          <SessionPinButton api={api} session={session} />
          {canResume ? <SessionResumeButton api={api} session={session} /> : null}
          {!batchMode && canDelete && onDeleteSession ? (
            <Button
              className="session-row-delete"
              aria-label={`删除会话 ${session.title}`}
              title={session.state === 'active' ? '运行中的会话不可删除' : pinnedKeys?.has(node.key) ? '已 Pin 的会话受保护，请先取消 Pin' : '永久删除会话及本地文件'}
              disabled={session.state === 'active' || Boolean(pinnedKeys?.has(node.key))}
              isIconOnly
              size="xs"
              variant="quiet"
              onClick={() => onDeleteSession(session)}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          ) : null}
        </div>
        <div className="session-tree__workspace-row">
          {providerNames && providerNames.size > 1 ? <ProviderIcon provider={session.provider} label={providerNames.get(session.provider) ?? session.provider} size={13} /> : null}
          {session.branch ? <span className="session-tree__branch-meta"><SessionOrigin workspace={null} branch={session.branch} /></span> : null}
          {session.team?<span className="session-team-meta">Teams · {session.team.name}{session.team.deleted?' · 已删除':session.team.dissolved?' · 已解散':''} · {session.provider}</span>:session.workspace ? <SessionOrigin workspace={session.workspace} branch={null} /> : null}
          {session.last_active_at ? <time className="session-row-time" dateTime={session.last_active_at} title={new Date(session.last_active_at).toLocaleString('zh-CN')}>{formatSessionTime(session.last_active_at)}</time> : null}
        </div>
        {pinnedOnly && pinnedKeys?.has(node.key) && <SessionSummary api={api} session={session} compact />}
      </div>
      {isExpanded ? <m.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={transition.fast}>{children.map((child, index) => renderNode(child, depth + 1, index === children.length - 1))}</m.div> : null}
    </m.div>
  }
  return <section className="session-activity-view" aria-label="会话列表">
    <header className="session-activity-view__toolbar"><Button size="xs" variant="quiet" disabled={!selection && !sessions.length} onClick={() => { const session = selection ?? sessions[0]; if (session) onLatest(session) }}>最近消息</Button></header>
    <div className="session-activity-view__scroll" data-session-scroll>
      {revealHit && !path ? <div className="session-tree__workspace">
        <div className="session-tree__group">搜索命中</div>
        {renderNode({ key: sessionKey(revealHit), ref: revealHit, session: revealHit, relation: null, conflict: false, children: [] }, 0)}
      </div> : null}
      {flat ? (
        <div className="session-tree__workspace session-tree__workspace--flat">
          {roots.map((node, index) => renderNode(node, 0, index === roots.length - 1))}
        </div>
      ) : [...groups.entries()].map(([path,nodes])=>{
        const team=nodes[0]?.session?.team,closed=team&&collapsedTeams.has(path)
        return <div key={path} className="session-tree__workspace" data-team={team?.id}>
          {team?<button className="session-tree__group session-team-group" type="button" aria-expanded={!closed} onClick={()=>setCollapsedTeams(current=>{const next=new Set(current);if(next.has(path))next.delete(path);else next.add(path);return next})}>{closed?<ChevronRight/>:<ChevronDown/>}<UsersRound/><span>{team.name}</span><small>{nodes.length}</small></button>:<div className="session-tree__group"><Folder/><span className="session-path" title={path}><bdi dir="ltr">{path||'目录未知 / 父会话未载入'}</bdi></span><small>{nodes.length}</small></div>}
          {!closed?nodes.map((node,index)=>renderNode(node,team?1:0,index===nodes.length-1)):null}
        </div>
      })}
      {roots.length === 0 && !revealHit ? (hasMore || loadingMore || ancestorState === 'pending'
        ? <div className="session-state" aria-busy="true"><span className="session-spinner" aria-label="读取主会话" /></div>
        : <p className="session-state">{ancestorState === 'unavailable' ? '父会话暂不可读取' : pinnedOnly ? '当前范围没有已标记会话' : '当前范围没有可展示的主会话'}</p>) : null}
      <AutoPager enabled={hasMore} loading={loadingMore} onMore={onMore} />
    </div>
  </section>
}
