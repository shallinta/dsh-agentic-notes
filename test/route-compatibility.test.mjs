import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { randomUUID, randomBytes } from 'node:crypto'
import { ownerRequestRejection } from '../route-admission.js'
import { apply, dispatchForTest as dispatch, surfaceStore } from '../index.js'

// Two concrete carrier Adapters: legacy ignores route.auth and passes no Peer;
// current defaults to required admission and passes its already admitted Peer.
async function fixture(t, { mode = 'current', connection: supplied, passPeer = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-route-compat-'))
  const routes = new Map(), cleanup = []
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const connection = supplied || (mode === 'legacy'
    ? { requestRejection: (req) => req.headers['x-test-owner'] === 'yes' ? undefined : 401 }
    : { admit: (req) => req.headers['x-test-owner'] === 'yes' ? { peer: owner } : { rejection: 401 } })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(pathname) || [...routes.values()].filter((r) => r.kind === 'prefix' && pathname.startsWith(r.path)).sort((a,b) => b.path.length-a.path.length)[0]
    if (!route) { res.statusCode = 404; res.end(); return }
    const authorized = req.headers['x-test-owner'] === 'yes'
    if (mode === 'current' && (route.auth || 'required') === 'required' && !authorized) { res.statusCode = 401; res.end(); return }
    const peer = mode === 'current' && passPeer && authorized ? owner : undefined
    Promise.resolve(route.handler(req, res, peer)).catch(() => { res.statusCode = 500; res.end() })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const ctx = {
    webServer: { getOrigin: () => origin, register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    get: (key) => key === 'connection' ? connection : undefined,
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
  }
  await dispatch(ctx, 'pickRoot', { path: root })
  const config = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json')
  const data = JSON.parse(fs.readFileSync(config)); data.mcpToken = 'isolated-route-test-token'; fs.writeFileSync(config, JSON.stringify(data))
  apply(ctx)
  t.after(async () => {
    for (const stop of cleanup.reverse()) stop()
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve))
    assert.ok(path.basename(root).startsWith('suiji-route-compat-') && path.dirname(root) === os.tmpdir())
    fs.rmSync(root, { recursive: true, force: true })
  })
  const call = (url, options = {}) => fetch(origin + url, options)
  const api = (headers = {}) => call('/dsh-agentic-notes/api', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ op: 'state' }) })
  const post = async (url, body, headers = {}) => {
    const response = await fetch(origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, data: text ? JSON.parse(text) : null }
  }
  const privateCall = (op, args = {}, headers = { 'x-test-owner': 'yes' }) => post('/dsh-agentic-notes/api', { op, args }, headers)
  return { root, routes, api, call, owner, post, privateCall }
}

test('current carrier owner Peer loads notes without a removed requestRejection method or duplicate admission', async (t) => {
  const f = await fixture(t, { connection: { admit() { throw new Error('carrier already admitted this Peer') } } })
  const response = await f.api({ 'x-test-owner': 'yes' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).ok, true)
})
test('admit-only carriers without a supplied Peer and legacy requestRejection both retain loading', async (t) => {
  for (const options of [{ passPeer: false }, { mode: 'legacy' }]) {
    const f = await fixture(t, options)
    assert.equal((await f.api({ 'x-test-owner': 'yes' })).status, 200)
    assert.equal((await f.api()).status, 401)
  }
})
test('a current admission refusal never downgrades to a permissive legacy method', async (t) => {
  const f = await fixture(t, { mode: 'legacy', connection: { admit: () => ({ rejection: 403 }), requestRejection: () => undefined } })
  assert.equal((await f.api({ 'x-test-owner': 'yes' })).status, 403)
})
test('route authentication is explicit and public MCP still requires its own shared Token', async (t) => {
  const f = await fixture(t)
  for (const url of ['/dsh-agentic-notes/api', '/dsh-agentic-notes/img', '/dsh-agentic-notes/sound', '/dsh-agentic-notes/asset']) assert.equal(f.routes.get(url)?.auth, 'required', url)
  for (const url of ['/dsh-agentic-notes/mcp', '/dsh-agentic-notes/access', '/dsh-agentic-notes/access/connection']) assert.equal(f.routes.get(url)?.auth, 'anonymous', url)
  const publicInfo = await f.call('/dsh-agentic-notes/access/connection')
  assert.equal(publicInfo.status, 200)
  assert.ok(!JSON.stringify(await publicInfo.json()).includes('isolated-route-test-token'))
  assert.equal((await f.api()).status, 401)
  const rpc = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) }
  assert.equal((await f.call('/dsh-agentic-notes/mcp', rpc)).status, 401)
  assert.equal((await f.call('/dsh-agentic-notes/mcp', { ...rpc, headers: { ...rpc.headers, Authorization: 'Bearer wrong' } })).status, 401)
  const allowed = await f.call('/dsh-agentic-notes/mcp', { ...rpc, headers: { ...rpc.headers, Authorization: 'Bearer isolated-route-test-token' } })
  assert.equal(allowed.status, 200)
  assert.equal((await allowed.json()).result.serverInfo.name, 'suiji')
  assert.equal((await f.call('/dsh-agentic-notes/access/connection', { headers: { Origin: 'http://127.0.0.1' } })).status, 403)
})


test('non-owner, malformed and aborted carrier Peers never fall back to a legacy allowance', () => {
  let calls = 0
  const ctx = { get: () => ({ requestRejection() { calls++; return undefined } }) }
  for (const peer of [{ principal: { kind: 'reader' } }, { principal: { kind: 'service' } }, {}]) assert.equal(ownerRequestRejection(ctx, {}, peer), 403)
  assert.equal(ownerRequestRejection(ctx, {}, null), 503)
  assert.equal(ownerRequestRejection(ctx, {}, { principal: { kind: 'owner' }, signal: { aborted: true } }), 401)
  assert.equal(calls, 0)
})
test('missing, throwing and malformed admission fails closed without downgrading', () => {
  assert.equal(ownerRequestRejection({ get: () => undefined }, {}), 503)
  assert.equal(ownerRequestRejection({ get() { throw new Error('private detail') } }, {}), 503)
  for (const result of [undefined, null, false, {}, { peer: null }, { rejection: 200 }, { rejection: false }]) {
    let legacy = 0
    const ctx = { get: () => ({ admit: () => result, requestRejection() { legacy++; return undefined } }) }
    assert.equal(ownerRequestRejection(ctx, {}), 503)
    assert.equal(legacy, 0)
  }
  for (const status of [401,403,503]) assert.equal(ownerRequestRejection({ get: () => ({ admit: () => ({ rejection: status }) }) }, {}), status)
  assert.equal(ownerRequestRejection({ get: () => ({ admit() { throw new Error('failure') }, requestRejection: () => undefined }) }, {}), 503)
})
test('legacy rejection and allowance remain supported without requiring a Peer', () => {
  for (const status of [undefined, null, false]) assert.equal(ownerRequestRejection({ get: () => ({ requestRejection: () => status }) }, {}), undefined)
  for (const status of [401,403,503]) assert.equal(ownerRequestRejection({ get: () => ({ requestRejection: () => status }) }, {}), status)
  assert.equal(ownerRequestRejection({ get: () => ({ requestRejection() { throw new Error('failure') } }) }, {}), 503)
})
test('all private data routes reject a non-owner Peer even when the legacy checker would allow it', async (t) => {
  const f = await fixture(t)
  for (const url of ['/dsh-agentic-notes/api','/dsh-agentic-notes/img','/dsh-agentic-notes/sound','/dsh-agentic-notes/asset']) {
    let status = 200, ended = false
    const res = { set statusCode(value) { status = value }, get statusCode() { return status }, end() { ended = true } }
    await f.routes.get(url).handler({ headers: {}, url, method: 'GET' }, res, { principal: { kind: 'reader' } })
    assert.equal(status, 403, url); assert.equal(ended, true)
  }
})
test('current-carrier pairing still requires owner approval and single-use pickup proof', async (t) => {
  const f = await fixture(t)
  const input = { clientRequestId: randomUUID(), pickupSecret: randomBytes(32).toString('hex'), clientName: 'Current carrier test', purpose: 'isolated compatibility regression' }
  const made = await f.post('/dsh-agentic-notes/access', { op: 'request', ...input })
  assert.equal(made.status, 200)
  const proof = { requestId: made.data.requestId, pickupSecret: input.pickupSecret }
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })).data.status, 'pending')
  const card = surfaceStore(f.root).list().queue.find((entry) => entry.target.accessRequestId === proof.requestId)
  const action = { surfaceId: card.id, interactionId: card.interaction.id, actionId: 'allow-access', attempt: card.attempt }
  assert.equal((await f.privateCall('surface.action', action, { Authorization: 'Bearer isolated-route-test-token' })).status, 401)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'approve', ...proof })).status, 400)
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })).data.token, undefined)
  assert.equal((await f.privateCall('surface.action', action)).data.ok, true)
  const picked = await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })
  assert.equal(picked.data.token, 'isolated-route-test-token')
  assert.equal((await f.post('/dsh-agentic-notes/access', { op: 'pickup', ...proof })).data.status, 'consumed')
  const state = await f.privateCall('state')
  assert.equal(state.data.ok, true)
})
