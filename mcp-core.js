import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readAppearance } from './appearance.js'
import { readPublicSettings } from './public-settings.js'
import { previewNotebookDelete, listTrashedNotebooks } from './notebook-trash.js'
import { getOperation, listOperations } from './operation-history.js'
import { createFileSurfaceStore } from './surface-persistence.js'
import { surfaceTools, callSurfaceTool, surfaceToolResult } from './surface-tools.js'

const META = '.dsh-notebooks.json'

function manifest(root) {
  return JSON.parse(fs.readFileSync(path.join(root, META), 'utf8'))
}
function inside(root, rel, details = false) {
  const text = String(rel || '')
  if (!text || path.isAbsolute(text) || text.split(/[\\/]/).includes('..')) throw new Error('路径越界')
  const abs = path.resolve(root, text)
  const rootReal = fs.realpathSync(root)
  let real = ''
  try { real = fs.realpathSync(abs) } catch {
    let parent = path.dirname(abs)
    while (parent !== path.dirname(parent) && !fs.existsSync(parent)) parent = path.dirname(parent)
    real = path.join(fs.realpathSync(parent), path.relative(parent, abs))
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw new Error('路径越界')
  return details ? { abs, real, rootReal } : abs
}
export function assertPublicNotePath(root, value) {
  const text = String(value || "").replace(/\\/g, "/")
  if (!text || path.isAbsolute(text) || /^[a-z]:/i.test(text) || text.split("/").includes("..")) throw new Error("笔记路径需要库内相对路径，不能越界")
  const clean = path.posix.normalize(text)
  const protectedPath = (rel) => { const lower = rel.toLowerCase(); return lower === ".dsh-notebooks.json" || lower === ".dsh-notebooks" || lower.startsWith(".dsh-notebooks/") }
  if (protectedPath(clean)) throw new Error("普通笔记工具不能操作内部元数据或备份")
  if (!clean.endsWith(".md")) throw new Error("笔记工具仅支持 markdown 文件")
  const { real, rootReal } = inside(root, clean, true)
  if (protectedPath(path.relative(rootReal, real).split(path.sep).join("/"))) throw new Error("普通笔记工具不能通过别名操作内部元数据或备份")
  return clean
}
function listNotes(root, notebook) {
  if (notebook === META || String(notebook).startsWith('.dsh-notebooks')) throw new Error('不能读取内部元数据')
  const dir = inside(root, notebook)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).map((name) => ({ path: path.join(notebook, name), title: name.replace(/\.md$/i, '') }))
}
function readNote(root, rel) {
  const clean = assertPublicNotePath(root, rel)
  if (clean === META || clean.startsWith('.dsh-notebooks/')) throw new Error('不能读取内部元数据')
  if (!clean.endsWith('.md')) throw new Error('笔记读取仅支持 markdown 文件')
  return { path: clean, content: fs.readFileSync(inside(root, clean), 'utf8') }
}
export function proposalSignature(root) {
  const files = fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith('.md')).sort()
  const hash = crypto.createHash('sha256')
  for (const rel of files) {
    const abs = path.join(root, String(rel))
    const stat = fs.statSync(abs)
    hash.update(`${rel}:${stat.size}:${stat.mtimeMs}
`)
  }
  hash.update(fs.readFileSync(path.join(root, META), 'utf8'))
  return hash.digest('hex')
}

export const mcpTools = [
  ...surfaceTools,
  { name: 'list_reminders', description: '列出完整提醒状态、计划、当前宿主时区与版本，控制前必须读取；只读不触发提醒或完成待办。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_operations', description: '列出当前库操作记录摘要、状态与可撤销性；不返回原始配置或备份内容，不隐藏截断记录。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_operation', description: '读取单一记录的操作摘要、撤销影响、版本与冲突原因；不是读取原始备份或凭据的接口。', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'preview_notebook_delete', description: '读取整本删除的完整影响范围与版本，用于用户审阅；不会删除。', inputSchema: { type: 'object', properties: { notebook: { type: 'string' } }, required: ['notebook'], additionalProperties: false } },
  { name: 'list_trashed_notebooks', description: '列出有完整服务端元数据的已删除笔记本、可恢复状态与版本；不猜测旧版无元数据记录。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_appearance', description: '读取首页、日记和各笔记本的图片引用；笔记本封面也用于其笔记页壁纸。返回库内相对路径，不返回任意本机文件。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_settings', description: '读取公开的普通设置与外观信息；不返回 Token、账户凭据或未知配置字段。libraryRoot 只读，不能通过 update_settings 修改。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_notebooks', description: '列出笔记本', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_notes', description: '列出某个笔记本里的笔记', inputSchema: { type: 'object', properties: { notebook: { type: 'string' } }, required: ['notebook'], additionalProperties: false } },
  { name: 'search_notes', description: '按关键词搜索笔记标题和正文，返回完整命中文本，不截取摘要', inputSchema: { type: 'object', properties: { query: { type: 'string' }, notebook: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  { name: 'notify', description: '创建通知或复用同一事件的有效 Surface，返回 surfaceId', inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' }, surfaceId: { type: 'string' }, requestId: { type: 'string' } }, required: ['title'], additionalProperties: false } },
  { name: 'read_note', description: '读取一篇笔记', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
  { name: 'read_todo', description: '读取待办', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'read_stickies', description: '读取便笺', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
]

for (const tool of mcpTools) {
  if (surfaceTools.some((entry) => entry.name === tool.name)) continue
  tool.inputSchema.properties.surfaceId = { type: 'string', description: '同一事件此前返回的 Surface ID；未提供或已移除时创建新的提示并返回 ID' }
  tool.inputSchema.properties.requestId = { type: 'string', description: '请求唯一标识，用于重复请求去重' }
  tool.inputSchema.properties.attempt = { type: 'number', description: '与 Surface ID 一起携带返回的执行尝试编号' }
}

export function callMcpTool(root, name, args = {}, options = {}) {
  if (surfaceTools.some((tool) => tool.name === name)) return surfaceToolResult(callSurfaceTool(options.store || createFileSurfaceStore({ root }), name, args))
  if (name === 'list_reminders') { if (typeof options.getReminders !== 'function') throw new Error('提醒读取需要宿主上下文'); return { content: [{ type: 'text', text: JSON.stringify(options.getReminders()) }] } }
  if (name === 'list_operations' || name === 'get_operation') {
    if (typeof options.assessUndo !== 'function') throw new Error('操作记录检查需要宿主上下文')
    const value = name === 'list_operations' ? listOperations(root, options.assessUndo) : getOperation(root, args.id, options.assessUndo)
    return { content: [{ type: 'text', text: JSON.stringify(value) }] }
  }
  if (name === 'preview_notebook_delete') return { content: [{ type: 'text', text: JSON.stringify(previewNotebookDelete(root, manifest(root), args.notebook)) }] }
  if (name === 'list_trashed_notebooks') return { content: [{ type: 'text', text: JSON.stringify(listTrashedNotebooks(root, manifest(root))) }] }
  if (name === 'get_appearance') return { content: [{ type: 'text', text: JSON.stringify(readAppearance(manifest(root))) }] }
  if (name === 'get_settings') {
    if (!options.settings) throw new Error('设置读取需要宿主上下文，请通过 HTTP 或 stdio MCP 入口调用')
    return { content: [{ type: 'text', text: JSON.stringify({ settings: readPublicSettings(options.settings), appearance: readAppearance(manifest(root)), libraryRoot: root }) }] }
  }
  if (name === 'list_notebooks') return { content: [{ type: 'text', text: JSON.stringify(manifest(root).notebooks || []) }] }
  if (name === 'list_notes') return { content: [{ type: 'text', text: JSON.stringify(listNotes(root, String(args.notebook || ''))) }] }
  if (name === 'search_notes') {
    const query = String(args.query || '').toLowerCase()
    const notebooks = args.notebook ? [String(args.notebook)] : (manifest(root).notebooks || []).map((item) => item.name)
    const hits = []
    for (const notebook of notebooks) for (const note of listNotes(root, notebook)) {
      const text = readNote(root, note.path).content
      if (text.toLowerCase().includes(query) || String(note.title).toLowerCase().includes(query)) hits.push({ ...note, excerpt: text })
    }
    return { content: [{ type: 'text', text: JSON.stringify(hits) }] }
  }
  if (name === 'notify') {
    const store = options.store || createFileSurfaceStore({ root })
    let state = 'succeeded'
    if (args.surfaceId) {
      const old = store.get(args.surfaceId)
      if (old.visibility !== 'removed') state = old.status
    }
    const item = store.create({ ...args, state, source: 'mcp', kind: 'notice' })
    return surfaceToolResult(item, { ok: true, id: item.id })
  }
  if (name === 'read_note') return { content: [{ type: 'text', text: readNote(root, String(args.path || '')).content }] }
  if (name === 'read_todo') {
    const primary = inside(root, path.join('便笺', 'todo.json'))
    const fallback = inside(root, 'todo.json')
    return { content: [{ type: 'text', text: fs.readFileSync(fs.existsSync(primary) ? primary : fallback, 'utf8') }] }
  }
  if (name === 'read_stickies') {
    const stickies = (manifest(root).stickies || []).map((sticky) => {
      let items = []
      try { items = fs.readFileSync(inside(root, sticky.file), 'utf8').split('\n').map((line) => line.replace(/^[-*+]\s*/, '').trim()).filter(Boolean) } catch { /* ignore */ }
      return { ...sticky, items }
    })
    return { content: [{ type: 'text', text: JSON.stringify(stickies) }] }
  }
  throw new Error(`未知工具：${name}`)
}
