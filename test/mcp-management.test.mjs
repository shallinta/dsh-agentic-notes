import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { trashDeletedAt } from '../notebook-trash.js'
import { callHttpMcpTool, dispatchForTest as dispatch, readManifest, undoAgentRun, applyAgentOperations } from '../index.js'
const ctx = { get: () => undefined }
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suiji-mcp-management-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await dispatch(ctx, 'pickRoot', { path: root })
  return root
}
const parsed = (result) => JSON.parse(result.content[0].text)

test('create_notebook creates a genuinely empty book with metadata and replays once', async (t) => {
  const root = await fixture(t), args = { name: 'Empty', description: '空本', keywords: ['test'], agentRules: '先整理再写入', private: true, requestId: 'empty-once' }
  const first = parsed(await callHttpMcpTool(root, 'create_notebook', args, ctx))
  assert.equal(first.ok, true)
  const book = readManifest(root).notebooks.find((b) => b.name === 'Empty')
  assert.equal(book.description, '空本'); assert.equal(book.private, true); assert.equal(book.manualRules, '')
  assert.deepEqual(fs.readdirSync(path.join(root, 'Empty')), [])
  const replay = parsed(await callHttpMcpTool(root, 'create_notebook', args, ctx))
  assert.equal(replay.runId, first.runId)
  assert.equal(readManifest(root).notebooks.filter((b) => b.name === 'Empty').length, 1)
})
test('empty-book creation does not overwrite an existing book or accept manualRules', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Existing', description: '原描述', manualRules: '人工规则' })
  await assert.rejects(() => callHttpMcpTool(root, 'create_notebook', { name: 'Existing', description: '覆盖' }, ctx))
  await assert.rejects(() => callHttpMcpTool(root, 'create_notebook', { name: 'Other', manualRules: '不允许' }, ctx))
  assert.equal(readManifest(root).notebooks[0].manualRules, '人工规则')
  for (const name of ['../escape', '日记', '.dsh-notebooks', '便笺']) await assert.rejects(() => callHttpMcpTool(root, 'create_notebook', { name }, ctx))
})
test('undo and failed-batch rollback remove an empty created directory without placeholders', async (t) => {
  const root = await fixture(t)
  const made = parsed(await callHttpMcpTool(root, 'create_notebook', { name: 'Undo empty' }, ctx))
  undoAgentRun(root, readManifest(root), made.runId)
  assert.equal(fs.existsSync(path.join(root, 'Undo empty')), false)
  assert.equal(readManifest(root).notebooks.some((b) => b.name === 'Undo empty'), false)
  const failed = await applyAgentOperations(root, [{ op: 'createNotebook', name: 'Rollback empty' }, { op: 'settingsUpdate', set: { mcpToken: 'blocked' } }], '测试', null, true)
  assert.ok(failed.errors.length)
  assert.equal(fs.existsSync(path.join(root, 'Rollback empty')), false)
})


test('notebook deletion moves all files to trash and restores original identity, rules and order', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Project', description: '原描述', keywords: ['keep'], agentRules: '自动规则', manualRules: '人工文本', private: true })
  fs.writeFileSync(path.join(root, 'Project', 'note.md'), '# 原文')
  fs.writeFileSync(path.join(root, 'Project', 'photo.bin'), Buffer.from([0,1,2,255]))
  const original = readManifest(root).notebooks.find((b) => b.name === 'Project')
  const preview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Project' }, ctx))
  assert.equal(preview.fileCount, 2)
  const args = { notebook: 'Project', expectedRevision: preview.revision, confirmed: true, requestId: 'delete-once' }
  const deleted = parsed(await callHttpMcpTool(root, 'delete_notebook', args, ctx))
  assert.equal(deleted.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'Project')), false)
  assert.equal((parsed(await callHttpMcpTool(root, 'delete_notebook', args, ctx))).runId, deleted.runId)
  const trash = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  assert.equal(trash.length, 1); assert.equal(trash[0].notebook.manualRules, '人工文本')
  await callHttpMcpTool(root, 'restore_notebook', { trashId: trash[0].trashId, expectedRevision: trash[0].revision, confirmed: true }, ctx)
  assert.deepEqual(readManifest(root).notebooks.find((b) => b.name === 'Project'), original)
  assert.equal(fs.readFileSync(path.join(root, 'Project', 'note.md'), 'utf8'), '# 原文')
  assert.deepEqual(fs.readFileSync(path.join(root, 'Project', 'photo.bin')), Buffer.from([0,1,2,255]))
})

test('delete preview rejects concurrent content changes and restore does not overwrite an existing target', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Conflict' })
  const preview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Conflict' }, ctx))
  fs.writeFileSync(path.join(root, 'Conflict', 'new.md'), 'new')
  await assert.rejects(() => callHttpMcpTool(root, 'delete_notebook', { notebook: 'Conflict', expectedRevision: preview.revision, confirmed: true }, ctx), /改变/)
  const fresh = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Conflict' }, ctx))
  await callHttpMcpTool(root, 'delete_notebook', { notebook: 'Conflict', expectedRevision: fresh.revision, confirmed: true }, ctx)
  const [trash] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  await dispatch(ctx, 'notebook.create', { name: 'Conflict', description: '新的对象' })
  await assert.rejects(() => callHttpMcpTool(root, 'restore_notebook', { trashId: trash.trashId, expectedRevision: trash.revision, confirmed: true }, ctx), /目标已存在/)
  assert.equal(readManifest(root).notebooks.find((b) => b.name === 'Conflict').description, '新的对象')
})

test('GUI notebook deletion is also restorable through the structured MCP trash records', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'GUI', description: '保留', manualRules: '人工规则' })
  await dispatch(ctx, 'notebook.delete', { name: 'GUI' })
  const [trash] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  assert.equal(trash.name, 'GUI')
  await callHttpMcpTool(root, 'restore_notebook', { trashId: trash.trashId, expectedRevision: trash.revision, confirmed: true }, ctx)
  assert.equal(readManifest(root).notebooks.find((b) => b.name === 'GUI').manualRules, '人工规则')
})


test('operation records expose summaries rather than private config and controlled undo is one-shot', async (t) => {
  const root = await fixture(t)
  const file = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json'), config = JSON.parse(fs.readFileSync(file))
  config.mcpToken = 'management-private-token'; config.unknownPrivate = 'not-for-mcp'; fs.writeFileSync(file, JSON.stringify(config))
  const made = parsed(await callHttpMcpTool(root, 'create_notebook', { name: 'History' }, ctx))
  const record = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  assert.equal(record.canUndo, true)
  assert.ok(!JSON.stringify(record).includes('management-private-token'))
  assert.ok(!JSON.stringify(record).includes('not-for-mcp'))
  assert.ok(!Object.hasOwn(record, 'config'))
  const list = parsed(await callHttpMcpTool(root, 'list_operations', {}, ctx))
  assert.ok(list.some((entry) => entry.id === made.runId))
  const args = { id: made.runId, expectedRevision: record.revision, confirmed: true, requestId: 'undo-once' }
  const undone = parsed(await callHttpMcpTool(root, 'undo_operation', args, ctx))
  assert.equal(undone.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'History')), false)
  assert.equal((parsed(await callHttpMcpTool(root, 'undo_operation', args, ctx))).ok, true)
  const after = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  assert.equal(after.status, 'undone'); assert.equal(after.canUndo, false)
})

test('controlled undo protects later human rule changes and never accepts forged record paths', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Protected', manualRules: '原人工规则' })
  const made = parsed(await callHttpMcpTool(root, 'create_note', { notebook: 'Protected', title: 'one', body: '正文' }, ctx))
  const before = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  await dispatch(ctx, 'notebook.update', { name: 'Protected', manualRules: '用户后来修改的规则' })
  const changed = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  assert.equal(changed.canUndo, false)
  await assert.rejects(() => callHttpMcpTool(root, 'undo_operation', { id: made.runId, expectedRevision: before.revision, confirmed: true }, ctx), /人工规则/)
  assert.equal(readManifest(root).notebooks.find((b) => b.name === 'Protected').manualRules, '用户后来修改的规则')
  await assert.rejects(() => callHttpMcpTool(root, 'get_operation', { id: '../../outside' }, ctx))
})


test('delete and restore operations each undo their full notebook directory and keep audit records', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Roundtrip', description: '原信息', manualRules: '人工' })
  fs.writeFileSync(path.join(root, 'Roundtrip', 'one.md'), '# one')
  fs.writeFileSync(path.join(root, 'Roundtrip', 'asset.bin'), Buffer.from([255,0,1]))
  const original = readManifest(root).notebooks[0]
  const preview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Roundtrip' }, ctx))
  const removed = parsed(await callHttpMcpTool(root, 'delete_notebook', { notebook: 'Roundtrip', expectedRevision: preview.revision, confirmed: true }, ctx))
  let info = parsed(await callHttpMcpTool(root, 'get_operation', { id: removed.runId }, ctx))
  await callHttpMcpTool(root, 'undo_operation', { id: removed.runId, expectedRevision: info.revision, confirmed: true }, ctx)
  assert.deepEqual(readManifest(root).notebooks[0], original)
  assert.deepEqual(fs.readFileSync(path.join(root, 'Roundtrip', 'asset.bin')), Buffer.from([255,0,1]))
  const secondPreview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Roundtrip' }, ctx))
  await callHttpMcpTool(root, 'delete_notebook', { notebook: 'Roundtrip', expectedRevision: secondPreview.revision, confirmed: true }, ctx)
  const [trashed] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  const restored = parsed(await callHttpMcpTool(root, 'restore_notebook', { trashId: trashed.trashId, expectedRevision: trashed.revision, confirmed: true }, ctx))
  info = parsed(await callHttpMcpTool(root, 'get_operation', { id: restored.runId }, ctx))
  await callHttpMcpTool(root, 'undo_operation', { id: restored.runId, expectedRevision: info.revision, confirmed: true }, ctx)
  assert.equal(fs.existsSync(path.join(root, 'Roundtrip')), false)
  assert.ok(parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx)).some((entry) => entry.trashId === trashed.trashId))
})

test('failed notebook-deletion batch restores attachments and original metadata', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Rollback', description: 'before', manualRules: '人工' })
  fs.writeFileSync(path.join(root, 'Rollback', 'data.md'), '正文')
  fs.writeFileSync(path.join(root, 'Rollback', 'photo.bin'), Buffer.from([4,3,2,1]))
  const original = readManifest(root).notebooks[0]
  const out = await applyAgentOperations(root, [{ op: 'deleteNotebook', notebook: 'Rollback' }, { op: 'settingsUpdate', set: { mcpToken: 'blocked' } }], '失败回滚', null, true)
  assert.ok(out.errors.length)
  assert.deepEqual(readManifest(root).notebooks[0], original)
  assert.deepEqual(fs.readFileSync(path.join(root, 'Rollback', 'photo.bin')), Buffer.from([4,3,2,1]))
  assert.equal(fs.readFileSync(path.join(root, 'Rollback', 'data.md'), 'utf8'), '正文')
})

test('undo preserves later long-lived Agent rules unless the operation explicitly edited them', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Rules', agentRules: 'before' })
  const out = parsed(await callHttpMcpTool(root, 'create_note', { notebook: 'Rules', title: 'one', body: '内容' }, ctx))
  await dispatch(ctx, 'notebook.update', { name: 'Rules', agentRules: '后来沉淀的经验' })
  undoAgentRun(root, readManifest(root), out.runId)
  assert.equal(readManifest(root).notebooks[0].agentRules, '后来沉淀的经验')
  const explicit = parsed(await callHttpMcpTool(root, 'update_notebook', { notebook: 'Rules', agentRules: 'explicit' }, ctx))
  await dispatch(ctx, 'notebook.update', { name: 'Rules', agentRules: '用户后改' })
  assert.throws(() => undoAgentRun(root, readManifest(root), explicit.runId), /维护规则/)
})

test('a mixed creation batch can undo its own notes without deleting later user files', async (t) => {
  const root = await fixture(t)
  const out = await applyAgentOperations(root, [{ op: 'createNotebook', name: 'Mixed' }, { op: 'create', notebook: 'Mixed', title: 'own', body: '正文' }], '组合创建', null, true)
  assert.equal(out.errors.length, 0)
  undoAgentRun(root, readManifest(root), out.runId)
  assert.equal(fs.existsSync(path.join(root, 'Mixed')), false)
  const next = parsed(await callHttpMcpTool(root, 'create_notebook', { name: 'Protected files' }, ctx))
  fs.writeFileSync(path.join(root, 'Protected files', 'later.bin'), '用户后来添加')
  assert.throws(() => undoAgentRun(root, readManifest(root), next.runId), /后续变化/)
  assert.equal(fs.readFileSync(path.join(root, 'Protected files', 'later.bin'), 'utf8'), '用户后来添加')
})


test('ordinary MCP note tools cannot edit operation backups or delete internal metadata', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Fence', manualRules: '仅人工' })
  fs.writeFileSync(path.join(root, 'Fence', 'one.md'), '原正文')
  const out = parsed(await callHttpMcpTool(root, 'write_note', { path: 'Fence/one.md', content: '新正文' }, ctx))
  const backup = `.dsh-notebooks/agent-runs/${out.runId}/files/Fence/one.md`
  await assert.rejects(() => callHttpMcpTool(root, 'write_note', { path: backup, content: '篡改备份' }, ctx), /内部/)
  await assert.rejects(() => callHttpMcpTool(root, 'delete_note', { path: '.dsh-notebooks.json' }, ctx), /内部|markdown/i)
  assert.equal(fs.readFileSync(path.join(root, backup), 'utf8'), '原正文')
})


test('MCP reminder controls distinguish stop, resume, notice dismissal, completion and removal', async (t) => {
  const root = await fixture(t)
  await callHttpMcpTool(root, 'todo_add', { text: '每天9点提醒喝水', tags: ['健康'] }, ctx)
  let state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  const id = state.reminders[0].id
  const control = async (action) => {
    state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
    return callHttpMcpTool(root, 'control_reminder', { id, action, expectedRevision: state.revision }, ctx)
  }
  await control('stop')
  let todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx))
  assert.equal(todo.items.find((item) => item.id === id).done, false)
  assert.equal(todo.items.find((item) => item.id === id).reminder.active, false)
  await control('resume')
  await control('dismiss')
  todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx))
  assert.equal(todo.items.find((item) => item.id === id).reminder.active, true)
  await control('remove')
  todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx))
  assert.equal(todo.items.find((item) => item.id === id).reminder, undefined)
  await callHttpMcpTool(root, 'todo_update', { id, text: '每天9点提醒喝水' }, ctx)
  todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx))
  assert.equal(todo.items.find((item) => item.id === id).reminder, undefined)
  state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  await callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'daily', hour: 9, minute: 0, timeZone: state.timeZone }, expectedRevision: state.revision }, ctx)
  await control('complete')
  todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx))
  assert.equal(todo.items.find((item) => item.id === id).done, true)
  assert.equal(todo.items.find((item) => item.id === id).reminder.active, false)
})

test('explicit reminder schedules require unambiguous time and reject stale versions', async (t) => {
  const root = await fixture(t)
  await callHttpMcpTool(root, 'todo_add', { text: '联系客户' }, ctx)
  const todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx)), id = todo.items[0].id
  let state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  await assert.rejects(() => callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'once', at: '2030-01-01T09:00:00' }, expectedRevision: state.revision }, ctx), /时区/)
  const at = new Date(Date.now() + 3600000).toISOString()
  await callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'once', at }, expectedRevision: state.revision }, ctx)
  await assert.rejects(() => callHttpMcpTool(root, 'control_reminder', { id, action: 'stop', expectedRevision: state.revision }, ctx), /变化/)
  state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  assert.equal(state.reminders[0].nextAtUtc, at)
  await assert.rejects(() => callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'daily', hour: 9, minute: 0 }, expectedRevision: state.revision }, ctx), /时区/)
})


test('undo never removes a newly created notebook after later metadata edits', async (t) => {
  const root = await fixture(t)
  const made = parsed(await callHttpMcpTool(root, 'create_notebook', { name: 'New metadata', agentRules: '初始经验' }, ctx))
  await dispatch(ctx, 'notebook.update', { name: 'New metadata', agentRules: '后续用户修订' })
  assert.throws(() => undoAgentRun(root, readManifest(root), made.runId), /元数据|维护规则/)
  assert.equal(readManifest(root).notebooks[0].agentRules, '后续用户修订')
})

test('undo restore does not remove later rule edits on the restored notebook', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Restored metadata', agentRules: '原经验' })
  const preview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Restored metadata' }, ctx))
  await callHttpMcpTool(root, 'delete_notebook', { notebook: 'Restored metadata', expectedRevision: preview.revision, confirmed: true }, ctx)
  const [trash] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  const restored = parsed(await callHttpMcpTool(root, 'restore_notebook', { trashId: trash.trashId, expectedRevision: trash.revision, confirmed: true }, ctx))
  await dispatch(ctx, 'notebook.update', { name: 'Restored metadata', agentRules: '恢复后的新经验' })
  assert.throws(() => undoAgentRun(root, readManifest(root), restored.runId), /元数据/)
  assert.equal(readManifest(root).notebooks[0].agentRules, '恢复后的新经验')
})


test('restore can repair metadata after contents were already moved back before an interruption', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Interrupted restore', manualRules: '保留原规则', description: '原描述' })
  fs.writeFileSync(path.join(root, 'Interrupted restore', 'one.md'), '原内容')
  const preview = parsed(await callHttpMcpTool(root, 'preview_notebook_delete', { notebook: 'Interrupted restore' }, ctx))
  await callHttpMcpTool(root, 'delete_notebook', { notebook: 'Interrupted restore', expectedRevision: preview.revision, confirmed: true }, ctx)
  const [trash] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  await callHttpMcpTool(root, 'restore_notebook', { trashId: trash.trashId, expectedRevision: trash.revision, confirmed: true }, ctx)
  // Model a process interruption after the directory/record phase but before
  // committing the restored manifest. Only this isolated fixture is modified.
  const manifest = readManifest(root)
  manifest.notebooks = manifest.notebooks.filter((book) => book.name !== 'Interrupted restore')
  delete manifest.noteOrder['Interrupted restore']
  fs.writeFileSync(path.join(root, '.dsh-notebooks.json'), JSON.stringify(manifest))
  const [repair] = parsed(await callHttpMcpTool(root, 'list_trashed_notebooks', {}, ctx))
  assert.equal(repair.metadataRepair, true)
  await callHttpMcpTool(root, 'restore_notebook', { trashId: repair.trashId, expectedRevision: repair.revision, confirmed: true }, ctx)
  assert.equal(readManifest(root).notebooks[0].manualRules, '保留原规则')
  assert.equal(fs.readFileSync(path.join(root, 'Interrupted restore', 'one.md'), 'utf8'), '原内容')
})


test('metadata fences cannot be bypassed with absolute paths, case variants or in-library symlinks', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Aliases' })
  fs.writeFileSync(path.join(root, 'Aliases', 'one.md'), '原文')
  const changed = parsed(await callHttpMcpTool(root, 'write_note', { path: 'Aliases/one.md', content: '新文' }, ctx))
  const backupRel = `.dsh-notebooks/agent-runs/${changed.runId}/files/Aliases/one.md`
  const backupAbs = path.join(root, backupRel)
  await assert.rejects(() => callHttpMcpTool(root, 'write_note', { path: backupAbs, content: 'absolute attack' }, ctx), /相对|内部|路径/)
  fs.symlinkSync(path.join(root, '.dsh-notebooks'), path.join(root, 'Aliases', 'internal-link'), 'dir')
  const alias = `Aliases/internal-link/agent-runs/${changed.runId}/files/Aliases/one.md`
  await assert.rejects(() => callHttpMcpTool(root, 'write_note', { path: alias, content: 'alias attack' }, ctx), /内部/)
  await assert.rejects(() => callHttpMcpTool(root, 'read_note', { path: alias }, ctx), /内部/)
  await assert.rejects(() => callHttpMcpTool(root, 'write_note', { path: backupRel.replace('.dsh-notebooks', '.DSH-NOTEBOOKS'), content: 'case attack' }, ctx), /内部/)
  assert.equal(fs.readFileSync(backupAbs, 'utf8'), '原文')
})


test('legacy records cannot undo newer manual rules and conflict reasons do not expose config values', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'Legacy', manualRules: '原规则' })
  const made = parsed(await callHttpMcpTool(root, 'create_note', { notebook: 'Legacy', title: 'one', body: '正文' }, ctx))
  const recordFile = path.join(root, '.dsh-notebooks', 'agent-runs', made.runId, 'meta.json')
  const old = JSON.parse(fs.readFileSync(recordFile)); delete old.manualRulesAfter; fs.writeFileSync(recordFile, JSON.stringify(old))
  await dispatch(ctx, 'notebook.update', { name: 'Legacy', manualRules: '新版人工规则' })
  assert.throws(() => undoAgentRun(root, readManifest(root), made.runId), /人工规则/)
  const configFile = path.join(process.env.DSH_HOME, 'dsh-agentic-notes.json'), config = JSON.parse(fs.readFileSync(configFile))
  config.unknownPrivate = 'must-not-leak-in-conflict-reason'; fs.writeFileSync(configFile, JSON.stringify(config))
  const info = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  assert.equal(info.canUndo, false)
  assert.ok(!JSON.stringify(info).includes('must-not-leak-in-conflict-reason'))
})

test('interval and weekly reminder plans expose exact schedules and stop does not complete a todo', async (t) => {
  const root = await fixture(t)
  await callHttpMcpTool(root, 'todo_add', { text: '计划测试' }, ctx)
  const todo = parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx)), id = todo.items[0].id
  let state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  await callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'interval', everySeconds: 90 }, expectedRevision: state.revision }, ctx)
  state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  assert.equal(state.reminders[0].specification.everySeconds, 90)
  await callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'weekly', weekday: 7, hour: 11, minute: 30, timeZone: state.timeZone }, expectedRevision: state.revision }, ctx)
  state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  assert.equal(state.reminders[0].specification.weekday, 7)
  await assert.rejects(() => callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'once', at: '2030-02-30T09:00:00Z' }, expectedRevision: state.revision }, ctx), /合法/)
  await assert.rejects(() => callHttpMcpTool(root, 'set_reminder', { id, schedule: { kind: 'daily', hour: 9, minute: 0, timeZone: state.timeZone === 'UTC' ? 'Asia/Tokyo' : 'UTC' }, expectedRevision: state.revision }, ctx), /宿主时区/)
  await callHttpMcpTool(root, 'control_reminder', { id, action: 'stop', expectedRevision: state.revision }, ctx)
  assert.equal(parsed(await callHttpMcpTool(root, 'read_todo', {}, ctx)).items[0].done, false)
})

test('expired one-time reminders are not silently rescheduled and interrupted undo is not replayed', async (t) => {
  const root = await fixture(t)
  await callHttpMcpTool(root, 'todo_add', { text: '过期测试' }, ctx)
  const todoFile = path.join(root, '便笺', 'todo.json'), todo = JSON.parse(fs.readFileSync(todoFile)), id = todo.items[0].id
  todo.items[0].reminder = { kind: 'once', at: '2000-01-01T00:00:00Z', nextAt: '2000-01-01T00:00:00Z', active: false }
  fs.writeFileSync(todoFile, JSON.stringify(todo))
  const state = parsed(await callHttpMcpTool(root, 'list_reminders', {}, ctx))
  await assert.rejects(() => callHttpMcpTool(root, 'control_reminder', { id, action: 'resume', expectedRevision: state.revision }, ctx), /原提醒时间已过/)
  const made = parsed(await callHttpMcpTool(root, 'create_notebook', { name: 'Interrupted undo' }, ctx))
  const recordFile = path.join(root, '.dsh-notebooks', 'agent-runs', made.runId, 'meta.json'), record = JSON.parse(fs.readFileSync(recordFile))
  record.status = 'undoing'; fs.writeFileSync(recordFile, JSON.stringify(record))
  const info = parsed(await callHttpMcpTool(root, 'get_operation', { id: made.runId }, ctx))
  assert.equal(info.canUndo, false)
  await assert.rejects(() => callHttpMcpTool(root, 'undo_operation', { id: made.runId, expectedRevision: info.revision, confirmed: true }, ctx), /中断/)
  assert.equal(fs.existsSync(path.join(root, 'Interrupted undo')), true)
})


test('trash filenames are interpreted as UTC rather than expiring by local-time offset', () => {
  assert.equal(trashDeletedAt('2030-06-01T12-34-56-123Z-notebook-id', 0), Date.parse('2030-06-01T12:34:56Z'))
  assert.equal(trashDeletedAt('legacy-item', 42), 42)
})


test('contradictory delete-then-recreate plans fail before touching the original notebook', async (t) => {
  const root = await fixture(t)
  await dispatch(ctx, 'notebook.create', { name: 'No replacement', manualRules: '原人工规则' })
  fs.writeFileSync(path.join(root, 'No replacement', 'original.md'), '原文')
  await assert.rejects(() => applyAgentOperations(root, [{ op: 'deleteNotebook', notebook: 'No replacement' }, { op: 'create', notebook: 'No replacement', title: 'new', body: '新文' }], '冲突计划', null, true), /不能同批重建/)
  assert.equal(fs.readFileSync(path.join(root, 'No replacement', 'original.md'), 'utf8'), '原文')
  assert.equal(readManifest(root).notebooks[0].manualRules, '原人工规则')
})
