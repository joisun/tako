import type {MarketSource,MarketCatalog,MarketDefinition,InstalledAgent,AgentUpdate,AgentReview,MarketplaceMutation,AgentSessionContext,AgentRuntimeAdapter} from './marketplace-types'
import type { RoomBoard, RoomWorkItem, RoomRuntime, RoomMemberDefinition, LoopAvatar, LoopAttachment, LoopArtifactPreview } from './loop-types'
import type { GuidedPlan,GuidedRequest,GuidedCreation,GuidedRefinement } from './guided-types'
import type { AgentDefinition, AgentCatalog, AgentCatalogSource, LoopRoom, LoopRoomDetail, LoopMember, LoopTaskInput, LoopTaskDetail } from './loop-types'
import type {
  DashboardMeta,
  DashboardSettingsResponse,
  SessionFilters,
  SessionActivityPage,
  SessionDeleteResponse,
  SessionMessagesPage,
  SessionPage,
  SessionProvider,
  SessionRef,
  SessionNote,
  SessionSummaryRecord,
  SessionPin,
  BrowserSession,
  SessionRelation,
  SessionTimeline,
  SessionWorkspacePage,
  SessionBranchPage,
  RunControlResponse,
  RunConversationResponse,
  RunLogResponse,
  RunResponse,
  RunResumeResponse,
  RunSessionOpeningResponse,
  TerminalResumeAction,
  RuntimeListResponse,
  RuntimeModelCatalogResponse,
  ScheduleListResponse,
  ScheduleMutationInput,
  ScheduleResponse,
  ScheduleRunsResponse,
} from './types'

const DEFAULT_TIMEOUT_MS = 5_000
const RUNTIME_TIMEOUT_MS = 65_000

export class DashboardApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(
    message: string,
    { status = 0, code = 'DASHBOARD_REQUEST_FAILED', details = null }: {
      status?: number
      code?: string
      details?: unknown
    } = {},
  ) {
    super(message)
    this.name = 'DashboardApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

interface ServerErrorPayload {
  ok?: boolean
  error?: {
    code?: string
    message?: string
    details?: unknown
  }
}

export interface DashboardApi {
  startGuidedPlan(input:GuidedRequest):Promise<{plan:GuidedPlan}>
  guidedPlan(id:string):Promise<{plan:GuidedPlan}>
  refineGuidedPlan(id:string,input:GuidedRefinement):Promise<{plan:GuidedPlan}>
  cancelGuidedPlan(id:string):Promise<{plan:GuidedPlan}>
  createGuidedTeam(id:string,input:GuidedCreation):Promise<{room:LoopRoomDetail}>
  reviseLoopTask(id: string, input: { goal: string; acceptance: string; expected_revision: number }): Promise<{ task: LoopTaskDetail }>
  reconcileLoopRun(id: string): Promise<{ run: unknown }>
  rooms(): Promise<{ rooms: LoopRoom[] }>
  room(id: string): Promise<{ room: LoopRoomDetail }>
  roomBoard(id:string):Promise<{board:RoomBoard}>
  createRoomWorkItem(id:string,input:{name:string;column:string;owner_id?:string|null;type?:string;request_key:string;expected_revision:number}):Promise<{board:RoomBoard}>
  saveRoomBoard(id:string,input:{items:{id:string;column:string}[];expected_revision:number}):Promise<{board:RoomBoard}>
  updateRoomWorkItem(id:string,itemId:string,input:{name?:string;owner_id?:string|null;type?:RoomWorkItem['type'];details?:string;expected_revision:number}):Promise<{board:RoomBoard}>
  roomRuntime(id:string):Promise<RoomRuntime>
  roomMemberDefinition(roomId:string,memberId:string):Promise<RoomMemberDefinition>
  importAgent(input:{definition_id:string;runtime_id:string}):Promise<{definition:AgentDefinition;path:string;imported:boolean}>
  marketSources():Promise<{sources:MarketSource[]}>
  marketSaveSource(input:{id?:string;name:string;repository:string;ref:string;directories?:string[];enabled:boolean;confirm:true}):Promise<{source:MarketSource}>
  marketDeleteSource(input:{id:string;confirm:true}):Promise<{deleted:boolean}>
  marketCatalog(source:string,refresh?:boolean):Promise<MarketCatalog>
  marketDefinition(source:string,path:string,version:string):Promise<{definition:MarketDefinition}>
  marketInstalled():Promise<{installed:InstalledAgent[]}>
  marketLocal(id:string):Promise<{installed:InstalledAgent;content:string|null;local_path:string}>
  marketUpdates(refresh?:boolean):Promise<{updates:AgentUpdate[]}>
  marketReview(id:string):Promise<AgentReview>
  marketMutate(action:'install'|'update'|'uninstall',input:MarketplaceMutation):Promise<{id:string;action:string;completed:boolean}>
  marketSessionContext(id:string):Promise<AgentSessionContext>
  marketCompatibility():Promise<{adapters:AgentRuntimeAdapter[]}>
  agentCatalogSources():Promise<{sources:AgentCatalogSource[]}>
  agentCatalog(source: string,options?:{refresh?:boolean}): Promise<AgentCatalog>
  agentDefinition(id: string, runtime: string): Promise<{ definition: AgentDefinition }>
  configureRoom(id: string, input: { leader_id?: string; workspace?: string; workspaces?:string[]; memory_directory?:string|null; instructions?: string }): Promise<{ room: LoopRoomDetail }>
  createRoom(title: string, workspace?: string, options?:{workspaces?:string[];memory_directory?:string;request_key?:string}): Promise<{ room: LoopRoomDetail }>
  copyRoom(id:string,input:{title:string;request_key:string}):Promise<{room:LoopRoomDetail}>
  syncRoomMemory(id:string):Promise<{room:LoopRoomDetail}>
  restoreRoom(input:{source_directory:string;memory_directory?:string;workspaces?:string[]}):Promise<{room:LoopRoomDetail}>
  updateRoomMember(id:string,memberId:string,input:{name:string;model?:string|null;effort?:string|null;avatar?:LoopAvatar}):Promise<{member:LoopMember}>
  agentDeletion(id:string):Promise<{definition_id:string;files:{path:string;digest:string}[];teams:number}>
  deleteAgentDefinition(id:string,input:{confirm:true;files:{path:string;digest:string}[]}):Promise<{deleted:boolean}>
  removeRoomMember(id:string,memberId:string,input:{confirm:true}):Promise<{deleted:boolean}>
  retryRoomDefinitionCleanup(id:string):Promise<{room:LoopRoomDetail}>
  deleteRoom(id:string):Promise<{room:LoopRoomDetail}>
  dissolveRoom(id:string):Promise<{room:LoopRoomDetail}>
  roomAttachment(id:string,path:string):Promise<{attachment:LoopAttachment}>
  uploadRoomAttachment(id:string,file:File,signal?:AbortSignal):Promise<{attachment:LoopAttachment}>
  roomArtifactPreview(id:string,runId:string,reference:string):Promise<{artifact:LoopArtifactPreview}>
  roomArtifactUrl(id:string,runId:string,reference:string,download?:boolean):string
  addRoomMember(id: string, input: { name: string; runtime_id: string; instructions?: string; definition_id?: string; model?:string|null;effort?:string|null;avatar?:LoopAvatar }): Promise<{ member: LoopMember }>
  postRoomMessage(id: string, input: { text: string; task_id: string | null; request_key: string; mentions?: string[];attachments?:LoopAttachment[] }): Promise<{ message: unknown }>
  createLoopTask(id: string, input: LoopTaskInput): Promise<{ task: LoopTaskDetail }>
  loopTask(id: string): Promise<{ task: LoopTaskDetail }>
  controlLoopTask(id: string, action: string, revision: number): Promise<{ task: LoopTaskDetail }>

  sessionSummary(session: SessionRef): Promise<{ summary: SessionSummaryRecord | null }>
  saveSessionSummary(session: SessionRef, note: SessionNote, expectedNote: SessionNote | null): Promise<{ summary: SessionSummaryRecord }>
  generateSessionSummary(session: SessionRef): Promise<{ summary: SessionSummaryRecord }>
  sessionPins(): Promise<{ pins: SessionPin[] }>
  setSessionPin(session: SessionRef, pinned: boolean): Promise<{ pin: SessionPin | null; changed: boolean }>
  deleteSessions(sessions: SessionRef[]): Promise<SessionDeleteResponse>
  pinnedSessions(provider: string, filters: SessionFilters): Promise<SessionPage>
  sessionActivity(provider: string): Promise<SessionActivityPage>
  sessionProviders(): Promise<{ providers: SessionProvider[] }>
  sessionWorkspaces(provider: string, filters: SessionFilters): Promise<SessionWorkspacePage>
  sessionBranches(provider: string, filters: SessionFilters): Promise<SessionBranchPage>
  sessions(provider: string, filters: SessionFilters, signal?: AbortSignal): Promise<SessionPage>
  readSession(session: SessionRef, signal?: AbortSignal): Promise<{ session: BrowserSession }>
  sessionChildren(session: SessionRef, filters: SessionFilters, signal?: AbortSignal): Promise<SessionPage>
  sessionTimeline(session: SessionRef, filters: SessionFilters, signal?: AbortSignal): Promise<SessionTimeline>
  sessionRelations(session: SessionRef): Promise<{ relations: SessionRelation[] }>
  linkSessions(input: { parent: SessionRef; child: SessionRef; source?: string }): Promise<{ relation: SessionRelation; created: boolean }>
  unlinkSessions(input: { parent: SessionRef; child: SessionRef }): Promise<{ removed: boolean }>
  sessionMessages(session: SessionRef, filters: SessionFilters, signal?: AbortSignal): Promise<SessionMessagesPage>
  resumeSession(session: SessionRef): Promise<{ ok: boolean; terminal_label: string; action?: TerminalResumeAction }>
  meta(): Promise<DashboardMeta>
  settings(): Promise<DashboardSettingsResponse>
  updateSettings(input: { agent_default: { id: string; model: string | null; effort: string | null } } | { resume_terminal: string } | { summary_model: string; summary_effort: string | null }): Promise<DashboardSettingsResponse>
  runtimes(options?: { all: boolean; refresh?: boolean }): Promise<RuntimeListResponse>
  runtimeModels(id: string): Promise<RuntimeModelCatalogResponse>
  schedules(): Promise<ScheduleListResponse>
  schedule(id: string): Promise<ScheduleResponse>
  createSchedule(input: ScheduleMutationInput): Promise<ScheduleResponse>
  updateSchedule(
    id: string,
    expectedEtag: string,
    patch: Partial<ScheduleMutationInput>,
  ): Promise<ScheduleResponse>
  pauseSchedule(id: string, expectedEtag: string): Promise<ScheduleResponse>
  resumeSchedule(id: string, expectedEtag: string): Promise<ScheduleResponse>
  deleteSchedule(id: string, expectedEtag: string): Promise<ScheduleResponse>
  runScheduleNow(id: string, idempotencyKey: string): Promise<Record<string, unknown>>
  scheduleRuns(id: string): Promise<ScheduleRunsResponse>
  scheduledRun(id: string): Promise<RunResponse>
  scheduledRunLog(
    id: string,
    options: { stream: 'stdout' | 'stderr'; tail: number },
  ): Promise<RunLogResponse>
  scheduledRunConversation(id: string): Promise<RunConversationResponse>
  markScheduledRunReviewed(id: string): Promise<RunResponse>
  resumeScheduledRun(id: string): Promise<RunResumeResponse>
  scheduledRunSessionOpening(id: string): Promise<RunSessionOpeningResponse>
  forkScheduledRun(id: string): Promise<RunResumeResponse>
  openRunFile(id: string, path: string): Promise<{ opened: boolean; path: string }>
  previewRunFileUrl(id: string, path: string): string
  rerunRun(id: string): Promise<RunResponse>
  followUpRun(id: string, text: string, requestId: string): Promise<{ delivery: { status: string; error?: { message: string } } }>
  steerRun(
    id: string,
    input: { expected_turn_revision: number; text: string },
  ): Promise<RunControlResponse>
  stopRun(id: string, input: { expected_turn_revision: number }): Promise<RunControlResponse>
  cancelRun(id: string): Promise<RunResponse>
}

type FetchImplementation = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

function queryString(filters: object = {}) {
  const parameters = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') parameters.set(key, String(value))
  }
  const query = parameters.toString()
  return query ? `?${query}` : ''
}

function scheduleEtag(value: string) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('expectedEtag is required')
  }
  return value
}

export function createDashboardApi({
  baseUrl = '',
  fetchImpl = globalThis.fetch?.bind(globalThis),
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  baseUrl?: string
  fetchImpl?: FetchImplementation
  timeoutMs?: number
} = {}): DashboardApi {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required')

  async function request<T>(path: string, { method = 'GET', body, requestTimeoutMs = timeoutMs, signal }: {
    method?: string
    body?: unknown
    requestTimeoutMs?: number
    signal?: AbortSignal
  } = {}): Promise<T> {
    const file = typeof File !== 'undefined' && body instanceof File ? body : null
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs)
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(file ? { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) } : body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: file ?? JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        ...(method === 'GET' ? { cache: 'no-store' } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      const timedOut = error instanceof DOMException
        ? error.name === 'AbortError'
        : (error as { name?: string } | null)?.name === 'AbortError'
      throw new DashboardApiError(timedOut ? '请求超时' : '无法连接 TAKO', {
        code: timedOut ? 'DASHBOARD_REQUEST_TIMEOUT' : 'DASHBOARD_CONNECTION_FAILED',
      })
    } finally {
      clearTimeout(timeout)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new DashboardApiError(`服务返回了无效响应（HTTP ${response.status}）`, {
        status: response.status,
        code: 'DASHBOARD_INVALID_RESPONSE',
      })
    }

    const serverPayload = payload as ServerErrorPayload | null
    if (!response.ok || serverPayload?.ok === false) {
      const serverError = serverPayload?.error
      throw new DashboardApiError(
        serverError?.message ?? `请求失败（HTTP ${response.status}）`,
        {
          status: response.status,
          code: serverError?.code ?? 'DASHBOARD_REQUEST_FAILED',
          details: serverError?.details ?? null,
        },
      )
    }
    return payload as T
  }

  return {
    reviseLoopTask: (id, body) => request(`/api/v1/loop-tasks/${encodeURIComponent(id)}/control`, { method: 'POST', body: { ...body, action: 'revise' } }),
    reconcileLoopRun: id => request(`/api/v1/loop-runs/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: { confirmed_exited: true } }),
    rooms: () => request('/api/v1/teams'),
    room: id => request(`/api/v1/teams/${encodeURIComponent(id)}`),
    roomBoard: id => request(`/api/v1/teams/${encodeURIComponent(id)}/board`),
    createRoomWorkItem: (id,body) => request(`/api/v1/teams/${encodeURIComponent(id)}/work-items`,{method:'POST',body}),
    saveRoomBoard: (id,body) => request(`/api/v1/teams/${encodeURIComponent(id)}/board`,{method:'PUT',body}),
    updateRoomWorkItem: (id,itemId,body) => request(`/api/v1/teams/${encodeURIComponent(id)}/work-items/${encodeURIComponent(itemId)}`,{method:'PATCH',body}),
    roomRuntime: id => request(`/api/v1/teams-runtime/${encodeURIComponent(id)}`,{requestTimeoutMs:RUNTIME_TIMEOUT_MS}),
    roomMemberDefinition: (id,memberId) => request(`/api/v1/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}/definition`),
    importAgent: body => request('/api/v1/agent-catalog/import',{method:'POST',body,requestTimeoutMs:RUNTIME_TIMEOUT_MS}),
    marketSources:()=>request('/api/v1/marketplace/sources'),
    marketSaveSource:body=>request('/api/v1/marketplace/sources',{method:'POST',body}),
    marketDeleteSource:body=>request('/api/v1/marketplace/sources',{method:'DELETE',body}),
    marketCatalog:(source,refresh)=>request(`/api/v1/marketplace/catalog?source=${encodeURIComponent(source)}${refresh?'&refresh=1':''}`,{requestTimeoutMs:90000}),
    marketDefinition:(source,path,version)=>request(`/api/v1/marketplace/definition?source=${encodeURIComponent(source)}&path=${encodeURIComponent(path)}&version=${encodeURIComponent(version)}`,{requestTimeoutMs:90000}),
    marketInstalled:()=>request('/api/v1/marketplace/installed'),
    marketLocal:id=>request(`/api/v1/marketplace/local?id=${encodeURIComponent(id)}`),
    marketUpdates:refresh=>request(`/api/v1/marketplace/updates${refresh?'?refresh=1':''}`,{requestTimeoutMs:90000}),
    marketReview:id=>request(`/api/v1/marketplace/review?id=${encodeURIComponent(id)}`,{requestTimeoutMs:90000}),
    marketMutate:(action,body)=>request(`/api/v1/marketplace/${action}`,{method:'POST',body,requestTimeoutMs:90000}),
    marketSessionContext:id=>request(`/api/v1/marketplace/session-context?id=${encodeURIComponent(id)}`),
    marketCompatibility:()=>request('/api/v1/marketplace/compatibility'),
    agentCatalogSources:()=>request('/api/v1/agent-catalog/sources'),
    agentCatalog: (source,options) => request(`/api/v1/agent-catalog?source=${encodeURIComponent(source)}${options?.refresh?'&refresh=1':''}`, { requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    agentDefinition: (id, runtime) => request(`/api/v1/agent-catalog/definition?id=${encodeURIComponent(id)}&runtime=${encodeURIComponent(runtime)}`, { requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    configureRoom: (id, body) => request(`/api/v1/teams/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    startGuidedPlan:body=>request('/api/v1/teams/guided-plans',{method:'POST',body}),
    guidedPlan:id=>request('/api/v1/teams/guided-plans/'+encodeURIComponent(id)),
    refineGuidedPlan:(id,body)=>request('/api/v1/teams/guided-plans/'+encodeURIComponent(id)+'/refine',{method:'POST',body}),
    cancelGuidedPlan:id=>request('/api/v1/teams/guided-plans/'+encodeURIComponent(id)+'/cancel',{method:'POST',body:{}}),
    createGuidedTeam:(id,body)=>request('/api/v1/teams/guided-plans/'+encodeURIComponent(id)+'/create',{method:'POST',body,requestTimeoutMs:RUNTIME_TIMEOUT_MS}),
    createRoom: (title, workspace, options) => request('/api/v1/teams', { method: 'POST', body: { title, workspace, ...options } }),
    copyRoom: (id,body) => request(`/api/v1/teams/${encodeURIComponent(id)}/copy`,{method:'POST',body}),
    syncRoomMemory:id=>request(`/api/v1/teams/${encodeURIComponent(id)}/memory-sync`,{method:'POST',body:{}}),
    restoreRoom: body=>request('/api/v1/teams/restore',{method:'POST',body}),
    updateRoomMember:(id,memberId,body)=>request(`/api/v1/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`,{method:'PATCH',body}),
    agentDeletion:id=>request(`/api/v1/agent-catalog/deletion?id=${encodeURIComponent(id)}`),
    deleteAgentDefinition:(id,body)=>request(`/api/v1/agent-catalog/definition?id=${encodeURIComponent(id)}`,{method:'DELETE',body}),
    removeRoomMember:(id,memberId,body)=>request(`/api/v1/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`,{method:'DELETE',body}),
    retryRoomDefinitionCleanup:id=>request(`/api/v1/teams/${encodeURIComponent(id)}/definition-cleanup`,{method:'POST',body:{}}),
    deleteRoom:id=>request(`/api/v1/teams/${encodeURIComponent(id)}/delete`,{method:'POST',body:{confirm:true}}),
    dissolveRoom:id=>request(`/api/v1/teams/${encodeURIComponent(id)}`,{method:'DELETE',body:{}}),
    roomAttachment:(id,path)=>request(`/api/v1/teams/${encodeURIComponent(id)}/attachments`,{method:'POST',body:{path}}),
    uploadRoomAttachment:(id,file,signal)=>request(`/api/v1/teams/${encodeURIComponent(id)}/attachments/upload`,{method:'POST',body:file,signal,requestTimeoutMs:RUNTIME_TIMEOUT_MS}),
    roomArtifactPreview:(id,runId,reference)=>request(`/api/v1/teams/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(runId)}${queryString({reference,preview:'1'})}`),
    roomArtifactUrl:(id,runId,reference,download)=>`${baseUrl}/api/v1/teams/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(runId)}${queryString({reference,...(download?{download:'1'}:{})})}`,
    addRoomMember: (id, body) => request(`/api/v1/teams/${encodeURIComponent(id)}/members`, { method: 'POST', body }),
    postRoomMessage: (id, body) => request(`/api/v1/teams/${encodeURIComponent(id)}/messages`, { method: 'POST', body }),
    createLoopTask: (id, body) => request(`/api/v1/teams/${encodeURIComponent(id)}/tasks`, { method: 'POST', body, requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    loopTask: id => request(`/api/v1/loop-tasks/${encodeURIComponent(id)}/timeline`),
    controlLoopTask: (id, action, revision) => request(`/api/v1/loop-tasks/${encodeURIComponent(id)}/control`, { method: 'POST', body: { action, expected_revision: revision } }),
    sessionSummary: session => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/summary${queryString({ store_id: session.store_id })}`,
    ),
    saveSessionSummary: (session, note, expectedNote) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/summary`,
      { method: 'PUT', body: { store_id: session.store_id, note, expected_note: expectedNote } },
    ),
    generateSessionSummary: session => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/summary`,
      { method: 'POST', body: { store_id: session.store_id }, requestTimeoutMs: RUNTIME_TIMEOUT_MS },
    ),
    sessionPins: () => request('/api/v1/session-browser/pins'),
    setSessionPin: (session, pinned) => request('/api/v1/session-browser/pins', { method: 'PUT', body: { session: { provider: session.provider, store_id: session.store_id, session_id: session.session_id }, pinned }, requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    deleteSessions: (sessions) => request('/api/v1/session-browser/delete', {
      method: 'POST',
      body: { sessions: sessions.map((s) => ({ provider: s.provider, store_id: s.store_id, session_id: s.session_id })) },
      requestTimeoutMs: RUNTIME_TIMEOUT_MS,
    }),
    pinnedSessions: (provider, filters) => request(`/api/v1/session-browser/${encodeURIComponent(provider)}/pinned${queryString(filters)}`, { requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    sessionActivity: (provider) => request(`/api/v1/session-browser/${encodeURIComponent(provider)}/activity`),
    sessionProviders: () => request('/api/v1/session-browser/providers'),
    sessionBranches: (provider, filters) => request(
      `/api/v1/session-browser/${encodeURIComponent(provider)}/branches${queryString(filters)}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS },
    ),
    sessionWorkspaces: (provider, filters) => request(
      `/api/v1/session-browser/${encodeURIComponent(provider)}/workspaces${queryString(filters)}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS },
    ),
    sessions: (provider, filters, signal) => request(
      `/api/v1/session-browser/${encodeURIComponent(provider)}/sessions${queryString(filters)}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS, signal },
    ),
    readSession: (session, signal) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/read${queryString({ store_id: session.store_id })}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS, signal },
    ),
    sessionChildren: (session, filters, signal) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/children${queryString({ ...filters, store_id: session.store_id })}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS, signal },
    ),
    sessionTimeline: (session, filters, signal) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/timeline${queryString({ ...filters, store_id: session.store_id })}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS, signal },
    ),
    sessionRelations: (session) => request(`/api/v1/session-browser/relations${queryString({ provider: session.provider, store_id: session.store_id, session_id: session.session_id })}`, { requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    linkSessions: (input) => request('/api/v1/session-browser/links', { method: 'POST', body: input, requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    unlinkSessions: (input) => request('/api/v1/session-browser/links', { method: 'DELETE', body: input }),
    sessionMessages: (session, filters, signal) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/messages${queryString({ ...filters, store_id: session.store_id })}`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS, signal },
    ),
    resumeSession: (session) => request(
      `/api/v1/session-browser/${encodeURIComponent(session.provider)}/sessions/${encodeURIComponent(session.session_id)}/resume`,
      { method: 'POST', body: { store_id: session.store_id }, requestTimeoutMs: RUNTIME_TIMEOUT_MS },
    ),
    meta: () => request('/api/v1/meta'),
    settings: () => request('/api/v1/settings'),
    updateSettings: (input) => request('/api/v1/settings', { method: 'PATCH', body: input }),
    runtimes: options => request('/api/v1/runtimes' + (options?.refresh ? '/refresh' : '') + (options?.all ? '?scope=all' : ''), {
      ...(options?.refresh && { method: 'POST', body: {} }), requestTimeoutMs: RUNTIME_TIMEOUT_MS,
    }),
    runtimeModels: (id) => request(`/api/v1/runtimes/${encodeURIComponent(id)}/models`, { requestTimeoutMs: RUNTIME_TIMEOUT_MS }),
    schedules: () => request('/api/v1/actions'),
    schedule: (id) => request(`/api/v1/actions/${encodeURIComponent(id)}`),
    createSchedule: (input) => request('/api/v1/actions', { method: 'POST', body: input }),
    updateSchedule: (id, expectedEtag, patch) => request(
      `/api/v1/actions/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: { expected_etag: scheduleEtag(expectedEtag), patch } },
    ),
    pauseSchedule: (id, expectedEtag) => request(
      `/api/v1/actions/${encodeURIComponent(id)}/pause`,
      { method: 'POST', body: { expected_etag: scheduleEtag(expectedEtag) } },
    ),
    resumeSchedule: (id, expectedEtag) => request(
      `/api/v1/actions/${encodeURIComponent(id)}/resume`,
      { method: 'POST', body: { expected_etag: scheduleEtag(expectedEtag) } },
    ),
    deleteSchedule: (id, expectedEtag) => request(
      `/api/v1/actions/${encodeURIComponent(id)}`,
      { method: 'DELETE', body: { expected_etag: scheduleEtag(expectedEtag) } },
    ),
    runScheduleNow: (id, idempotencyKey) => request(
      `/api/v1/actions/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: { idempotency_key: idempotencyKey } },
    ),
    scheduleRuns: (id) => request(`/api/v1/actions/${encodeURIComponent(id)}/runs`),
    scheduledRun: (id) => request(`/api/v1/scheduled-runs/${encodeURIComponent(id)}`),
    scheduledRunLog: (id, { stream, tail }) => request(
      `/api/v1/scheduled-runs/${encodeURIComponent(id)}/log${queryString({ stream, tail })}`,
    ),
    scheduledRunConversation: (id) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/conversation`,
      { requestTimeoutMs: RUNTIME_TIMEOUT_MS },
    ),
    markScheduledRunReviewed: (id) => request(
      `/api/v1/scheduled-runs/${encodeURIComponent(id)}/review`,
      { method: 'POST', body: {} },
    ),
    resumeScheduledRun: (id) => request(
      `/api/v1/scheduled-runs/${encodeURIComponent(id)}/resume`,
      { method: 'POST', body: {} },
    ),
    scheduledRunSessionOpening: (id) => request(
      `/api/v1/scheduled-runs/${encodeURIComponent(id)}/session-opening`,
    ),
    forkScheduledRun: (id) => request(
      `/api/v1/scheduled-runs/${encodeURIComponent(id)}/fork`,
      { method: 'POST', body: {} },
    ),
    openRunFile: (id, path) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/files/open`,
      { method: 'POST', body: { path } },
    ),
    previewRunFileUrl: (id, path) => `${baseUrl}/api/v1/runs/${encodeURIComponent(id)}/files/preview${queryString({ path })}`,
    rerunRun: (id) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/rerun`,
      { method: 'POST' },
    ),
    followUpRun: (id, text, requestId) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/followup`,
      { method: 'POST', body: { text, request_id: requestId } },
    ),
    steerRun: (id, { expected_turn_revision, text }) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/steer`,
      { method: 'POST', body: { expected_turn_revision, text } },
    ),
    stopRun: (id, { expected_turn_revision }) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/stop`,
      { method: 'POST', body: { expected_turn_revision } },
    ),
    cancelRun: (id) => request(
      `/api/v1/runs/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: {} },
    ),
  }
}
