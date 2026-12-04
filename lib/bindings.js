/**
 * Session ⇄ customer binding: who is each session about, and is anybody bound twice?
 *
 * The binding is read from the session itself (the first user message written as
 * `客户：<名字>`), so it survives restarts without extra state. A manual override
 * is kept in the plugin's data directory for sessions bound another way.
 */

/** Customer names that are really placeholders or the operator, never a real customer. */
const IGNORED = new Set(['', '未知', '无', 'none', 'null', 'undefined'])

/**
 * Extract the customer name from a message that starts with `客户：<名字>`.
 * @param text - raw user message text.
 * @returns the trimmed name, or `''` when the message does not declare one.
 */
export function parseCustomer(text) {
  if (typeof text !== 'string') return ''
  const match = /客\s*户\s*[：:]\s*([^\s，,。;；、\n]{1,24})/u.exec(text)
  if (match === null) return ''
  const name = match[1].trim()
  return IGNORED.has(name.toLowerCase()) ? '' : name
}

/**
 * Flatten message content blocks to searchable text (`content` may be a string or
 * an array of blocks).
 * @param content - message content as stored in the session log.
 * @returns plain text.
 */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.content === 'string') parts.push(block.content)
  }
  return parts.join('\n')
}

/**
 * Group bindings by customer and report the ones bound in more than one session.
 * @param entries - `[{ sessionId, customer, ... }]`, any order.
 * @returns `{ customer: string[] }` for customers with ≥2 sessions.
 */
export function duplicateCustomers(entries) {
  const byCustomer = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const customer = typeof entry?.customer === 'string' ? entry.customer.trim() : ''
    if (customer === '') continue
    const list = byCustomer.get(customer) ?? []
    if (!list.includes(entry.sessionId)) list.push(entry.sessionId)
    byCustomer.set(customer, list)
  }
  const duplicates = {}
  for (const [customer, sessionIds] of byCustomer) {
    if (sessionIds.length > 1) duplicates[customer] = sessionIds
  }
  return duplicates
}
