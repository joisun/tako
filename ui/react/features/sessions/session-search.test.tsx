import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'

import { createDashboardApi, type DashboardApi } from '@/lib/api/dashboard-api'
import type { BrowserSession, SessionPage } from '@/lib/api/types'
import { createDashboardQueryClient } from '@/lib/query/client'
import { SessionSearch } from './session-search'

const hit: BrowserSession = {
  provider: 'codex', store_id: 'store', session_id: 'first', title: '会话一', preview: '', snippet: 'claude 配置',
  workspace: null, branch: null, created_at: null, updated_at: null, last_active_at: null, state: 'idle',
  native_parent: null, forked_from: null,
}

function page(sessions: BrowserSession[], cursor: string | null = null): SessionPage {
  return { sessions, next_cursor: cursor, search_scope: 'messages', scanned_count: 16, relations: [] }
}

function setup() {
  const sessions = vi.fn<DashboardApi['sessions']>()
  const readSession = vi.fn<DashboardApi['readSession']>()
  const onSelect = vi.fn()
  render(<QueryClientProvider client={createDashboardQueryClient()}>
    <SessionSearch api={{ ...createDashboardApi(), sessions, readSession }} provider="codex" storeId="store"
      enabled activity={undefined} statuses={new Map()} onSelect={onSelect} />
  </QueryClientProvider>)
  return { sessions, readSession, onSelect, input: screen.getByRole('combobox') }
}

afterEach(() => vi.unstubAllGlobals())

test('typing cancels a pending search immediately and waits for the IME to commit', async () => {
  const { sessions, input } = setup()
  sessions.mockImplementation(() => new Promise(() => {}))
  await userEvent.type(input, 'cl')
  await waitFor(() => expect(sessions).toHaveBeenCalledTimes(1))
  await userEvent.type(input, 'a', { skipClick: true })
  expect(sessions.mock.calls[0][2]?.aborted).toBe(true)
  fireEvent.compositionStart(input)
  fireEvent.input(input, { target: { value: 'cla pei' }, inputType: 'insertCompositionText', isComposing: true })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
  expect(sessions).toHaveBeenCalledTimes(1)
  fireEvent.input(input, { target: { value: 'cla 配' }, inputType: 'insertCompositionText', isComposing: true })
  fireEvent.compositionEnd(input)
  await waitFor(() => expect(sessions).toHaveBeenCalledTimes(2))
  expect(sessions.mock.calls[1][1].query).toBe('cla 配')
  await userEvent.keyboard('{Escape}')
  expect(sessions.mock.calls[1][2]?.aborted).toBe(true)
})

test('empty pages keep searching, then the last visible result triggers more without hiding prior matches on failure', async () => {
  const { sessions, input } = setup()
  const observe = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(readonly callback: IntersectionObserverCallback) {}
    observe(target: HTMLElement) { observe(target, this.callback) }
    disconnect() {}
  })
  sessions.mockResolvedValueOnce(page([], 'empty'))
    .mockResolvedValueOnce(page([hit], 'more'))
    .mockRejectedValueOnce(new Error('读取较早会话失败'))
  await userEvent.type(input, 'claude')
  expect(await screen.findByRole('option')).toHaveTextContent('会话一')
  expect(sessions.mock.calls.map(([, filters]) => filters.cursor)).toEqual([null, 'empty'])
  const callback = observe.mock.calls.find(([target]) => target === screen.getByRole('option'))![1]
  await act(async () => callback([{ isIntersecting: false }]))
  expect(sessions).toHaveBeenCalledTimes(2)
  await act(async () => callback([{ isIntersecting: true }]))
  expect(await screen.findByRole('alert')).toHaveTextContent('读取较早会话失败')
  expect(screen.getByRole('option')).toHaveTextContent('会话一')
  expect(sessions.mock.calls.map(([, filters]) => filters.cursor)).toEqual([null, 'empty', 'more'])
  expect(sessions.mock.calls.map(([, filters]) => filters.limit)).toEqual([100, 100, 100])
})

test('a full ID appears first, stays unique and opens without a message query', async () => {
  const { sessions, readSession, onSelect, input } = setup()
  const exact = { ...hit, session_id: 'd7b207d5-5c42-4c5c-9447-56c05046bbe5', title: '精确会话' }
  sessions.mockResolvedValue(page([hit, exact]))
  readSession.mockResolvedValue({ session: exact })
  await userEvent.click(input)
  await userEvent.paste(exact.session_id)
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
  expect(screen.getAllByRole('option')[0]).toHaveTextContent('精确会话')
  await userEvent.keyboard('{ArrowDown}{Enter}')
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ session_id: exact.session_id }), '')
})
