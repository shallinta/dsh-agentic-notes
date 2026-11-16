import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dispatchForTest as dispatch, callHttpMcpTool, readManifest, applyAgentOperations, undoAgentRun, surfaceStore } from '../index.js'

const ctx = { get: () => undefined }
const imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII='
const body = (out) => JSON.parse(out.content[0].text)
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-mcp-settings-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await dispatch(ctx, 'pickRoot', { path: root })
  await dispatch(ctx, 'notebook.create', { name: 'Test', description: '测试', keywords: ['测试'] })
  return root
}

test('MCP sets, reads and clears the notebook cover used as wallpaper', async (t) => {
  const root = await fixture(t)
  const changed = body(await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', dataUrl: imageData, requestId: 'cover-once' }, ctx))
  assert.equal(changed.ok, true)
  const cover = readManifest(root).notebooks[0].cover
  assert.ok(cover.startsWith('.dsh-notebooks/covers/'))
  assert.equal(fs.readFileSync(path.join(root, cover)).compare(Buffer.from(imageData.split(',')[1], 'base64')), 0)
  const replayed = body(await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', dataUrl: imageData, requestId: 'cover-once' }, ctx))
  assert.equal(replayed.runId, changed.runId)
  assert.equal(readManifest(root).notebooks[0].cover, cover)
  const state = body(await callHttpMcpTool(root, 'get_appearance', {}, ctx))
  assert.equal(state.notebooks[0].image, cover)
  await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', clear: true }, ctx)
  assert.equal(readManifest(root).notebooks[0].cover, '')
})

test('MCP sets home and diary backgrounds and appearance changes can be undone', async (t) => {
  const root = await fixture(t)
  await callHttpMcpTool(root, 'set_appearance', { target: 'home', dataUrl: imageData }, ctx)
  assert.ok(readManifest(root).homeBackground)
  const result = body(await callHttpMcpTool(root, 'set_appearance', { target: 'diary', dataUrl: imageData }, ctx))
  assert.ok(readManifest(root).diaryCover)
  undoAgentRun(root, readManifest(root), result.runId)
  assert.equal(readManifest(root).diaryCover, '')
  assert.ok(readManifest(root).homeBackground)
})

test('MCP safely reads and updates ordinary settings without exposing credentials', async (t) => {
  const root = await fixture(t), file = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json')
  const config = JSON.parse(fs.readFileSync(file)); config.mcpToken = 'private-test-token'; config.privateUnknown = 'private-future-setting'
  fs.writeFileSync(file, JSON.stringify(config))
  const before = body(await callHttpMcpTool(root, 'get_settings', {}, ctx))
  assert.ok(!JSON.stringify(before).includes('private-test-token'))
  assert.ok(!JSON.stringify(before).includes('private-future-setting'))
  await callHttpMcpTool(root, 'update_settings', { set: { stickyTransparency: 42, surfaceRetentionSeconds: 90, calendar: 'single' } }, ctx)
  const after = body(await callHttpMcpTool(root, 'get_settings', {}, ctx))
  assert.equal(after.settings.stickyTransparency, 42)
  assert.equal(after.settings.surfaceRetentionSeconds, 90)
  assert.equal(after.settings.calendar, 'single')
  await assert.rejects(() => callHttpMcpTool(root, 'update_settings', { set: { mcpToken: 'hijack' } }, ctx))
  await assert.rejects(() => callHttpMcpTool(root, 'update_settings', { set: { root: '/elsewhere' } }, ctx))
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpToken, 'private-test-token')
})

test('appearance rejects traversal, remote URLs and metadata masquerading as images without writing assets', async (t) => {
  const root = await fixture(t)
  for (const imagePath of ['../outside.png', '/etc/passwd', 'https://example.com/a.png', '.dsh-notebooks/surface-queue.json']) {
    await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'home', imagePath }, ctx))
  }
  await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'missing', dataUrl: imageData }, ctx))
  assert.equal(readManifest(root).homeBackground, '')
})

test('a failed batch rolls back appearance metadata and newly created image files', async (t) => {
  const root = await fixture(t)
  const out = await applyAgentOperations(root, [{ op: 'setAppearance', target: 'diary', dataUrl: imageData }, { op: 'settingsUpdate', set: { mcpToken: 'blocked' } }], '测试回滚', null, true)
  assert.ok(out.errors.length)
  assert.equal(readManifest(root).diaryCover, '')
  const folder = path.join(root, '.dsh-notebooks', 'covers')
  assert.deepEqual(fs.existsSync(folder) ? fs.readdirSync(folder) : [], [])
})


test('settings-only undo preserves note contents and timestamps', async (t) => {
  const root = await fixture(t)
  const note = path.join(root, 'Test', 'unchanged.md')
  fs.writeFileSync(note, '# unchanged\n用户原文')
  const before = fs.statSync(note).mtimeMs
  const out = body(await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', dataUrl: imageData }, ctx))
  const snapshot = JSON.parse(fs.readFileSync(path.join(root, '.dsh-notebooks', 'agent-runs', out.runId, 'meta.json')))
  assert.equal(snapshot.metadataOnly, true)
  assert.deepEqual(snapshot.files, [])
  undoAgentRun(root, readManifest(root), out.runId)
  assert.equal(fs.readFileSync(note, 'utf8'), '# unchanged\n用户原文')
  assert.equal(fs.statSync(note).mtimeMs, before)
})


test('GUI and MCP share the same cover/background semantics', async (t) => {
  const root = await fixture(t)
  for (const [target, setOp, clearOp] of [['notebook', 'notebook.setCover', 'notebook.clearCover'], ['home', 'home.setBackground', 'home.clearBackground'], ['diary', 'diary.setCover', 'diary.clearCover']]) {
    await dispatch(ctx, setOp, { name: 'Test', dataUrl: imageData })
    const state = body(await callHttpMcpTool(root, 'get_appearance', {}, ctx))
    const actual = target === 'notebook' ? state.notebooks[0].image : state[target].image
    assert.ok(actual)
    await dispatch(ctx, clearOp, { name: 'Test' })
    const cleared = body(await callHttpMcpTool(root, 'get_appearance', {}, ctx))
    assert.equal(target === 'notebook' ? cleared.notebooks[0].image : cleared[target].image, '')
  }
})

test('appearance accepts safe library images but refuses stale values, invalid bytes and outward symlinks', async (t) => {
  const root = await fixture(t)
  fs.writeFileSync(path.join(root, 'Test', 'source.png'), Buffer.from(imageData.split(',')[1], 'base64'))
  await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', imagePath: 'Test/source.png', expectedPath: '' }, ctx)
  const current = readManifest(root).notebooks[0].cover
  await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', dataUrl: imageData, expectedPath: '' }, ctx), /外观已被修改/)
  assert.equal(readManifest(root).notebooks[0].cover, current)
  fs.writeFileSync(path.join(root, 'Test', 'not-image.png'), 'private text, not an image')
  await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'home', imagePath: 'Test/not-image.png' }, ctx), /图片/)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-outside-image-'))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  fs.writeFileSync(path.join(outside, 'valid.png'), Buffer.from(imageData.split(',')[1], 'base64'))
  fs.symlinkSync(outside, path.join(root, 'Test', 'outside'), 'dir')
  await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'home', imagePath: 'Test/outside/valid.png' }, ctx), /路径越界/)
  const destination = path.resolve(root, '.dsh-notebooks', 'backgrounds')
  assert.ok(destination.startsWith(path.resolve(root) + path.sep))
  if (fs.existsSync(destination)) { assert.deepEqual(fs.readdirSync(destination), []); fs.rmdirSync(destination) }
  fs.symlinkSync(outside, destination, 'dir')
  await assert.rejects(() => callHttpMcpTool(root, 'set_appearance', { target: 'home', dataUrl: imageData }, ctx), /保存目录越界/)
  assert.deepEqual(fs.readdirSync(outside), ['valid.png'])
})

test('newer GUI cover changes prevent an older MCP undo from overwriting them', async (t) => {
  const root = await fixture(t)
  const first = body(await callHttpMcpTool(root, 'set_appearance', { target: 'notebook', notebook: 'Test', dataUrl: imageData }, ctx))
  await dispatch(ctx, 'notebook.setCover', { name: 'Test', dataUrl: imageData })
  const current = readManifest(root).notebooks[0].cover
  assert.throws(() => undoAgentRun(root, readManifest(root), first.runId), /外观已被修改/)
  assert.equal(readManifest(root).notebooks[0].cover, current)
})


test('settings reject unsupported/nested credentials and malformed types before creating a running task', async (t) => {
  const root = await fixture(t), file = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json')
  const config = JSON.parse(fs.readFileSync(file)); config.model = { provider: 'test', model: 'fake', apiKey: 'nested-private-test' }; config.agentEngine = { password: 'structured-private-test' }
  fs.writeFileSync(file, JSON.stringify(config))
  const safe = body(await callHttpMcpTool(root, 'get_settings', {}, ctx))
  assert.ok(!JSON.stringify(safe).includes('nested-private-test'))
  assert.ok(!JSON.stringify(safe).includes('structured-private-test'))
  for (const set of [{ model: { provider: 'test', model: 'fake', apiKey: 'blocked' } }, { manualRules: 'blocked' }, { stickyTransparency: -1 }, { agentShadow: 'false' }, { toolResultMaxChars: -1 }]) {
    await assert.rejects(() => callHttpMcpTool(root, 'update_settings', { set }, ctx))
  }
  assert.ok(!surfaceStore(root).list().queue.some((s) => s.status === 'running'))
})
