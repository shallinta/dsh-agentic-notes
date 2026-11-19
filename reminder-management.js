import { createHash } from 'node:crypto'
export const reminderScheduleSchema = {
  type: 'object',
  oneOf: [
    { type: 'object', properties: { kind: { const: 'once' }, at: { type: 'string', description: '合法未来日期时间，必须带Z或明确偏移' }, timeZone: { type: 'string' } }, required: ['kind', 'at'], additionalProperties: false },
    { type: 'object', properties: { kind: { const: 'interval' }, everySeconds: { type: 'integer', minimum: 1 }, timeZone: { type: 'string' } }, required: ['kind', 'everySeconds'], additionalProperties: false },
    { type: 'object', properties: { kind: { const: 'daily' }, hour: { type: 'integer', minimum: 0, maximum: 23 }, minute: { type: 'integer', minimum: 0, maximum: 59 }, timeZone: { type: 'string', description: '明确的IANA时区，必须匹配宿主调度时区' } }, required: ['kind', 'hour', 'minute', 'timeZone'], additionalProperties: false },
    { type: 'object', properties: { kind: { const: 'weekly' }, weekday: { type: 'integer', minimum: 1, maximum: 7 }, hour: { type: 'integer', minimum: 0, maximum: 23 }, minute: { type: 'integer', minimum: 0, maximum: 59 }, timeZone: { type: 'string' } }, required: ['kind', 'weekday', 'hour', 'minute', 'timeZone'], additionalProperties: false },
  ],
}
export const reminderRevision = (items) => createHash('sha256').update(JSON.stringify(items)).digest('hex')
const zoneName = (zone) => {
  if (typeof zone !== 'string' || !zone) throw new Error('需要明确的 IANA 时区，不推测当地时间')
  try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone } catch { throw new Error('时区标识无效') }
}
function buildSchedule(value, { now, timeZone, rearm }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('schedule 需要结构化计划')
  const schedules = { once: ['kind', 'at', 'timeZone'], interval: ['kind', 'everySeconds', 'timeZone'], daily: ['kind', 'hour', 'minute', 'timeZone'], weekly: ['kind', 'weekday', 'hour', 'minute', 'timeZone'] }
  const keys = Object.hasOwn(schedules, value.kind) ? schedules[value.kind] : null
  if (!keys || Object.keys(value).some((key) => !keys.includes(key))) throw new Error('提醒计划类型或字段不受支持，不能直接写运行状态')
  let reminder = { kind: value.kind, active: true }
  if (value.kind === 'once') {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(String(value.at || ''))
    if (!match) throw new Error('一次性提醒需要带 Z 或明确偏移的完整日期时间，不能省略时区')
    const [y, m, d, h, min, sec] = match.slice(1, 7).map((part) => Number(part || 0))
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0), days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    const at = Date.parse(value.at)
    if (m < 1 || m > 12 || d < 1 || d > days[m-1] || h > 23 || min > 59 || sec > 59 || !Number.isFinite(at) || at <= now.getTime()) throw new Error('一次性提醒必须是合法的未来时间')
    reminder.at = new Date(at).toISOString(); reminder.nextAt = reminder.at
    if (value.timeZone !== undefined) reminder.timeZone = zoneName(value.timeZone)
    return reminder
  }
  const zone = zoneName(value.kind === 'interval' && value.timeZone === undefined ? timeZone : value.timeZone), host = zoneName(timeZone)
  if (zone !== host) throw new Error(`当前周期调度按宿主时区 ${host} 运行；请明确换算后使用该时区，不会静默套用其他时区`)
  reminder.timeZone = zone
  if (value.kind === 'interval') {
    if (!Number.isSafeInteger(value.everySeconds) || value.everySeconds < 1 || !Number.isSafeInteger(value.everySeconds * 1000) || !Number.isFinite(new Date(now.getTime() + value.everySeconds * 1000).getTime())) throw new Error('间隔需要正整数秒，且下次时间必须有效')
    reminder.everyMs = value.everySeconds * 1000
  } else {
    if (!Number.isInteger(value.hour) || value.hour < 0 || value.hour > 23 || !Number.isInteger(value.minute) || value.minute < 0 || value.minute > 59) throw new Error('hour/minute 超出合法范围')
    reminder.hour = value.hour; reminder.minute = value.minute
    if (value.kind === 'weekly') {
      if (!Number.isInteger(value.weekday) || value.weekday < 1 || value.weekday > 7) throw new Error('weekday 需要 1（周一）至 7（周日）')
      reminder.weekday = ['日','一','二','三','四','五','六'][value.weekday % 7]
    }
  }
  return rearm(reminder, now)
}
export function changeReminder(items, input, options) {
  const { now, timeZone, rearm, reminderTag } = options
  if (input.expectedRevision !== reminderRevision(items)) throw new Error('待办或提醒在读取后已变化，请重新读取')
  const index = items.findIndex((item) => item.id === input.id)
  if (index < 0) throw new Error('找不到对应待办')
  const result = JSON.parse(JSON.stringify(items)), item = result[index]
  if (input.action === 'set') {
    if (item.done) throw new Error('待办已完成，请先明确重新打开待办后再设置提醒')
    item.reminder = buildSchedule(input.schedule, { now, timeZone, rearm })
    delete item.reminderSuppressed
    item.tags = [...new Set([...(item.tags || []), reminderTag])]
  } else {
    if (!item.reminder) throw new Error('该待办没有提醒，不能操作或伪造运行状态')
    const r = item.reminder
    if (input.action === 'stop') r.active = false
    else if (input.action === 'resume') {
      if (item.done) throw new Error('待办已完成，不能通过恢复提醒隐式重新打开')
      if (!['once','interval','daily','weekly'].includes(r.kind)) throw new Error('提醒类型无效')
      if (r.kind === 'once' && !(Date.parse(r.at) > now.getTime())) throw new Error('原提醒时间已过，请先设置明确的新未来时间')
      if (r.kind !== 'once' && r.timeZone && zoneName(r.timeZone) !== zoneName(timeZone)) throw new Error('提醒时区与宿主不一致，需明确调整计划')
      if (r.kind === 'interval' && (!Number.isSafeInteger(r.everyMs) || r.everyMs < 1000)) throw new Error('原间隔计划无效，请先明确重新设置')
      if (['daily', 'weekly'].includes(r.kind) && (!Number.isInteger(r.hour) || r.hour < 0 || r.hour > 23 || !Number.isInteger(r.minute) || r.minute < 0 || r.minute > 59 || (r.kind === 'weekly' && !['一','二','三','四','五','六','日','天'].includes(r.weekday)))) throw new Error('原日历计划无效，请先明确重新设置')
      item.reminder = rearm(r, now)
    } else if (input.action === 'dismiss') { /* only dismiss the current notice */ }
    else if (input.action === 'complete') { item.done = true; r.active = false }
    else if (input.action === 'remove') {
      delete item.reminder; item.reminderSuppressed = true
      item.tags = (item.tags || []).filter((tag) => tag !== reminderTag)
    } else throw new Error('不支持的提醒动作')
    if (item.reminder) { delete item.reminder.noticePending; delete item.reminder.noticeAt }
  }
  return { items: result, id: item.id, action: input.action, nextAt: item.reminder?.nextAt || null }
}
