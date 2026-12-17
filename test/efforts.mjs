// 思考档位：完全采用网关声明的 strengths，不再有任何默认档位。
import assert from 'node:assert/strict'
import { VALID_EFFORTS, describeEfforts, effortsFor, normalizeStrengths } from '../lib/efforts.js'

// 1. 声明为空数组 / 缺失：明确无思考档，不补默认档位
assert.equal(effortsFor([]), false)
assert.equal(effortsFor(undefined), false)
assert.equal(effortsFor(null), false)
assert.equal(effortsFor(['bogus', 42]), false, '全是非法值时不猜默认档')
assert.equal(describeEfforts([]), '无思考档')

// 2. 按网关声明的实际列表生成，保留声明顺序，不自动添加 off
assert.deepEqual(effortsFor(['high', 'max']), { high: 'high', max: 'max' })
assert.deepEqual(effortsFor(['low', 'high', 'max']), { low: 'low', high: 'high', max: 'max' })
assert.deepEqual(effortsFor(['low', 'high', 'max', 'high']), { low: 'low', high: 'high', max: 'max' })
assert.equal('off' in effortsFor(['low', 'high', 'max']), false, '网关没声明 off 就不加')

// 3. 网关声明 off / none 时映射到 DSH 的 off，wire 值发 none
assert.deepEqual(effortsFor(['off', 'low', 'high', 'max']), { off: 'none', low: 'low', high: 'high', max: 'max' })
assert.deepEqual(effortsFor(['none', 'high']), { off: 'none', high: 'high' })

// 4. 非法值和重复值被过滤；合法值都落在 DSH 白名单里
assert.deepEqual(normalizeStrengths(['high', 'bogus', 'high', 42]), ['high'])
for (const level of normalizeStrengths(['off', 'low', 'high', 'max'])) {
  assert.ok(VALID_EFFORTS.has(level), `档位名必须是 DSH 白名单里的：${level}`)
}

// 5. 每次返回新对象
const one = effortsFor(['high'])
one.high = 'changed'
assert.deepEqual(effortsFor(['high']), { high: 'high' })

// 6. 说明文字按实际声明
assert.equal(describeEfforts(['low', 'high', 'max']), '低/高/最高')
assert.equal(describeEfforts(['high', 'max']), '高/最高')
assert.equal(describeEfforts(['off', 'low', 'high', 'max']), '不思考/低/高/最高')

console.log('✅ 思考档位按网关声明：空数组无档位 / 非空按声明 / 无默认预设')
