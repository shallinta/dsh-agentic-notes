import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export const MCP_ACCESS_PATH = '/dsh-agentic-notes/access'
export const MCP_CONNECTION_PATH = `${MCP_ACCESS_PATH}/connection`
const digest = (value) => createHash('sha256').update(String(value)).digest('hex')
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const terminal = new Set(['denied', 'expired', 'consumed'])

export function localMcpOrigin(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('MCP 自动发现仅支持本机 HTTP/HTTPS Origin')
  return url.origin
}

// Public pairing routes do not accept browser-origin requests. Host/peer checks
// prevent remote exposure and DNS rebinding; these routes never approve access.
export function allowMcpAccessRequest(req, origin) {
  const expected = new URL(localMcpOrigin(origin))
  const remote = req.socket?.remoteAddress
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)
    && String(req.headers.host || '').toLowerCase() === expected.host.toLowerCase()
    && !req.headers.origin && !req.headers['sec-fetch-site']
}

// One shared MCP token remains authoritative. Only decide(), called from the
// authenticated GUI adapter, grants a one-time pickup; it never returns a token.
export function createMcpAccess({ origin, file, readToken, root, store, now = Date.now, ttlMs = 300000, maxPending = 8 }) {
  origin = localMcpOrigin(origin)
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isInteger(maxPending) || maxPending < 1) throw new Error('授权有效期和待处理容量必须是明确的正值')
  file = path.resolve(file)
  const instanceId = randomUUID()
  const descriptor = { maxPending: maxPending, maxRetained: 256, maxBodyBytes: 8192, version: 1, instanceId, pid: process.pid, mcpUrl: `${origin}/dsh-agentic-notes/mcp`, requestUrl: `${origin}${MCP_ACCESS_PATH}`, connectionUrl: `${origin}${MCP_CONNECTION_PATH}`, requestLifetimeMs: ttlMs }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = path.resolve(`${file}.${randomUUID()}.tmp`)
  if (path.dirname(temporary) !== path.dirname(file)) throw new Error('发现文件临时路径越界')
  try { fs.writeFileSync(temporary, JSON.stringify(descriptor, null, 2), { mode: 0o600 }); fs.renameSync(temporary, file) }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  const requests = new Map()
  let disposed = false
  const view = (r) => ({ requestId: r.id, status: r.status, code: r.code, expiresAt: r.expiresAt, mcpUrl: descriptor.mcpUrl, instanceId })
  const finish = (r, status, message) => {
    r.status = status
    try {
      const card = r.store.get(r.surfaceId)
      const state = ['succeeded', 'failed', 'cancelled'].includes(card.status) ? card.status : status === 'denied' ? 'cancelled' : 'failed'
      r.store.update(r.surfaceId, { state, title: 'MCP 授权申请已结束', body: message, actions: [], interaction: null, allowFreeText: false, size: 'small' })
    } catch { /* closed card stays closed */ }
  }
  const refresh = (r, tokenSnapshot) => {
    if (terminal.has(r.status)) return
    if (disposed || now() >= r.expiresAt || r.root !== root() || r.generation !== digest(tokenSnapshot === undefined ? readToken() : tokenSnapshot)) {
      finish(r, 'expired', '授权申请已失效；不会发放 Token，请重新申请。'); return
    }
    try {
      const s = r.store.get(r.surfaceId)
      if (r.status === 'pending' && (s.visibility === 'removed' || s.status === 'cancelled' || s.status === 'failed')) finish(r, 'denied', '授权申请已拒绝。')
    } catch { finish(r, 'denied', '授权卡片已失效。') }
  }
  const api = {
    descriptor: () => ({ ...descriptor }),
    request(input = {}) {
      if (disposed) throw new Error('授权入口已停止')
      if (Object.keys(input).some((k) => !['clientRequestId', 'pickupSecret', 'clientName', 'purpose'].includes(k))) throw new Error('授权申请包含不支持的字段')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(input.clientRequestId || '')) || !/^[0-9a-f]{64}$/i.test(String(input.pickupSecret || ''))) throw new Error('需要随机申请 ID 和 32 字节领取凭据')
      if (typeof input.clientName !== 'string' || (input.purpose !== undefined && typeof input.purpose !== 'string')) throw new Error('客户端名称和用途必须是文本')
      const name = String(input.clientName || '').trim()
      if (!name || name.length > 256 || /[\r\n\x00-\x1f]/.test(name)) throw new Error('客户端名称需为单行有效文本（最多 256 字符）')
      const tokenSnapshot = readToken()
      if (!root() || !tokenSnapshot) throw new Error('请先在随记选择笔记库并配置共享 Token')
      if (name.includes(tokenSnapshot) || String(input.purpose || '').includes(tokenSnapshot)) throw new Error('授权申请描述不能包含 MCP Token')
      const proof = digest(input.pickupSecret), old = requests.get(input.clientRequestId)
      if (old) { if (!equal(old.proof, proof)) throw new Error('领取凭据不匹配'); refresh(old); return view(old) }
      api.sweep()
      if (requests.size >= 256) throw Object.assign(new Error('授权请求记录繁忙，请稍后重试'), { statusCode: 429 })
      if ([...requests.values()].filter((r) => !terminal.has(r.status)).length >= maxPending) throw Object.assign(new Error('待处理授权申请过多，请稍后再试'), { statusCode: 429 })
      let code
      do { code = randomBytes(4).toString('hex').toUpperCase().replace(/^(.{4})(.{4})$/, '$1-$2') } while ([...requests.values()].some((entry) => entry.code === code))
      const r = { id: input.clientRequestId, proof, root: root(), store: store(), generation: digest(tokenSnapshot), status: 'pending', code, expiresAt: now() + ttlMs }
      const surface = r.store.create({ kind: 'mcp-access', source: 'authorization', state: 'waiting_confirmation', title: '允许外部 Agent 获取共享 Token？',
        body: `客户端名称（申请方自报）：${name}\n配对码：${r.code}\n用途（申请方自述，仅作说明）：${String(input.purpose || '连接随记 MCP')}\n当前笔记库：${r.root}\n\n允许后将返回设置页现有的共享 MCP Token，具有读写接口权限；允许该客户端在本机私密保存以便复用。所有持有者权限相同，切换笔记库后可访问当时选择的库；重新生成 Token 会让所有旧连接失效。此授权不替代具体写入确认。\n申请有效至：${new Date(r.expiresAt).toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）。请核对外部客户端的配对码。`,
        target: { accessRequestId: r.id, accessInstanceId: instanceId }, interaction: { id: r.id, kind: 'mcp-access' }, size: 'large', allowFreeText: false,
        actions: [{ id: 'allow-access', type: 'approve-mcp-access', label: '允许获取并保存', requestId: r.id }, { id: 'deny-access', type: 'deny-mcp-access', label: '拒绝', requestId: r.id }] })
      r.surfaceId = surface.id
      requests.set(r.id, r)
      return view(r)
    },
    decide(id, allowed) {
      const r = requests.get(id)
      if (!r) throw new Error('授权申请已失效，请重新申请')
      refresh(r)
      if (r.status !== 'pending') throw new Error('授权申请已失效或已处理')
      const card = r.store.get(r.surfaceId)
      if (card.status !== 'waiting_confirmation' || card.interaction?.id !== id) throw new Error('授权卡片已更新，请重新申请')
      if (!allowed) { finish(r, 'denied', '已拒绝获取共享 Token。'); return { ok: true } }
      r.store.update(r.surfaceId, { state: 'succeeded', title: '已允许获取共享 Token', body: '等待申请方领取。Token 不会出现在卡片、模型回复或日志中。', actions: [], interaction: null, allowFreeText: false, size: 'small' })
      r.status = 'approved'
      return { ok: true }
    },
    pickup({ requestId, pickupSecret, ...extra } = {}) {
      if (Object.keys(extra).length) throw new Error('领取请求包含不支持的字段')
      const r = requests.get(requestId)
      if (!r || !equal(r.proof, digest(pickupSecret || ''))) throw new Error('授权申请或领取凭据不匹配')
      const token = readToken()
      refresh(r, token)
      if (r.status !== 'approved') return view(r)
      r.status = 'consumed'
      try { r.store.update(r.surfaceId, { body: '共享 Token 已向申请方发放。客户端是否完成连接，以客户端回执为准；此授权不替代具体写入确认。' }) } catch { /* presentation failure cannot repeat credential delivery */ }
      return { ...view(r), status: 'approved', token }
    },
    sweep() { for (const [id, r] of requests) { refresh(r); if (terminal.has(r.status) && now() > r.expiresAt + ttlMs) requests.delete(id) } },
    dispose() {
      if (disposed) return
      disposed = true
      for (const r of requests.values()) refresh(r)
      requests.clear()
      try { if (JSON.parse(fs.readFileSync(file, 'utf8')).instanceId === instanceId) fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e }
    },
  }
  return api
}


export function registerMcpAccessRoutes(webServer, access) {
  const descriptor = access.descriptor()
  const origin = new URL(descriptor.mcpUrl).origin
  const send = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(JSON.stringify(data))
  }
  const handler = (connectionOnly) => async (req, res) => {
    if (!allowMcpAccessRequest(req, origin)) return send(res, 403, { error: '仅允许本机非浏览器客户端发起授权连接' })
    if (connectionOnly) {
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' })
      return send(res, 200, access.descriptor())
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
    if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: '需要 application/json' })
    try {
      const chunks = []; let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > descriptor.maxBodyBytes) throw Object.assign(new Error('授权请求体超过公开的 8192 字节上限'), { statusCode: 413 })
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('需要 JSON 对象')
      const { op, ...input } = body
      if (op === 'request') return send(res, 200, access.request(input))
      if (op === 'pickup') return send(res, 200, access.pickup(input))
      return send(res, 400, { error: '不支持的授权操作；此入口不能批准申请' })
    } catch (err) { if (!res.destroyed) send(res, err.statusCode || 400, { error: err instanceof SyntaxError ? '授权请求不是合法 JSON' : err.message }) }
  }
  const dispose = []
  try {
    dispose.push(webServer.register({ kind: 'exact', path: MCP_CONNECTION_PATH, auth: 'anonymous', handler: handler(true) }))
    dispose.push(webServer.register({ kind: 'exact', path: MCP_ACCESS_PATH, auth: 'anonymous', handler: handler(false) }))
  } catch (err) { for (const stop of dispose) stop(); throw err }
  return () => { for (const stop of dispose) stop() }
}
