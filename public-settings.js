const number = (minimum, maximum) => ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) })
const boolean = { type: 'boolean' }
export const publicSettingProperties = {
  autoArchive: boolean, calendar: { type: 'string', enum: ['single', 'double'] }, trashDays: number(1, 365), captureHistory: number(1, 50), reactMaxRounds: number(1, 50),
  toolResultMaxChars: number(0), webFetchMaxChars: number(0), readNoteMaxChars: number(0), webTimeoutMs: number(1000, 300000),
  showAgentSessions: boolean, agentEngine: { type: 'string', enum: ['native', 'json'] }, agentShadow: boolean,
  systemNotifications: boolean, reminderSound: boolean, reminderSpeech: boolean,
  reminderVoiceGender: { type: 'string', enum: ['auto', 'male', 'female'] }, reminderSoundVolume: number(1, 100), reminderSpeechVolume: number(1, 100),
  stickyTransparency: number(0, 100), todoTransparency: number(0, 100), uiScale: { type: 'integer', enum: [100, 125, 150, 175, 200] },
  surfaceRetentionSeconds: number(3, 600), agentLogRetentionDays: number(1, 3650), agentLogCleanupIntervalDays: number(1, 3650),
  reminderSoundFile: { type: 'string', enum: ['', 'default'], description: '仅支持恢复默认提示音；上传自定义音频仍需在界面完成' },
  model: { description: 'null 跟随 DSH 默认模型，或已有 provider/model 标识；不接受服务地址或密钥，变更影响后续数据流与计费，必须先明确审查确认', anyOf: [{ type: 'null' }, { type: 'object', properties: { provider: { type: 'string' }, model: { type: 'string' } }, required: ['provider', 'model'], additionalProperties: false }] },
}
for (const key of ['toolResultMaxChars', 'webFetchMaxChars', 'readNoteMaxChars']) publicSettingProperties[key] = { ...publicSettingProperties[key], description: '0表示不限；非零仅按用户明确设置截断并附说明，不设置隐藏上限' }
publicSettingProperties.trashDays = { ...publicSettingProperties.trashDays, description: '回收站保留天数；缩短可能使已有条目在后续清理中永久删除，必须先明确确认' }
publicSettingProperties.systemNotifications = { ...publicSettingProperties.systemNotifications, description: '仅修改通知偏好，不替代浏览器或操作系统的用户授权' }
publicSettingProperties.agentShadow = { ...publicSettingProperties.agentShadow, description: '额外诊断开关，可能影响后续模型调用和费用，必须明确确认' }
export function readPublicSettings(config) {
  const values = Object.fromEntries(Object.keys(publicSettingProperties).filter((key) => {
    if (!Object.hasOwn(config, key)) return false
    if (key === 'model') return true
    const field = publicSettingProperties[key], value = config[key]
    return field.type === 'integer' ? Number.isSafeInteger(value) : typeof value === field.type
  }).map((key) => [key, config[key]]))
  if (values.model !== null && values.model !== undefined) values.model = typeof values.model.provider === 'string' && typeof values.model.model === 'string' ? { provider: values.model.provider, model: values.model.model } : null
  return values
}
export function validatePublicSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('set 需要非空普通设置对象')
  for (const [key, item] of Object.entries(value)) {
    const field = Object.hasOwn(publicSettingProperties, key) ? publicSettingProperties[key] : null
    if (!field) throw new Error(`不允许通过 MCP 修改设置项：${key}`)
    if (key === 'model') {
      if (item === null) continue
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some((name) => !['provider', 'model'].includes(name)) || typeof item.provider !== 'string' || !item.provider.trim() || typeof item.model !== 'string' || !item.model.trim()) throw new Error('model 仅接受 null 或 provider/model 标识，不能设置地址或凭据')
      continue
    }
    if (field.type === 'boolean' && typeof item !== 'boolean') throw new Error(`${key} 需要布尔值`)
    if (field.type === 'string' && typeof item !== 'string') throw new Error(`${key} 需要字符串`)
    if (field.type === 'integer' && (!Number.isSafeInteger(item) || item < field.minimum || (field.maximum !== undefined && item > field.maximum))) throw new Error(`${key} 需要公开范围内的整数`)
    if (field.enum && !field.enum.includes(item)) throw new Error(`${key} 不支持该值`)
  }
  return value
}
