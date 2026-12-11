import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import vm from 'node:vm'
import { callHttpMcpTool, dispatchForTest as dispatch, surfaceStore } from '../index.js'
import { createSurfaceStore, emptySurfaceState } from '../surface-store.js'
import { surfaceTools } from '../surface-tools.js'
const ctx = { get: () => undefined }
const parsed = (result) => JSON.parse(result.content[0].text)
let count = 0
async function rootFor() {
  const root = path.join(process.env.DSH_HOME, `external-confirmation-${++count}`)
  await dispatch(ctx, 'pickRoot', { path: root })
  return root
}
const legacyQuestion = { title: '等待写入确认', body: '测试方案', state: 'waiting_user', options: [{ id: 'approve', label: '确认写入' }], allowFreeText: true }

test('external Surface schemas advertise progress and conversation confirmation, not local question controls', () => {
  for (const tool of surfaceTools.filter((tool) => ['create_surface','update_surface'].includes(tool.name))) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'options'), false)
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'allowFreeText'), false)
    assert.match(tool.description, /会话/)
  }
})
test('legacy external question requests become notification-only waiting cards', async () => {
  const root = await rootFor()
  const card = parsed(await callHttpMcpTool(root, 'create_surface', legacyQuestion, ctx))
  assert.equal(card.status, 'waiting_user')
  assert.equal(card.allowFreeText, false)
  assert.equal(card.interaction, null)
  assert.ok(!card.actions.some((action) => ['external-answer','reply','confirm'].includes(action.type)))
  assert.equal(card.confirmationLocation, 'conversation')
  await assert.rejects(() => dispatch(ctx, 'surface.action', { surfaceId: card.id, actionId: 'approve', attempt: card.attempt }), /失效|会话/)
})
test('external conversation confirmation can continue a write on the same waiting Surface', async () => {
  const root = await rootFor()
  const card = parsed(await callHttpMcpTool(root, 'create_surface', { title: '写入进度', body: '等待当前会话确认', state: 'waiting_user' }, ctx))
  // The external Agent has obtained the user's agreement in its own session;
  // this call models only the following write and does not fabricate a UI reply.
  const result = parsed(await callHttpMcpTool(root, 'create_note', { surfaceId: card.id, attempt: card.attempt, notebook: 'Test', title: '会话确认后的笔记', body: '仅隔离数据' }, ctx))
  assert.equal(result.ok, true)
  assert.equal(result.surfaceId, card.id)
  assert.equal(fs.readFileSync(path.join(root, 'Test', '会话确认后的笔记.md'), 'utf8').includes('仅隔离数据'), true)
})
test('existing persisted external question controls and replies are retired without changing internal approvals', () => {
  const db = emptySurfaceState(), store = createSurfaceStore({ transact: (fn) => fn(db) })
  const external = store.create({ source: 'mcp', kind: 'mcp', state: 'running' })
  Object.assign(db.surfaces[external.id], { interaction: { id: 'old-question', kind: 'external-answer' }, actions: [{ id: 'approve', type: 'external-answer', label: '确认写入' }], allowFreeText: true, draft: 'old draft', response: { optionId: 'approve' } })
  db.events[external.eventId].state = 'waiting_user'
  const native = store.create({ source: 'agent', kind: 'agent', state: 'waiting_confirmation', interaction: { id: 'native-question' }, actions: [{ id: 'confirm', type: 'confirm', label: '确认写入' }] })
  const access = store.create({ source: 'authorization', kind: 'mcp-access', state: 'waiting_confirmation', interaction: { id: 'access-question' }, actions: [{ id: 'allow', type: 'allow-mcp-access', label: '允许获取并保存' }] })
  const retired = store.get(external.id)
  assert.equal(retired.interaction, null); assert.equal(retired.response, null); assert.equal(retired.allowFreeText, false); assert.equal(retired.draft, '')
  assert.deepEqual(retired.actions, [])
  assert.equal(store.get(native.id).interaction.id, 'native-question')
  assert.equal(store.get(access.id).interaction.id, 'access-question')
  assert.throws(() => store.respond(external.id, { interactionId: 'old-question', optionId: 'approve' }), /会话/)
})
test('waiting external notifications can still be cancelled and block later writes', async () => {
  const root = await rootFor(), card = parsed(await callHttpMcpTool(root, 'create_surface', legacyQuestion, ctx))
  await dispatch(ctx, 'surface.close', { surfaceId: card.id, attempt: card.attempt })
  assert.equal(surfaceStore(root).get(card.id).status, 'cancelled')
  await assert.rejects(() => callHttpMcpTool(root, 'create_note', { surfaceId: card.id, attempt: card.attempt, notebook: 'Test', title: '不应写入', body: 'no' }, ctx), /结束|取消/)
  assert.equal(fs.existsSync(path.join(root, 'Test', '不应写入.md')), false)
  await dispatch(ctx, 'surface.close', { surfaceId: card.id, attempt: card.attempt })
  assert.equal(surfaceStore(root).get(card.id).visibility, 'removed')
  await assert.rejects(() => callHttpMcpTool(root, 'create_note', { surfaceId: card.id, attempt: card.attempt, notebook: 'Test', title: '删除卡片后也不应写入', body: 'no' }, ctx), /取消/)
})


test('actual SurfaceCard omits stale external choice/reply controls while preserving native and access buttons', () => {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const begin = source.indexOf('    function SurfaceCard('), end = source.indexOf('    class AppErrorBoundary', begin)
  const h = (tag, props, ...children) => ({ tag, props, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) })
  const Card = vm.runInNewContext(`(${source.slice(begin, end).trim()})`, { h, cls: (...values) => values.filter(Boolean).join(' '), useState: (value) => [value, () => {}], useRef: (value) => ({ current: value }), useEffect: () => {}, SurfaceSizeIcon: () => {} })
  const nodes = (tree) => typeof tree === 'object' ? [tree, ...(tree.children || []).flatMap(nodes)] : []
  const text = (tree) => typeof tree === 'string' ? tree : typeof tree === 'object' ? (tree.children || []).map(text).join('') : ''
  const base = { id: 'fixture', attempt: 1, title: '测试卡片', body: '测试', status: 'waiting_user', size: 'large', draft: 'old draft', allowFreeText: true, actions: [{ id: 'approve', type: 'external-answer', label: '确认写入' }, { id: 'reply', type: 'reply', label: '回复' }] }
  const external = Card({ surface: { ...base, source: 'mcp', event: { kind: 'mcp' } }, command: () => Promise.resolve(), onAction: () => Promise.resolve() })
  assert.equal(nodes(external).some((node) => node.tag === 'textarea'), false)
  assert.equal(nodes(external).filter((node) => node.tag === 'button').some((node) => ['确认写入','回复','发送'].includes(text(node))), false)
  assert.ok(text(external).includes('等待会话确认'))
  for (const source of ['agent', 'authorization']) {
    const own = Card({ surface: { ...base, source, event: { kind: source === 'authorization' ? 'mcp-access' : 'agent' }, actions: [{ id: 'confirm', type: 'confirm', label: '确认写入' }] }, command: () => Promise.resolve(), onAction: () => Promise.resolve() })
    assert.equal(nodes(own).filter((node) => node.tag === 'button').some((node) => text(node) === '确认写入'), true)
  }
})

test('Skill directs business confirmation to the current conversation and preserves connection consent', () => {
  const text = fs.readFileSync(new URL('../skills/suiji-note/SKILL.md', import.meta.url), 'utf8')
  assert.match(text, /业务提问、方案审阅与写入确认在发起任务的 Agent 会话中完成/)
  assert.match(text, /等待用户在当前会话针对本次方案明确同意/)
  assert.doesNotMatch(text, /读取.*get_surface.*真实用户回答/)
  assert.match(text, /必须等真实用户在 DSH 确认/)
})
