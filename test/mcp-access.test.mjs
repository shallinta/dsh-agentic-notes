import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFileSurfaceStore } from '../surface-persistence.js'
import { createMcpAccess, allowMcpAccessRequest, localMcpOrigin } from '../mcp-access.js'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-access-'))
  let time = 1000, token = 'existing-shared-token', root = dir
  const store = createFileSurfaceStore({ root: dir, now: () => time })
  const file = path.join(dir, 'connection.json')
  const access = createMcpAccess({ origin: 'http://127.0.0.1:12345', file, readToken: () => token, root: () => root, store: () => store, now: () => time })
  t.after(() => { access.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { access, store, file, setTime: (n) => { time = n }, rotate: () => { token = 'rotated-shared-token' }, switchRoot: () => { root = dir + '-other' } }
}
const input = () => ({ clientRequestId: crypto.randomUUID(), pickupSecret: 'a'.repeat(64), clientName: 'Codex', purpose: '连接随记' })

test('discovery contains a real HTTP endpoint but no token or pickup secret', (t) => {
  const { access, file } = fixture(t)
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(d.mcpUrl, 'http://127.0.0.1:12345/dsh-agentic-notes/mcp')
  assert.equal(d.instanceId, access.descriptor().instanceId)
  assert.doesNotMatch(JSON.stringify(d), /existing-shared-token|pickupSecret/)
})
test('no token is returned before a trusted user decision; approval returns the same shared token once', (t) => {
  const { access, store } = fixture(t), request = input()
  const created = access.request(request)
  const pending = access.pickup({ requestId: created.requestId, pickupSecret: request.pickupSecret })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.token, undefined)
  const card = store.list().queue[0]
  assert.equal(card.status, 'waiting_confirmation')
  assert.doesNotMatch(JSON.stringify(card), /existing-shared-token|aaaaaaaaaaaaaaaa/)
  access.decide(created.requestId, true)
  const approved = access.pickup({ requestId: created.requestId, pickupSecret: request.pickupSecret })
  assert.equal(approved.token, 'existing-shared-token')
  assert.equal(access.pickup({ requestId: created.requestId, pickupSecret: request.pickupSecret }).status, 'consumed')
})
test('requesters cannot self-approve or claim another request', (t) => {
  const { access } = fixture(t), request = input()
  assert.throws(() => access.request({ ...request, approved: true }), /字段/)
  const made = access.request(request)
  assert.throws(() => access.pickup({ requestId: made.requestId, pickupSecret: 'b'.repeat(64) }), /领取凭据/)
})
test('denial, card cancellation, expiration, root switch and token rotation never issue credentials', (t) => {
  const f = fixture(t)
  let req = input(), made = f.access.request(req)
  f.access.decide(made.requestId, false)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).token, undefined)
  req = input(); made = f.access.request(req)
  f.store.close(f.store.list().queue[0].id)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).status, 'denied')
  req = input(); made = f.access.request(req)
  f.setTime(made.expiresAt + 1)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).status, 'expired')
  req = input(); made = f.access.request(req); f.rotate()
  assert.throws(() => f.access.decide(made.requestId, true), /失效/)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).token, undefined)
})
test('same request and proof are idempotent; another instance cannot delete current discovery', (t) => {
  const f = fixture(t), req = input()
  const a = f.access.request(req), b = f.access.request(req)
  assert.equal(a.requestId, b.requestId)
  assert.equal(f.store.list().queue.length, 1)
  const newer = { ...f.access.descriptor(), instanceId: 'new-instance' }
  fs.writeFileSync(f.file, JSON.stringify(newer))
  f.access.dispose()
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).instanceId, 'new-instance')
})


test('switching the notebook root before consent expires the request', (t) => {
  const f = fixture(t), req = input(), made = f.access.request(req)
  f.switchRoot()
  assert.throws(() => f.access.decide(made.requestId, true), /失效/)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).token, undefined)
})

test('closing an approved result card does not undo an already granted pickup', (t) => {
  const f = fixture(t), req = input(), made = f.access.request(req)
  f.access.decide(made.requestId, true)
  f.store.close(f.store.list().queue[0].id)
  assert.equal(f.access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret }).token, 'existing-shared-token')
})

test('descriptions containing the current shared secret are rejected before a card is persisted', (t) => {
  const f = fixture(t)
  assert.throws(() => f.access.request({ ...input(), purpose: 'existing-shared-token' }), /Token/)
  assert.equal(f.store.list().queue.length, 0)
})

test('pickup never releases a newly rotated token that was not the approved value', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-token-snapshot-'))
  let armed = false, reads = 0
  const store = createFileSurfaceStore({ root: dir })
  const access = createMcpAccess({ origin: 'http://127.0.0.1:12345', file: path.join(dir, 'connection.json'), root: () => dir, store: () => store,
    readToken: () => armed ? (++reads === 1 ? 'old-shared' : 'new-unapproved-shared') : 'old-shared' })
  t.after(() => { access.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  const req = input(), made = access.request(req)
  access.decide(made.requestId, true)
  armed = true
  const picked = access.pickup({ requestId: made.requestId, pickupSecret: req.pickupSecret })
  assert.notEqual(picked.token, 'new-unapproved-shared')
})


test('pairing admits only the exact local host and rejects browser origins or remote peers', () => {
  const request = { headers: { host: '127.0.0.1:12345' }, socket: { remoteAddress: '127.0.0.1' } }
  assert.equal(allowMcpAccessRequest(request, 'http://127.0.0.1:12345'), true)
  assert.equal(allowMcpAccessRequest({ ...request, headers: { ...request.headers, origin: 'null' } }, 'http://127.0.0.1:12345'), false)
  assert.equal(allowMcpAccessRequest({ ...request, headers: { ...request.headers, 'sec-fetch-site': 'same-origin' } }, 'http://127.0.0.1:12345'), false)
  assert.equal(allowMcpAccessRequest({ ...request, headers: { host: 'evil.test:12345' } }, 'http://127.0.0.1:12345'), false)
  assert.equal(allowMcpAccessRequest({ ...request, socket: { remoteAddress: '10.0.0.1' } }, 'http://127.0.0.1:12345'), false)
  assert.throws(() => localMcpOrigin('https://example.com'), /本机/)
  assert.throws(() => localMcpOrigin('dsh-app://app'), /本机/)
})

test('pending capacity rejects further requests explicitly rather than dropping approval cards', (t) => {
  const f = fixture(t)
  assert.equal(f.access.descriptor().maxPending, 8)
  for (let i = 0; i < 8; i++) f.access.request(input())
  assert.throws(() => f.access.request(input()), (error) => error.statusCode === 429)
  assert.equal(f.store.list().queue.length, 8)
})
