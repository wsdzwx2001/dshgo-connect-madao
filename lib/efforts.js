// 思考档位完全采用网关 thinking-variants 的声明，不内置默认值；空声明 = 无思考档。

/** DSH / llm-pi-ai 认的档位白名单。 */
export const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** 整理网关声明的 strengths（保留顺序、去重）。 */
export function normalizeStrengths(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const level = raw === 'none' ? 'off' : raw
    if (typeof level === 'string' && VALID_EFFORTS.has(level) && !out.includes(level)) out.push(level)
  }
  return out
}

/** 生成 reasoningEfforts；无档位时返回 false。 */
export function effortsFor(strengths) {
  const levels = normalizeStrengths(strengths)
  if (levels.length === 0) return false
  const out = {}
  for (const level of levels) out[level] = level === 'off' ? 'none' : level
  return out
}

/** 生成可读的档位说明。 */
export function describeEfforts(strengths) {
  const efforts = effortsFor(strengths)
  if (!efforts) return '无思考档'
  const names = { off: '不思考', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }
  return Object.keys(efforts).map((level) => names[level] ?? level).join('/')
}
