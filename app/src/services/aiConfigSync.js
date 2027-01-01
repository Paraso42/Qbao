// AI 配置按字段同步：提示词、提供商、模型等属于账号设置；API Key 仍只留本机。
// 每个用户改过的字段带一个最后写入时间，避免整对象“本地优先”让新设备永远
// 用自己的默认值覆盖云端，也允许两台设备分别修改不同字段。
export const AI_CONFIG_SYNC_FIELDS = Object.freeze([
  'provider', 'model', 'modelByProvider', 'providerOverrides',
  'systemPrompt', 'selfCheck', 'newTopicBeta', 'useServerQueue', 'taskInterval',
  'thinking', 'reasoningEffort',
])

const META_KEY = '_sync'
const NEVER_SYNC = new Set(['apiKey', 'providerKeys', 'apiKeySet', META_KEY])

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function clone(v) {
  if (v === undefined) return undefined
  try { return JSON.parse(JSON.stringify(v)) } catch (e) { return v }
}

function stampOf(value) {
  return (typeof value === 'number' && Number.isFinite(value) && value > 0) ? Math.floor(value) : 0
}

function stampsOf(cfg) {
  const meta = isObject(cfg) && isObject(cfg[META_KEY]) ? cfg[META_KEY] : null
  return meta && isObject(meta.updatedAt) ? meta.updatedAt : {}
}

// 同一毫秒写入也要给下一次本地修改留出更新的时间；跨设备仍以各自时钟为准。
export function touchAiConfigSync(cfg, fields, now = Date.now()) {
  if (!isObject(cfg)) return cfg
  const prev = stampsOf(cfg)
  const next = { ...prev }
  const tick = stampOf(now) || Date.now()
  for (const field of new Set(fields || [])) {
    if (!AI_CONFIG_SYNC_FIELDS.includes(field)) continue
    next[field] = Math.max(tick, stampOf(prev[field]) + 1)
  }
  cfg[META_KEY] = { ...(isObject(cfg[META_KEY]) ? cfg[META_KEY] : {}), updatedAt: next }
  return cfg
}

function compareValue(a, b) {
  let sa = ''
  let sb = ''
  try { sa = JSON.stringify(a) ?? '' } catch (e) { sa = String(a) }
  try { sb = JSON.stringify(b) ?? '' } catch (e) { sb = String(b) }
  return sa <= sb
}

// 有更新时间的新版客户端按字段取较新写入；只用时间戳判定，不比较“看起来是否自定义”。
// 两边都没有时间戳属于升级前的旧数据：优先保留云端已有配置（新设备默认值不能覆盖它），
// 云端没有该字段时才取本机。时间戳相同时按值确定唯一赢家，防止两端来回互推。
export function mergeAiConfig(localCfg, cloudCfg) {
  const local = isObject(localCfg) ? localCfg : {}
  const cloud = isObject(cloudCfg) ? cloudCfg : {}
  const out = isObject(cloudCfg) ? clone(cloud) : {}
  // 防御性删除：即使旧客户端/异常响应传入了密钥，合并结果也绝不把它带回内存或再上传。
  for (const key of NEVER_SYNC) delete out[key]

  const ls = stampsOf(local)
  const cs = stampsOf(cloud)
  const mergedStamps = {}
  for (const field of AI_CONFIG_SYNC_FIELDS) {
    const lHas = Object.prototype.hasOwnProperty.call(local, field) && local[field] !== undefined
    const cHas = Object.prototype.hasOwnProperty.call(cloud, field) && cloud[field] !== undefined
    if (!lHas && !cHas) continue
    const lt = lHas ? stampOf(ls[field]) : 0
    const ct = cHas ? stampOf(cs[field]) : 0
    let takeLocal
    let winnerStamp
    if (lt || ct) {
      if (lt !== ct) takeLocal = lt > ct
      else {
        takeLocal = lHas && cHas && compareValue(local[field], cloud[field])
        if (!lHas) takeLocal = false
        if (!cHas) takeLocal = true
      }
      winnerStamp = takeLocal ? lt : ct
    } else {
      // 旧版无时间戳：云端有值即保留云端；两台设备都已升级后的修改则走上面的时间戳分支。
      takeLocal = !cHas && lHas
      winnerStamp = 0
    }
    if (takeLocal) out[field] = clone(local[field])
    else if (cHas) out[field] = clone(cloud[field])
    if (winnerStamp > 0) mergedStamps[field] = winnerStamp
  }

  // apiKeySet 是“当前设备有没有可用密钥”的派生提示，不能跟着账号云同步。
  out.apiKeySet = local.apiKeySet === true
  // 纯本机的迁移标记/未来新增的本地字段：云端没有时不让同步把本机值抹掉。
  for (const key of Object.keys(local)) {
    if (NEVER_SYNC.has(key) || AI_CONFIG_SYNC_FIELDS.includes(key)) continue
    if (out[key] === undefined && local[key] !== undefined) out[key] = clone(local[key])
  }
  if (Object.keys(mergedStamps).length > 0) out[META_KEY] = { updatedAt: mergedStamps }
  else delete out[META_KEY]
  return out
}
