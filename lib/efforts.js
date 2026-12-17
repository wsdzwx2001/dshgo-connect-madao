// 思考档位：完全采用网关 thinking-variants 的实时声明，不内置任何默认值。
// - 声明非空：按声明的等级给 reasoningEfforts；
// - 声明为空数组：该模型没有思考档，返回 false；
// - 声明缺失 / 拉取失败：由调用方跳过或报错，不猜默认值。
// 网关声明 off 时发给网关的 wire 值是 none，其余档位就是档位名本身。

/** DSH / llm-pi-ai 认的档位白名单，用来过滤网关声明里的非法值。 */
export const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** 把网关声明的 strengths 整理成 DSH 能接受的档位名（保留声明顺序、去重）。 */
export function normalizeStrengths(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const level = raw === 'none' ? 'off' : raw
    if (typeof level === 'string' && VALID_EFFORTS.has(level) && !out.includes(level)) out.push(level)
  }
  return out
}

/**
 * 算一个模型的 reasoningEfforts。
 *
 * @param strengths 网关声明的档位（`thinking-variants` 的 strengths）
 * @returns `false`（明确无思考档）或 `{ off?: 'none', high: 'high', … }`
 */
export function effortsFor(strengths) {
  const levels = normalizeStrengths(strengths)
  if (levels.length === 0) return false
  const out = {}
  for (const level of levels) out[level] = level === 'off' ? 'none' : level
  return out
}

/** 给面板/日志用的一句话说明。 */
export function describeEfforts(strengths) {
  const efforts = effortsFor(strengths)
  if (!efforts) return '无思考档'
  const names = { off: '不思考', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }
  return Object.keys(efforts).map((level) => names[level] ?? level).join('/')
}
