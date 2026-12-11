import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { apply, dispatchForTest as dispatch, surfaceStore } from '../index.js'

async function fixture(t, { failAccessRoute = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-access-http-'))
  const routes = new Map(), cleanup = []
  const server = http.createServer((req, res) => {
    const route = routes.get(new URL(req.url, 'http://localhost').pathname)
    if (!route) { res.statusCode = 404; res.end(); return }
    Promise.resolve(route(req, res)).catch(() => { res.statusCode = 500; res.end() })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const ctx = {
    webServer: { getOrigin: () => origin, register(route) { if (failAccessRoute && route.path === '/dsh-agentic-notes/access') throw new Error('mock registration failure'); assert.ok(!routes.has(route.path)); routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    get(name) { return name === 'connection' ? { requestRejection: (req) => req.headers['x-test-owner'] === 'yes' ? undefined : 401 } : undefined },
  }
  await dispatch(ctx, 'pickRoot', { path: root })
  await dispatch(ctx, 'settings.save', { autoArchive: false })
  const configFile = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')); config.mcpToken = 'isolated-test-shared-token'
  fs.writeFileSync(configFile, JSON.stringify(config))
  apply(ctx)
  t.after(async () => {
    for (const stop of cleanup.reverse()) stop()
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })
  async function post(url, body, headers = {}) {
    const response = await fetch(origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const text = await response.text()
    return { response, data: text ? JSON.parse(text) : null }
  }
  const privateCall = (op, args, headers = { 'x-test-owner': 'yes' }) => post('/dsh-agentic-notes/api', { op, args }, headers)
  return { root, origin, configFile, privateCall, post, routes }
}
const request = () => ({ clientRequestId: randomUUID(), pickupSecret: randomBytes(32).toString('hex'), clientName: 'Codex test', purpose: 'isolated test' })

test('real Host routes require authenticated GUI approval before shared-token pickup', async (t) => {
  const f = await fixture(t), input = request()
  const state = await f.privateCall('state', {})
  assert.equal(state.data.data.settings.mcpUrl, f.origin + '/dsh-agentic-notes/mcp')
  assert.doesNotMatch(state.data.data.settings.mcpUrl, /dsh-app:/)
  const { response, data: made } = await f.post('/dsh-agentic-notes/access', { op: 'request', ...input })
  assert.equal(response.status, 200)
  const proof = { requestId: made.requestId, pickupSecret: input.pickupSecret }
  const pending = await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })
  assert.equal(pending.data.status, 'pending'); assert.equal(pending.data.token, undefined)
  assert.equal(pending.response.headers.get('cache-control'), 'no-store')
  const card = surfaceStore(f.root).list().queue.find((s) => s.target.accessRequestId === made.requestId)
  const args = { surfaceId: card.id, actionId: 'allow-access', interactionId: card.interaction.id, attempt: card.attempt }
  const denied = await f.privateCall('surface.action', args, { Authorization: 'Bearer isolated-test-shared-token' })
  assert.equal(denied.response.status, 401)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'approve', ...proof })).response.status, 400)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'request', ...request(), approved: true })).response.status, 400)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof }, { Origin: 'https://evil.example' })).response.status, 403)
  const allowed = await f.privateCall('surface.action', args)
  assert.equal(allowed.data.ok, true)
  assert.doesNotMatch(JSON.stringify(allowed.data), /isolated-test-shared-token/)
  const picked = await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })
  assert.equal(picked.data.token, 'isolated-test-shared-token')
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })).data.status, 'consumed')
  const discovery = fs.readFileSync(path.join(process.env.DSH_HOME, 'agentic-notes', 'connection.json'), 'utf8')
  const surfaces = fs.readFileSync(path.join(f.root, '.dsh-notebooks', 'surface-queue.json'), 'utf8')
  assert.doesNotMatch(discovery + surfaces, /isolated-test-shared-token/)
  assert.ok(!surfaces.includes(input.pickupSecret))
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).mcpToken, 'isolated-test-shared-token')
})

async function connector(operation, client, payload) {
  const script = new URL('../skills/suiji-note/scripts/connect.py', import.meta.url)
  const child = spawn('python3', [script.pathname, operation, '--client', client], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', HTTP_PROXY: 'http://invalid.example:9999' } })
  let stdout = '', stderr = ''
  child.stdout.on('data', (c) => { stdout += c }); child.stderr.on('data', (c) => { stderr += c })
  child.stdin.end(payload ? JSON.stringify(payload) : '')
  const [code] = await once(child, 'close')
  assert.ok(!stdout.includes('isolated-test-shared-token') && !stderr.includes('isolated-test-shared-token'))
  return { code, data: JSON.parse(stdout), stderr }
}

test('shipped connector waits for real consent, privately caches the shared token, and reuses it', async (t) => {
  const f = await fixture(t)
  const first = await connector('connect', 'Codex connector test')
  assert.equal(first.code, 3); assert.equal(first.data.status, 'pending')
  const card = surfaceStore(f.root).list().queue.find((s) => s.target.accessRequestId === first.data.requestId)
  assert.ok(card.body.includes(first.data.code))
  const approved = await f.privateCall('surface.action', { surfaceId: card.id, actionId: 'allow-access', interactionId: card.interaction.id, attempt: card.attempt })
  assert.equal(approved.data.ok, true)
  const second = await connector('connect', 'Codex connector test')
  assert.equal(second.code, 0); assert.equal(second.data.status, 'connected')
  assert.equal((await connector('connect', 'Codex connector test')).data.status, 'connected')
  assert.equal(surfaceStore(f.root).list().queue.filter((s) => s.event?.kind === 'mcp-access').length, 1)
  const list = await connector('call', 'Codex connector test', { method: 'tools/list' })
  assert.equal(list.code, 0); assert.ok(list.data.result.tools.some((tool) => tool.name === 'read_note'))
  const wrong = await connector('call', 'Codex connector test', { method: 'unknown.method' })
  assert.equal(wrong.code, 1); assert.match(wrong.data.error.message, /未知方法/)
  const files = fs.readdirSync(path.join(process.env.DSH_HOME, 'agentic-notes', 'clients')).filter((f) => !f.endsWith('.pending.json'))
  const cache = path.join(process.env.DSH_HOME, 'agentic-notes', 'clients', files[0])
  assert.equal(JSON.parse(fs.readFileSync(cache)).token, 'isolated-test-shared-token')
  if (process.platform !== 'win32') assert.equal(fs.statSync(cache).mode & 0o777, 0o600)
})


test('stale-instance GUI cards cannot approve a current request and are cancelled on reopen', async (t) => {
  const f = await fixture(t), input = request()
  const made = (await f.post('/dsh-agentic-notes/access', { op: 'request', ...input })).data
  const stale = surfaceStore(f.root).create({ kind: 'mcp-access', source: 'authorization', state: 'waiting_confirmation', title: 'old host request',
    target: { accessRequestId: made.requestId, accessInstanceId: 'old-instance' }, interaction: { id: made.requestId, kind: 'mcp-access' },
    actions: [{ id: 'allow-access', type: 'approve-mcp-access', requestId: made.requestId, label: '允许' }] })
  const action = await f.privateCall('surface.action', { surfaceId: stale.id, actionId: 'allow-access', interactionId: stale.interaction.id, attempt: stale.attempt })
  assert.equal(action.data.ok, false)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', requestId: made.requestId, pickupSecret: input.pickupSecret })).data.status, 'pending')
  const previousHome = process.env.HOME
  process.env.HOME = f.root
  try { await f.privateCall('surface.open', {}) } finally { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome }
  assert.equal(surfaceStore(f.root).get(stale.id).status, 'cancelled')
})

test('shared-token regeneration invalidates an approved pickup before credentials are returned', async (t) => {
  const f = await fixture(t), input = request()
  const made = (await f.post('/dsh-agentic-notes/access', { op: 'request', ...input })).data
  const card = surfaceStore(f.root).list().queue.find((s) => s.target.accessRequestId === made.requestId)
  await f.privateCall('surface.action', { surfaceId: card.id, actionId: 'allow-access', interactionId: card.interaction.id, attempt: card.attempt })
  const changed = await f.privateCall('mcp.token.regenerate', {})
  assert.equal(changed.data.ok, true)
  const picked = await f.post('/dsh-agentic-notes/access', { op: 'pickup', requestId: made.requestId, pickupSecret: input.pickupSecret })
  assert.equal(picked.data.status, 'expired'); assert.equal(picked.data.token, undefined)
})

test('connector uses newly discovered ports with its existing cache and requests new consent after rotation', async (t) => {
  const f = await fixture(t), client = 'Codex port test'
  const started = await connector('connect', client)
  const card = surfaceStore(f.root).list().queue.find((s) => s.target.accessRequestId === started.data.requestId)
  await f.privateCall('surface.action', { surfaceId: card.id, actionId: 'allow-access', interactionId: card.interaction.id, attempt: card.attempt })
  assert.equal((await connector('connect', client)).data.status, 'connected')
  const second = await fixture(t)
  assert.notEqual(second.origin, f.origin)
  const reused = await connector('connect', client)
  assert.equal(reused.data.status, 'connected'); assert.equal(reused.data.mcpUrl, second.origin + '/dsh-agentic-notes/mcp')
  assert.equal(surfaceStore(second.root).list().queue.filter((s) => s.event?.kind === 'mcp-access').length, 0)
  await second.privateCall('mcp.token.regenerate', {})
  const rotated = await connector('connect', client)
  assert.equal(rotated.data.status, 'pending'); assert.equal(rotated.code, 3)
})


test('connector refuses redirects before a cached credential can leave its intended endpoint', async (t) => {
  const f = await fixture(t), client = 'Codex redirect test'
  const folder = path.join(process.env.DSH_HOME, 'agentic-notes', 'clients')
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const name = createHash('sha256').update(client).digest('hex') + '.json'
  fs.writeFileSync(path.join(folder, name), JSON.stringify({ version: 1, client, token: 'isolated-test-shared-token' }), { mode: 0o600 })
  let contacts = 0
  const target = http.createServer((req, res) => { contacts++; res.end('{}') })
  target.listen(0, '127.0.0.1'); await once(target, 'listening')
  t.after(async () => { target.closeAllConnections(); await new Promise((resolve) => target.close(resolve)) })
  f.routes.set('/dsh-agentic-notes/access/connection', (req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/mcp` }); res.end() })
  const result = await connector('connect', client)
  assert.equal(result.code, 1); assert.match(result.data.message, /重定向/)
  assert.equal(contacts, 0)
})

test('connector refuses stale discovery instance metadata without making an authenticated MCP call', async (t) => {
  const f = await fixture(t)
  const file = path.join(process.env.DSH_HOME, 'agentic-notes', 'connection.json')
  const d = JSON.parse(fs.readFileSync(file, 'utf8')); d.instanceId = randomUUID(); fs.writeFileSync(file, JSON.stringify(d))
  let mcpCalls = 0
  f.routes.set('/dsh-agentic-notes/mcp', (req, res) => { mcpCalls++; res.end('{}') })
  const result = await connector('connect', 'Codex stale test')
  assert.equal(result.code, 1); assert.match(result.data.message, /实例不匹配/)
  assert.equal(mcpCalls, 0)
})


test('connector denial never creates a credential cache', async (t) => {
  const f = await fixture(t), client = 'Codex denied test'
  const pending = await connector('connect', client)
  const card = surfaceStore(f.root).list().queue.find((s) => s.target.accessRequestId === pending.data.requestId)
  await f.privateCall('surface.action', { surfaceId: card.id, actionId: 'deny-access', interactionId: card.interaction.id, attempt: card.attempt })
  const denied = await connector('connect', client)
  assert.equal(denied.code, 3); assert.equal(denied.data.status, 'denied')
  const cache = path.join(process.env.DSH_HOME, 'agentic-notes', 'clients', createHash('sha256').update(client).digest('hex') + '.json')
  assert.equal(fs.existsSync(cache), false)
})

test('failed pairing-route registration removes its discovery and partial routes without breaking the existing MCP', async (t) => {
  const f = await fixture(t, { failAccessRoute: true })
  const state = await f.privateCall('state', {})
  assert.equal(state.data.ok, true)
  assert.equal(state.data.data.settings.mcpUrl, '')
  assert.match(state.data.data.settings.mcpConnectionError, /mock registration failure/)
  assert.equal(fs.existsSync(path.join(process.env.DSH_HOME, 'agentic-notes', 'connection.json')), false)
  assert.equal(f.routes.has('/dsh-agentic-notes/access/connection'), false)
  const initialized = await f.post('/dsh-agentic-notes/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }, { Authorization: 'Bearer isolated-test-shared-token' })
  assert.equal(initialized.data.result.serverInfo.name, 'suiji')
})


test('HTTP MCP advertises and executes the appearance/settings tools without owner credentials', async (t) => {
  const f = await fixture(t), headers = { Authorization: 'Bearer isolated-test-shared-token' }
  const rpc = async (method, params) => (await f.post('/dsh-agentic-notes/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers)).data
  const list = await rpc('tools/list', {})
  for (const name of ['get_settings', 'update_settings', 'get_appearance', 'set_appearance']) assert.ok(list.result.tools.some((tool) => tool.name === name))
  const update = list.result.tools.find((tool) => tool.name === 'update_settings')
  assert.equal(update.inputSchema.properties.set.additionalProperties, false)
  assert.equal(update.inputSchema.properties.set.properties.mcpToken, undefined)
  const result = await rpc('tools/call', { name: 'set_appearance', arguments: { target: 'home', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII=' } })
  assert.equal(JSON.parse(result.result.content[0].text).ok, true)
  const appearance = await rpc('tools/call', { name: 'get_appearance', arguments: {} })
  assert.ok(JSON.parse(appearance.result.content[0].text).home.image)
  const safe = await rpc('tools/call', { name: 'get_settings', arguments: {} })
  assert.ok(!JSON.stringify(safe).includes('isolated-test-shared-token'))
  const blocked = await rpc('tools/call', { name: 'update_settings', arguments: { set: { mcpToken: 'blocked' } } })
  assert.ok(blocked.error)
})


test('HTTP MCP exposes notebook lifecycle, records, undo, and structured reminder controls', async (t) => {
  const f = await fixture(t), headers = { Authorization: 'Bearer isolated-test-shared-token' }
  const rpc = async (method, params) => (await f.post('/dsh-agentic-notes/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers)).data
  const tools = (await rpc('tools/list', {})).result.tools
  for (const name of ['create_notebook', 'preview_notebook_delete', 'delete_notebook', 'list_trashed_notebooks', 'restore_notebook', 'list_operations', 'get_operation', 'undo_operation', 'list_reminders', 'set_reminder', 'control_reminder']) assert.ok(tools.some((tool) => tool.name === name), name)
  const call = async (name, args = {}) => {
    const response = await rpc('tools/call', { name, arguments: args })
    assert.equal(response.error, undefined, JSON.stringify(response.error))
    return JSON.parse(response.result.content[0].text)
  }
  await call('create_notebook', { name: 'HTTP lifecycle', description: '完整路径' })
  await call('create_note', { notebook: 'HTTP lifecycle', title: 'one', body: '正文' })
  const preview = await call('preview_notebook_delete', { notebook: 'HTTP lifecycle' })
  assert.equal(preview.noteCount, 1)
  await call('delete_notebook', { notebook: 'HTTP lifecycle', expectedRevision: preview.revision, confirmed: true })
  const [trash] = await call('list_trashed_notebooks')
  const restored = await call('restore_notebook', { trashId: trash.trashId, expectedRevision: trash.revision, confirmed: true })
  const operation = await call('get_operation', { id: restored.runId })
  assert.equal(operation.canUndo, true)
  await call('undo_operation', { id: restored.runId, expectedRevision: operation.revision, confirmed: true })
  assert.equal((await call('get_operation', { id: restored.runId })).status, 'undone')
  assert.ok((await call('list_operations')).some((entry) => entry.id === restored.runId))
  await call('todo_add', { text: 'HTTP 提醒测试' })
  const todo = await call('read_todo'), id = todo.items[0].id
  let reminders = await call('list_reminders')
  await call('set_reminder', { id, schedule: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString() }, expectedRevision: reminders.revision })
  reminders = await call('list_reminders')
  assert.equal(reminders.reminders[0].active, true)
  await call('control_reminder', { id, action: 'stop', expectedRevision: reminders.revision })
  assert.equal((await call('read_todo')).items[0].done, false)
})


test('HTTP external task confirmations stay in the calling conversation and only show progress locally', async (t) => {
  const f = await fixture(t), headers = { Authorization: 'Bearer isolated-test-shared-token' }
  const rpc = async (method, params) => (await f.post('/dsh-agentic-notes/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers)).data
  const schema = (await rpc('tools/list', {})).result.tools.find((tool) => tool.name === 'create_surface')
  assert.equal(Object.hasOwn(schema.inputSchema.properties, 'options'), false)
  assert.equal(Object.hasOwn(schema.inputSchema.properties, 'allowFreeText'), false)
  const made = await rpc('tools/call', { name: 'create_surface', arguments: { title: 'HTTP 会话确认', body: '等待当前会话确认', state: 'waiting_user', options: [{ id: 'approve', label: '确认写入' }], allowFreeText: true } })
  assert.equal(made.error, undefined)
  const card = JSON.parse(made.result.content[0].text)
  assert.equal(made.result.structuredContent.confirmationLocation, 'conversation')
  assert.equal(card.interaction, null); assert.equal(card.allowFreeText, false)
  assert.ok(!card.actions.some((action) => action.id === 'approve'))
  const staleAction = await f.privateCall('surface.action', { surfaceId: card.id, actionId: 'approve', attempt: card.attempt })
  assert.equal(staleAction.data.ok, false)
  assert.match(staleAction.data.error, /失效|会话/)
  const written = await rpc('tools/call', { name: 'create_note', arguments: { surfaceId: card.id, attempt: card.attempt, notebook: 'HTTP', title: '外部会话确认后写入', body: '隔离数据' } })
  assert.equal(written.error, undefined)
  assert.equal(JSON.parse(written.result.content[0].text).ok, true)
})
