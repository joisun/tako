export function sessionKey(session: { provider: string; store_id: string; session_id: string }) {
  return `${session.provider}:${session.store_id}:${session.session_id}`
}

export function formatSessionTime(at: string | null | undefined) {
  if (!at) return ''
  const date = new Date(at)
  if (Number.isNaN(date.valueOf())) return ''
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
    return hm
  }
  const md = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  return date.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${date.getFullYear()}/${md} ${hm}`
}

export function Highlight({ text, query }: { text: string; query: string }) {
  const position = query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1
  if (position < 0) return <>{text}</>
  return <>{text.slice(0, position)}<mark>{text.slice(position, position + query.length)}</mark>{text.slice(position + query.length)}</>
}
