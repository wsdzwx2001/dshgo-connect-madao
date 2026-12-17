// 思考档位：不再按模型写死规则，也不依赖网关声明；所有模型统一给这四档。
// 顺序：不思考(off) → 低(low) → 高(high) → 最高(max)。
// off 发给网关时转成 none，其余档位的 wire 值就是档位名本身。

/** DSH / llm-pi-ai 认的档位白名单，顺序即升档顺序。 */
export const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** 所有模型默认的四档：不思考 / 低 / 高 / 最高。 */
export const DEFAULT_EFFORTS = Object.freeze({ off: 'none', low: 'low', high: 'high', max: 'max' })

/**
 * 算一个模型的 reasoningEfforts。
 *
 * 以前这里有按模型 id 写死的规则表和网关声明兜底；现在不管模型是谁、网关怎么声明，
 * 一律返回同一组四档，给模型选择器一个稳定结果。
 */
export function effortsFor() {
  return { ...DEFAULT_EFFORTS }
}

/** 给面板/日志用的一句话说明。 */
export function describeEfforts() {
  const names = { off: '不思考', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }
  return Object.keys(DEFAULT_EFFORTS).map((level) => names[level] ?? level).join('/')
}
