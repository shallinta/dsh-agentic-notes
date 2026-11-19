import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function recordPath(root, id) {
  if (!UUID.test(String(id))) throw new Error('操作记录 ID 无效')
  const base = fs.realpathSync(root), dir = path.resolve(base, '.dsh-notebooks', 'agent-runs', id), file = path.join(dir, 'meta.json')
  if (!fs.existsSync(dir)) throw new Error('找不到操作记录')
  const real = fs.realpathSync(dir)
  if (!real.startsWith(base + path.sep) || fs.lstatSync(dir).isSymbolicLink()) throw new Error('操作记录路径越界')
  if (fs.existsSync(file) && !fs.realpathSync(file).startsWith(base + path.sep)) throw new Error('操作记录文件越界')
  return file
}
export function operationRevision(root, id) {
  return createHash('sha256').update(fs.readFileSync(recordPath(root, id))).digest('hex')
}
export function getOperation(root, id, assess) {
  const file = recordPath(root, id)
  if (!fs.existsSync(file)) return { id, status: 'incomplete', canUndo: false, undoReason: '操作记录不完整，不能自动推断结果或撤销' }
  const raw = fs.readFileSync(file)
  let meta
  try { meta = JSON.parse(raw) } catch { return { id, status: 'incomplete', canUndo: false, undoReason: '操作记录损坏，未修改原文件' } }
  if (meta.id !== id) throw new Error('操作记录身份不匹配')
  const status = meta.status || 'applied'
  let canUndo = false, undoReason = status === 'undone' ? '已经撤销' : status === 'undoing' ? '撤销中断，需先检查实际结果' : ''
  if (status === 'applied') {
    try { assess(id); canUndo = true } catch (error) { undoReason = error.message }
  }
  const operations = (meta.applied || []).map((op) => Object.fromEntries(['op', 'path', 'from', 'to', 'notebook', 'target', 'id', 'trashId'].filter((key) => typeof op[key] === 'string').map((key) => [key, op[key]])))
  return { id, at: meta.at || null, status, undoneAt: meta.undoneAt || null, operations,
    revision: createHash('sha256').update(raw).digest('hex'), canUndo, undoReason,
    undoImpact: { restoresWholeMarkdownSnapshot: meta.metadataOnly !== true, markdownPaths: meta.metadataOnly ? [] : (meta.files || []), restoresNotebookMetadata: true, restoresSettings: !!meta.config,
      createdNotebooksRemoved: meta.createdNotebookDirs || [], notebookLifecycle: (meta.notebookLifecycle || []).map(({ kind, name, trashId }) => ({ kind, name, trashId })) } }
}
export function listOperations(root, assess) {
  const base = path.resolve(fs.realpathSync(root), '.dsh-notebooks', 'agent-runs')
  if (!fs.existsSync(base)) return []
  if (!fs.realpathSync(base).startsWith(fs.realpathSync(root) + path.sep)) throw new Error('操作记录目录越界')
  return fs.readdirSync(base).filter((id) => UUID.test(id)).map((id) => getOperation(root, id, assess)).sort((a,b) => String(b.at || '').localeCompare(String(a.at || '')))
}
