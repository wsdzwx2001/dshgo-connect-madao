// 自动签到回归：连上自动领取、关掉不领、失败退避后恢复、跨天再领、
// 以及 index.js 默认开启并把面板开关落盘。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { startMock } from './mock-gateway.mjs'

const HOME = '/tmp/auto-checkin-madao'
rmSync(HOME, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
process.env.HOME = HOME
process.env.MADAO_AK = 'TESTAKTESTAKTESTAK00'
process.env.MADAO_SK = 'testSKtestSKtestSKtestSKtestSKtestSK00'
process.env.MADAO_SECURITY_TOKEN = 'test-security-token'
delete process.env.MADAO_SECURITY_TOKEN_EXPIRES

const MOCK = 8848
const mock = await startMock(MOCK)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const { createBridge, BRIDGE_TOKEN } = await import('../lib/bridge.js')
const { apply } = await import('../lib/index.js')

const bridges = []
const disposers = []
const make = (port, opts = {}) => {
  const b = createBridge({
    port,
    gateway: `http://127.0.0.1:${MOCK}`,
    refreshMs: 0,
    ...opts,
  })
  bridges.push(b)
  return b
}
const claimCount = () => mock.seen.filter((r) => r.path === '/v1/ops/claim').length

try {
  // ── 1. 自动签到：claimable 时直接领，状态与 /v1/status 都更新 ──
  {
    const b = make(8840, { autoCheckin: true })
    await b.listen()
    assert.equal(await b.connect(), true)
    const r = await b.autoCheckin({ force: true })
    assert.equal(r.claimed, true, '自动签到应领取成功')
    assert.equal(b.status().checkin.status, 'CONFIRMED')
    assert.equal(b.status().checkin.claimable, false)
    assert.ok(b.status().autoCheckinAt > 0, '应记录上次自动领取时间')
    assert.equal(b.status().autoCheckinFailures, 0)

    const res = await fetch('http://127.0.0.1:8840/v1/status', { headers: { authorization: `Bearer ${BRIDGE_TOKEN}` } })
    const status = await res.json()
    assert.equal(status.autoCheckin, true, '/v1/status 应带自动签到开关')
    assert.equal(status.checkin.status, 'CONFIRMED')
    console.log('· 自动签到：连上后 claimable 直接领取，状态接口同步')

    // 已领过：再跑一次不该再打 claim
    const before = claimCount()
    const again = await b.autoCheckin({ force: true })
    assert.equal(again.claimed, undefined)
    assert.equal(claimCount(), before, '不可领取时不该再发 claim')
    console.log('· 自动签到：今日已领不重复请求')
  }

  // ── 2. 关掉不领；打开后马上领；关掉后又停 ────────────────────
  {
    const b = make(8841, { autoCheckin: false })
    await b.listen()
    assert.equal(await b.connect(), true)
    mock.resetCheckin()
    const before = claimCount()
    const r = await b.autoCheckin({ force: true })
    assert.equal(r, null, '关掉时 autoCheckin 应直接返回')
    assert.equal(claimCount(), before, '关掉时不该发 claim')

    await b.refreshCheckin({ force: true })
    assert.equal(b.status().checkin.claimable, true, '关掉自动签到时仍能查到可领')

    assert.equal(b.setAutoCheckin(true), true)
    const on = await b.autoCheckin({ force: true })
    assert.equal(on.claimed, true, '打开后应立即领取')
    assert.equal(claimCount(), before + 1)

    mock.resetCheckin()
    b.setAutoCheckin(false)
    const after = claimCount()
    await b.autoCheckin({ force: true })
    assert.equal(claimCount(), after, '重新关掉后不该再领')
    console.log('· 自动签到：开关能即时停/启，关着只查不领')
  }

  // ── 3. 领取失败：记错误 + 退避；过退避后不 force 也能恢复 ─────
  {
    const b = make(8842, { autoCheckin: true, autoCheckinBaseMs: 5_000 })
    await b.listen()
    assert.equal(await b.connect(), true)
    mock.resetCheckin()
    mock.control.claimFailures = 1
    const before = claimCount()
    const t0 = Date.now()
    await b.autoCheckin({ force: true })
    assert.ok(b.status().autoCheckinFailures >= 1, '失败应记账')
    assert.ok(b.status().autoNextAt >= t0, '失败应排下一次重试时间')
    assert.match(String(b.status().checkinError), /HTTP 500/, '错误要能看见')
    assert.equal(b.status().checkin.claimable, true, '失败不该把可领状态抹掉')

    // 退避期内不重试：claim 次数不变
    await b.autoCheckin()
    assert.equal(claimCount(), before + 1, '退避期内不该再打 claim')

    // 把“下次重试时间”拨到过去，模拟轮询到点：不用 force 也应恢复
    b.state.autoNextAt = Date.now() - 1
    const ok = await b.autoCheckin()
    assert.equal(ok.claimed, true, '退避结束后应重试成功')
    assert.equal(b.status().autoCheckinFailures, 0, '成功后清零')
    assert.equal(b.status().autoNextAt, undefined)
    assert.equal(b.status().checkin.status, 'CONFIRMED')
    assert.equal(b.status().checkinError, null)
    console.log('· 自动签到：失败退避、到点重试、成功后清零')
  }

  // ── 4. 跨天：同一天领过后，网关重新可领时还能再领 ─────────────
  {
    const b = make(8843, { autoCheckin: true })
    await b.listen()
    assert.equal(await b.connect(), true)
    mock.resetCheckin()
    assert.equal((await b.autoCheckin({ force: true })).claimed, true)
    mock.resetCheckin() // 模拟过了零点
    const next = await b.autoCheckin({ force: true })
    assert.equal(next.claimed, true, '跨天后应再次领取')
    console.log('· 自动签到：跨天重新可领时会再领')
  }

  // ── 5. index.js：默认开启，面板开关落盘到 settings.json ────────
  {
    const panels = new Map()
    const fakeCtx = {
      effect: (cb) => disposers.push(cb()),
      get: () => undefined,
      inject: (names, fn) => {
        const services = {}
        if (names.includes('dshGo')) {
          services.dshGo = {
            strip: () => {},
            panel: (id, def) => panels.set(id, def),
            refresh: () => {},
          }
        }
        fn(services)
      },
    }
    const { bridge: b } = apply(fakeCtx, { port: 8844, gateway: `http://127.0.0.1:${MOCK}`, refreshMs: 0 })
    bridges.push(b)
    assert.equal(b.state.autoCheckin, true, '没有 settings.json 时默认开启')

    const panel = panels.get('madao')
    assert.ok(panel?.actions?.autoCheckin, '面板应有自动签到开关动作')
    const off = panel.actions.autoCheckin()
    assert.match(off.toast, /已关闭/)
    assert.equal(b.state.autoCheckin, false)
    const saved = JSON.parse(readFileSync(`${HOME}/.config/dshgo-connect-madao/settings.json`, 'utf8'))
    assert.equal(saved.autoCheckin, false, '开关应落盘')

    const on = panel.actions.autoCheckin()
    assert.match(on.toast, /已开启/)
    assert.equal(b.state.autoCheckin, true)
    assert.equal(JSON.parse(readFileSync(`${HOME}/.config/dshgo-connect-madao/settings.json`, 'utf8')).autoCheckin, true)
    console.log('· 默认设置：自动签到默认开启，面板切换落盘')
  }

  console.log('\n✅ 自动签到回归通过：自动领取 / 开关即时生效 / 失败退避恢复 / 跨天再领 / 默认开启')
} finally {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {}
  }
  for (const b of bridges) await b.close().catch(() => {})
  await mock.close()
}
