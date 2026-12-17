// 回归：启动阶段不写 provider；等 App 的 strip 请求到来后，再由 host 上下文补写一次，
// 这样既有升级迁移（off:null → off:none），又不会撞上 apply 的 HMR 事务。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { startMock } from './mock-gateway.mjs'

const HOME = '/tmp/bootstrap-madao'
rmSync(HOME, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
process.env.HOME = HOME
process.env.MADAO_AK = 'TESTAKTESTAKTESTAK00'
process.env.MADAO_SK = 'testSKtestSKtestSKtestSKtestSKtestSK00'
process.env.MADAO_SECURITY_TOKEN = 'test-security-token'
// 模型默认全部关闭；这套用例预先启用两个模型，验证启动补写 provider。
mkdirSync(`${HOME}/.config/dshgo-connect-madao`, { recursive: true })
writeFileSync(`${HOME}/.config/dshgo-connect-madao/models.json`, JSON.stringify({ enabled: ['mock-fast', 'mock-pro'] }))

const mock = await startMock(8805)
const edits = []
const disposers = []
const entry = { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { 'custom-x': { displayName: '自定义', api: 'openai-completions' } } } } }
const editor = {
  entries: () => [entry],
  canWrite: () => true,
  edit: async (target, change) => {
    target.options.config = await change(structuredClone(target.options.config))
    edits.push(structuredClone(target.options.config))
  },
}
let stripDef
let hmrActive = true
const dshGo = {
  strip: (id, def) => {
    assert.equal(id, 'state')
    stripDef = def
  },
  panel: () => {},
  refresh: () => {},
  on: () => {},
}
const ctx = {
  effect: (cb) => disposers.push(cb()),
  get: (name) => (name === 'hmr' ? { executing: { getStore: () => (hmrActive ? true : undefined) } } : undefined),
  inject: (names, fn) => {
    const services = {}
    if (names.includes('dshGo')) services.dshGo = dshGo
    if (names.includes('configEditor')) services.configEditor = editor
    fn(services)
  },
}
const { apply } = await import('../lib/index.js')
const { bridge } = apply(ctx, { port: 8804, gateway: 'http://127.0.0.1:8805', refreshMs: 0 })

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  for (let i = 0; i < 100 && bridge.state.modelsSource !== 'gateway'; i++) await wait(50)
  assert.equal(bridge.state.modelsSource, 'gateway', '启动同步应拿到网关清单')
  await wait(700) // 等 ensureProvider 的 400ms 去抖
  assert.equal(edits.length, 0, 'HMR 事务里启动写入应被跳过')
  assert.ok(stripDef, 'strip 应已注册')

  // 不调用 strip：provider 补写不该依赖状态条是否被渲染（用户可能把它隐藏了）。
  hmrActive = false
  for (let i = 0; i < 100 && edits.length === 0; i++) await wait(100)
  assert.ok(edits.length > 0, 'HMR 结束后应自动补写 provider（不依赖 strip）')
  const profile = edits.at(-1).providers['madao-go']
  assert.equal(profile.models.length, 2)
  // 所有模型统一四档：不思考 / 低 / 高 / 最高
  assert.deepEqual(profile.models.find((m) => m.id === 'mock-pro').reasoningEfforts, { off: 'none', low: 'low', high: 'high', max: 'max' })
  assert.deepEqual(profile.models.find((m) => m.id === 'mock-fast').reasoningEfforts, { off: 'none', low: 'low', high: 'high', max: 'max' })
  console.log('\n✅ 启动迁移回归通过：HMR 中跳过；HMR 结束后自动补写，档位统一四档')
} finally {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {}
  }
  await bridge.close().catch(() => {})
  await mock.close()
}
