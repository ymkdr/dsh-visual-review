import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const limit = 32
const valid = r => typeof r?.name === 'string' && r.name.length > 0 && typeof r.state === 'string'

function filename(id) {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Missing session id')
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const key = createHash('sha256').update(id).digest('hex')
  return join(home, 'state', 'dsh-visual-review', `${key}.json`)
}

function load(id) {
  try {
    const records = JSON.parse(readFileSync(filename(id), 'utf8'))
    return records.filter(valid).slice(-limit)
  } catch { return [] }
}

function save(id, record) {
  let temp
  try {
    if (!valid(record)) return false
    const file = filename(id)
    const records = load(id).filter(r => r.name !== record.name)
    records.push(record)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(records.slice(-limit)), { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
    return true
  } catch {
    if (temp) try { unlinkSync(temp) } catch {}
    return false
  }
}

// followup commits an inbox splice before the corresponding user/message.
function notices(session) {
  const result = []
  for (const { type, data } of session.ownEvents()) {
    const messages = type === 'agent/inbox/spliced' ? data.inserted : type === 'user/message' ? [data] : []
    for (const message of messages) {
      if (message.source?.kind !== 'visual-review') continue
      for (const part of message.content) {
        if (part.type === 'text') result.push(part.text.split('\n', 1)[0].trimEnd())
      }
    }
  }
  return result
}

function interrupted(agent, record) {
  const text = `UI 委派可能中断：${record.name}\n请自动检查 ui_delegate_status、子代理进度及隔离 worktree 的实际差异与测试，再决定如何接续。确认前不要重复委派或自动合并。`
  return agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'visual-review' }, content: [{ type: 'text', text }] })
}

export function recovery(ctx, callback) {
  const restoring = new Set()
  async function restore({ agent }) {
    const session = agent.session
    const id = session.id
    if (restoring.has(id)) return
    restoring.add(id)
    try {
      const pending = load(id).filter(r => !r.notified)
      if (!pending.length) return
      const headers = notices(session)
      for (const record of pending) {
        const running = ['running', 'auditing'].includes(record.state)
        if (!running && record.state === 'interrupted') continue
        try {
          if (!headers.some(line => line.endsWith(`：${record.name}`))) {
            const sent = await (running ? interrupted(agent, record) : callback(agent, record))
            if (sent === false) continue
          }
          const current = load(id).find(r => r.name === record.name)
          if (current?.state !== record.state || current.childId !== record.childId) continue
          save(id, { ...current, notified: true, notifyError: null, ...(running && { state: 'interrupted' }) })
        } catch { /* Leave failed deliveries pending for the next restoration. */ }
      }
    } finally { restoring.delete(id) }
  }
  ctx.on('agent/created', event => restore(event).catch(() => {}))
  return { save, load }
}
