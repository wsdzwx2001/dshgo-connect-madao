// 思考档位：不再有按模型写死的规则表，所有模型统一四档。
import assert from 'node:assert/strict'
import { DEFAULT_EFFORTS, VALID_EFFORTS, describeEfforts, effortsFor } from '../lib/efforts.js'

const EXPECTED = { off: 'none', low: 'low', high: 'high', max: 'max' }

// 1. 默认四档固定且顺序正确：不思考 / 低 / 高 / 最高
assert.deepEqual(Object.keys(DEFAULT_EFFORTS), ['off', 'low', 'high', 'max'], '默认四档就这四档')
assert.deepEqual(DEFAULT_EFFORTS, EXPECTED)
assert.equal(describeEfforts(), '不思考/低/高/最高')

// 2. 不管模型是谁、是否传网关声明，结果都一样
for (const id of ['GLM-5.2', 'glm-5.3', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'kimi-k3', 'openpangu-2.0-pro', 'speed', 'brand-new-model']) {
  assert.deepEqual(effortsFor(id, ['minimal', 'medium', 'xhigh'], true), EXPECTED, `${id} 应统一四档`)
  assert.deepEqual(effortsFor(id, [], false), EXPECTED, `${id} 应统一四档`)
  assert.deepEqual(effortsFor(), EXPECTED)
}

// 3. 每次返回新的对象，调用方改动不会污染默认值
const one = effortsFor()
one.off = 'changed'
assert.deepEqual(effortsFor(), EXPECTED)

// 4. 档位名都在 DSH 白名单里；off 发 none，其余发档位名
for (const [level, wire] of Object.entries(EXPECTED)) {
  assert.ok(VALID_EFFORTS.has(level), `档位名必须是 DSH 白名单里的：${level}`)
  assert.equal(wire, level === 'off' ? 'none' : level)
}

console.log('✅ 思考档位统一四档：不思考 / 低 / 高 / 最高')
