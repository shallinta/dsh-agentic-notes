import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

const META = '.dsh-notebooks'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const clone = (x) => JSON.parse(JSON.stringify(x))
const within = (root, file) => file === root || file.startsWith(root + path.sep)
function safeInside(root, rel) {
  if (!rel || path.isAbsolute(rel) || /^[a-z]:/i.test(rel) || rel.split(/[\\/]/).includes('..')) throw new Error('回收站路径越界')
  const base = fs.realpathSync(root), file = path.resolve(base, rel)
  if (!within(base, file)) throw new Error('回收站路径越界')
  let parent = file
  while (!fs.existsSync(parent)) parent = path.dirname(parent)
  if (!within(base, fs.realpathSync(parent))) throw new Error('回收站符号链接越界')
  return file
}
function hashFile(file) {
  const hash = createHash('sha256'), fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(65536)
  try { let n; while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n)) }
  finally { fs.closeSync(fd) }
  return hash.digest('hex')
}
function inventory(dir) {
  const files = []
  const visit = (folder, prefix = '') => {
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name), rel = prefix ? `${prefix}/${name}` : name, stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) files.push({ path: rel, type: 'symlink', target: fs.readlinkSync(file) })
      else if (stat.isDirectory()) { files.push({ path: rel, type: 'directory' }); visit(file, rel) }
      else if (stat.isFile()) files.push({ path: rel, type: 'file', bytes: stat.size, hash: hashFile(file) })
      else throw new Error('笔记本含不支持的特殊文件，未删除')
    }
  }
  visit(dir)
  return files
}
const revisionOf = (book, order, files) => createHash('sha256').update(JSON.stringify({ book, order, files })).digest('hex')
function bookOf(manifest, name) {
  if (typeof name !== 'string' || !name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name === '.' || name === '..' || [META, '日记', '便笺'].includes(name)) throw new Error('笔记本名称无效或属于保留目录')
  const book = manifest.notebooks.find((entry) => entry.name === name)
  if (!book) throw new Error('找不到笔记本')
  return book
}
export function previewNotebookDelete(root, manifest, name) {
  const book = bookOf(manifest, name), dir = safeInside(root, book.name)
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error('笔记本目录不存在或不是可删除的普通目录')
  const files = inventory(dir), order = manifest.noteOrder?.[name] || []
  return { notebook: clone(book), files, noteCount: files.filter((file) => file.type === 'file' && file.path.endsWith('.md')).length,
    fileCount: files.filter((file) => file.type === 'file').length, revision: revisionOf(book, order, files) }
}
function writeRecord(root, record) {
  const dir = safeInside(root, `${META}/notebook-trash`)
  fs.mkdirSync(dir, { recursive: true })
  const file = safeInside(root, `${META}/notebook-trash/${record.id}.json`), temp = `${file}.${randomUUID()}.tmp`
  if (path.dirname(temp) !== dir) throw new Error('回收站记录临时路径越界')
  try { fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 }); fs.renameSync(temp, file) }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp) }
}
function readRecord(root, id) {
  if (!uuid.test(String(id))) throw new Error('回收站 ID 无效')
  const file = safeInside(root, `${META}/notebook-trash/${id}.json`)
  if (!fs.existsSync(file)) throw new Error('找不到完整笔记本删除记录；旧版无元数据的目录不能冒充完整恢复')
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (record.version !== 1 || record.id !== id || !record.notebook || record.notebook.name !== record.name || !String(record.trash || '').startsWith(`${META}/trash/`) || !path.basename(record.trash).endsWith(`-notebook-${id}`)) throw new Error('回收站记录无效')
  if (!record.name || record.name.startsWith('.') || record.name.includes('/') || record.name.includes('\\') || ['日记', '便笺'].includes(record.name)) throw new Error('回收站目标目录无效')
  return record
}
export function trashNotebook(root, manifest, name, expectedRevision) {
  const preview = previewNotebookDelete(root, manifest, name)
  if (expectedRevision !== undefined && expectedRevision !== preview.revision) throw new Error('笔记本在预览后已改变，请重新读取并确认删除范围')
  const id = randomUUID(), at = new Date().toISOString(), original = safeInside(root, name)
  const trash = `${META}/trash/${at.replace(/[:.]/g, '-')}-notebook-${id}`
  const dest = safeInside(root, trash)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const index = manifest.notebooks.findIndex((book) => book.name === name)
  const record = { version: 1, id, name, at, trash, notebook: clone(preview.notebook), order: clone(manifest.noteOrder?.[name] || []), index, revision: preview.revision, files: preview.files, status: 'deleted' }
  writeRecord(root, { ...record, status: 'prepared' })
  try { fs.renameSync(original, dest) } catch (error) { writeRecord(root, { ...record, status: 'failed' }); throw error }
  try { writeRecord(root, record) } catch (error) { fs.renameSync(dest, original); throw error }
  manifest.notebooks.splice(index, 1)
  if (manifest.noteOrder) delete manifest.noteOrder[name]
  return { trashId: id, trash, name, rollback() {
    if (fs.existsSync(original)) throw new Error('回滚目标已存在，未覆盖')
    fs.renameSync(dest, original); writeRecord(root, { ...record, status: 'rolled-back' })
  } }
}
export function listTrashedNotebooks(root, manifest) {
  const dir = safeInside(root, `${META}/notebook-trash`)
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const filename of fs.readdirSync(dir).sort()) {
    const id = filename.replace(/\.json$/, '')
    if (!uuid.test(id)) continue
    const record = readRecord(root, id)
    const metadataRepair = record.status === 'restored' && manifest && !manifest.notebooks.some((book) => book.id === record.notebook.id || book.name === record.name) && fs.existsSync(safeInside(root, record.name))
    if (!['deleted', 'prepared'].includes(record.status) && !metadataRepair) continue
    const file = safeInside(root, record.trash), available = fs.existsSync(file) || !!metadataRepair
    out.push({ trashId: record.id, name: record.name, deletedAt: record.at, available, metadataRepair: !!metadataRepair, interrupted: record.status === 'prepared' || !!metadataRepair, notebook: clone(record.notebook),
      noteCount: record.files.filter((entry) => entry.type === 'file' && entry.path.endsWith('.md')).length,
      fileCount: record.files.filter((entry) => entry.type === 'file').length, revision: record.revision })
  }
  return out.sort((a,b) => b.deletedAt.localeCompare(a.deletedAt))
}
export function restoreNotebook(root, manifest, id, expectedRevision) {
  const record = readRecord(root, id)
  if (record.status === 'restored') {
    const directory = safeInside(root, record.name)
    if (!fs.existsSync(directory) || !fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink() || manifest.notebooks.some((book) => book.id === record.notebook.id || book.name === record.name)) throw new Error('该笔记本已恢复或目标元数据有冲突，不能重复恢复')
    const revision = revisionOf(record.notebook, record.order, inventory(directory))
    if (revision !== record.revision || (expectedRevision !== undefined && expectedRevision !== revision)) throw new Error('已移回目录的内容变化，未自动修复元数据')
    manifest.notebooks.splice(Math.min(record.index, manifest.notebooks.length), 0, clone(record.notebook))
    manifest.noteOrder = { ...(manifest.noteOrder || {}), [record.name]: clone(record.order) }
    return { trashId: id, name: record.name, metadataRepair: true, rollback() {} }
  }
  if (!['deleted', 'prepared'].includes(record.status)) throw new Error('该笔记本已恢复或删除流程未完成，不能重复恢复')
  const source = safeInside(root, record.trash), dest = safeInside(root, record.name)
  if (!fs.existsSync(source)) throw new Error('回收站内容已清理，不能恢复')
  if (!fs.lstatSync(source).isDirectory() || fs.lstatSync(source).isSymbolicLink()) throw new Error('回收站内容不是原目录')
  const existing = manifest.notebooks.find((book) => book.name === record.name || book.id === record.notebook.id)
  if (fs.existsSync(dest) || (existing && JSON.stringify(existing) !== JSON.stringify(record.notebook))) throw new Error('恢复目标已存在或元数据不同，未覆盖或合并')
  const actual = revisionOf(record.notebook, record.order, inventory(source))
  if (actual !== record.revision || (expectedRevision !== undefined && expectedRevision !== actual)) throw new Error('回收站内容已变化，请人工检查，未恢复覆盖')
  fs.renameSync(source, dest)
  try { writeRecord(root, { ...record, status: 'restored', restoredAt: new Date().toISOString() }) } catch (error) { fs.renameSync(dest, source); throw error }
  if (!existing) manifest.notebooks.splice(Math.min(record.index, manifest.notebooks.length), 0, clone(record.notebook))
  manifest.noteOrder = { ...(manifest.noteOrder || {}), [record.name]: clone(record.order) }
  return { trashId: id, name: record.name, rollback() {
    if (fs.existsSync(source)) throw new Error('回滚回收站位置已有内容，未覆盖')
    fs.renameSync(dest, source); writeRecord(root, record)
  } }
}


export function findNotebookTrash(root, trash) {
  const dir = safeInside(root, `${META}/notebook-trash`)
  if (!fs.existsSync(dir)) return null
  for (const filename of fs.readdirSync(dir)) {
    const id = filename.replace(/\.json$/, '')
    if (!uuid.test(id)) continue
    const record = readRecord(root, id)
    if (record.trash === trash && ['deleted', 'prepared'].includes(record.status)) return { id, name: record.name, revision: record.revision }
  }
  return null
}
export function notebookMetadataRevision(book) {
  if (!book) return null
  const data = { id: book.id, name: book.name, description: book.description || '', keywords: book.keywords || [], agentRules: book.agentRules || '', manualRules: book.manualRules || '', private: book.private === true, auto: book.auto === true, cover: book.cover || '', createdAt: book.createdAt || '' }
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}
export function preflightNotebookUndo(root, change, manifest) {
  const record = readRecord(root, change.trashId)
  if (!['delete', 'restore', 'repair'].includes(change.kind)) throw new Error('未知的笔记本撤销类型')
  if (change.kind === 'repair') {
    const source = safeInside(root, record.name)
    if (record.status !== 'restored' || !fs.existsSync(source) || revisionOf(record.notebook, record.order, inventory(source)) !== record.revision || (manifest && notebookMetadataRevision(manifest.notebooks.find((book) => book.id === record.notebook.id)) !== notebookMetadataRevision(record.notebook))) throw new Error('修复后的目录或元数据已有变化，不能撤销')
    return { record, source, repairOnly: true }
  }
  const undoDelete = change.kind === 'delete'
  if (!undoDelete && manifest && notebookMetadataRevision(manifest.notebooks.find((book) => book.id === record.notebook.id)) !== notebookMetadataRevision(record.notebook)) throw new Error('恢复后的笔记本元数据已有后续修改，不能撤销移除')
  if (undoDelete ? !['deleted', 'prepared'].includes(record.status) : record.status !== 'restored') throw new Error('笔记本删除/恢复记录已被后续操作改变')
  const source = safeInside(root, undoDelete ? record.trash : record.name)
  const dest = safeInside(root, undoDelete ? record.name : record.trash)
  if (!fs.existsSync(source) || !fs.lstatSync(source).isDirectory() || fs.lstatSync(source).isSymbolicLink()) throw new Error('撤销源目录不存在或已改变')
  if (fs.existsSync(dest)) throw new Error('撤销目标已有内容，未覆盖')
  if (revisionOf(record.notebook, record.order, inventory(source)) !== record.revision) throw new Error('笔记本文件或附件已变化，不能撤销覆盖')
  return { record, source, dest }
}
export function undoNotebookLifecycle(root, change) {
  const { record, source, dest, repairOnly } = preflightNotebookUndo(root, change)
  if (repairOnly) return
  fs.renameSync(source, dest)
  try { writeRecord(root, { ...record, status: change.kind === 'delete' ? 'rolled-back' : 'deleted' }) }
  catch (error) { fs.renameSync(dest, source); throw error }
}

export function notebookDirectoryState(root, name) {
  if (typeof name !== 'string' || !name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name === '..') throw new Error('笔记本目录名无效')
  const dir = safeInside(root, name)
  if (!fs.existsSync(dir)) return null
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error('笔记本目录类型已改变')
  return createHash('sha256').update(JSON.stringify(inventory(dir))).digest('hex')
}

// Trash filenames originate from Date.toISOString(); interpreting them as local
// wall time can expire recoverable data several hours too early.
export function trashDeletedAt(name, fallback) {
  const stamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name)
  return stamp ? Date.UTC(...stamp.slice(1, 7).map((value, i) => Number(value) - (i === 1 ? 1 : 0))) : fallback
}
