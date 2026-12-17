// 原生界面冒烟：用假的 dshGo / configEditor 加载插件，
// 检查状态条、面板数据、凭证表单解析、签到、STS 续期、provider 注册。
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { startMock } from './mock-gateway.mjs'

const MOCK = 8794
const BRIDGE_TOKEN = 'bridge-local'
const AK = 'TESTAKTESTAKTESTAK00'
const SK = 'testSKtestSKtestSKtestSKtestSKtestSK00'
const PATCH = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
const patchBackup = readFileSync(PATCH, 'utf8')
const FAKE_HOME = '/tmp/fakehome-madao'
const CREDS = `${FAKE_HOME}/.config/dshgo-connect-madao/credentials.json`
rmSync(FAKE_HOME, { recursive: true, force: true })
mkdirSync(FAKE_HOME, { recursive: true })
process.env.HOME = FAKE_HOME
delete process.env.MADAO_AK
delete process.env.MADAO_SK

// 拦掉真实 IAM：返回与模拟网关同一套临时凭证，顺便验证 STS 请求确实带了签名。
const realFetch = globalThis.fetch
let iamCalls = 0
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input)
  if (url.includes('iam.cn-north-4.myhuaweicloud.com')) {
    iamCalls++
    assert.match(String(init?.headers?.Authorization ?? ''), /^SDK-HMAC-SHA256 Access=/)
    assert.equal(JSON.parse(init.body).auth.identity.methods[0], 'token')
    return new Response(
      JSON.stringify({ credential: { access: AK, secret: SK, securitytoken: 'test-security-token', expires_at: new Date(Date.now() + 3600e3).toISOString() } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return realFetch(input, init)
}

const mock = await startMock(MOCK)
const regs = { strips: [], handlers: new Map(), panels: new Map() }
let cancelStrip
let emitted
const edits = []
const entry = { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { 'custom-x': { displayName: '自定义', api: 'openai-completions' } } } } }
const fakeEditor = {
  entries: () => [entry],
  canWrite: () => true,
  edit: async (target, change) => {
    const next = await change(structuredClone(target.options.config))
    target.options.config = next
    edits.push(next)
  },
}
const fakeCtx = {
  effect: () => {},
  inject: (names, fn) =>
    fn({
      dshGo: {
        strip: (id, def) => regs.strips.push({ id, def }),
        on: (id, fn2) => regs.handlers.set(id, fn2),
        panel: (id, def) => {
          regs.panels.set(id, def)
          if (id === 'creds') def.data({}, (v) => (globalThis.__creds = v), { locale: 'zh-CN' })
        },
      },
      configEditor: fakeEditor,
    }),
}

const { apply } = await import('../lib/index.js')
// 这一套专测手动签到与面板交互，自动签到关掉以免抢在测试前面领掉；自动签到由 auto-checkin.mjs 覆盖。
const { bridge } = apply(fakeCtx, { port: 8796, gateway: `http://127.0.0.1:${MOCK}`, refreshMs: 250, autoCheckin: false })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// 面板慢动作返回 { pending, result }；这里按宿主的行为把 result 跑完。
const runAction = async (pendingOrPromise) => {
  const value = await pendingOrPromise
  if (value && typeof value === 'object' && value.pending) {
    const controller = new AbortController()
    return value.result(controller.signal)
  }
  return value
}

try {
  await wait(400)
  // 只保留状态条 + 面板，不再注册输入框胶囊
  assert.equal(regs.strips.length, 1)
  assert.equal(regs.handlers.size, 0, '不应再有胶囊处理器')
  const panel = regs.panels.get('madao')
  const credsPanel = regs.panels.get('creds')
  assert.ok(panel && credsPanel, '应有两个面板')
  const strip = regs.strips[0].def
  const snapshot = () => new Promise((resolve) => panel.data({}, resolve, { locale: 'zh-CN' }))
  const emitStrip = () => strip({}, (v) => (emitted = v), { locale: 'zh-CN' })

  // 主面板不再放凭证表单（表单在「码道凭证」页），只留入口按钮
  const mainView = JSON.stringify(panel.view({}, { locale: 'zh-CN' }))
  assert.ok(!mainView.includes('"form"'), '主面板不应再有凭证表单')
  assert.ok(mainView.includes('自动签到') && mainView.includes('"autoCheckin"'), '主面板应有自动签到开关')
  const credsView = JSON.stringify(credsPanel.view({}, { locale: 'zh-CN' }))
  assert.ok(credsView.includes('"maxLength":128') && credsView.includes('"maxLength":256'), '凭证页保留长度提示')

  // 未配凭证：状态条说人话，面板数据不崩，也没有多余提示条
  emitStrip()
  assert.equal(emitted.text, '码道 未就绪')
  assert.equal(emitted.tone, 'warn')
  const empty = await snapshot()
  assert.equal(empty.statusText, '未配置凭证')
  assert.equal(empty.source, '未配置')
  assert.equal(empty.remain, '-')
  assert.equal(panel.view({}, { locale: 'zh-CN' }).children.at(-1).items.length, 0, '未拉取模型时不应有内置模型行')
  assert.equal(edits.length, 0, '启动阶段不应写 provider（避免 HMR nested）')

  // 自检失败 / 凭证错误 / 端口占用都应如实显示
  bridge.state.test = { ok: false, steps: [{ name: '额度', ok: false, detail: '额度接口无返回' }], at: Date.now() }
  assert.equal((await snapshot()).statusText, '自检失败')
  emitStrip()
  assert.match(emitted.text, /自检失败/)
  bridge.state.test = null
  bridge.state.error = '凭证文件内容不对：缺少 ak / sk'
  assert.equal((await snapshot()).statusText, '凭证错误')
  assert.match((await snapshot()).errorText, /凭证文件内容不对/)
  bridge.state.error = null
  bridge.state.listenError = 'listen EADDRINUSE: address already in use'
  assert.equal((await snapshot()).statusText, '桥接端口被占用')
  emitStrip()
  assert.match(emitted.text, /端口被占用/)
  bridge.state.listenError = null

  // 凭证表单：嵌套 / 扁平 / 再嵌套三种结构都要能读出来
  const save = (value) => credsPanel.actions.save({}, { value })
  let sr = await save({ values: { akInput: AK, skInput: SK } })
  assert.match(sr.toast, /已保存/)
  assert.deepEqual(JSON.parse(readFileSync(CREDS, 'utf8')), { ak: AK, sk: SK })
  sr = await save({ ak: AK, sk: SK })
  assert.match(sr.toast, /已保存/)
  sr = await save({ data: { akInput: AK, skInput: SK } })
  assert.match(sr.toast, /已保存/)
  sr = await save({ nonsense: 'x' })
  assert.match(sr.toast, /没读到 AK\/SK/)
  await wait(2500)
  // 保存后凭证页本身也要更新（这次修的 bug）
  const credsNow = globalThis.__creds
  assert.equal(credsNow?.source, '已配置', JSON.stringify(credsNow))
  assert.match(String(credsNow?.ak), /^TEST…AK00$/)
  assert.equal(credsNow?.statusText, '就绪')
  assert.equal('akInput' in credsNow, false, '刷新凭证页不应显式清空输入')
  assert.equal(
    readdirSync(`${FAKE_HOME}/.config/dshgo-connect-madao`).some((name) => name.includes('.tmp-')),
    false,
    '凭证/模型文件不应留下临时文件',
  )

  // 状态条：已连上且今日可签到
  emitStrip()
  assert.match(emitted.text, /^码道 可签到( · 剩 380)?$/, JSON.stringify(emitted))
  assert.equal(emitted.tone, 'info')

  // 模型默认全部关闭：拉到了清单但不写 provider，需要手动启用
  assert.equal(edits.length, 0, '默认全部关闭时不应写 provider')
  const viewNow = () => panel.view({}, { locale: 'zh-CN', protocol: 1 })
  let rows = viewNow().children.at(-1).items
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => r.trailing === '已停用'), '新拉到的模型默认全部停用')
  assert.ok(rows.every((r) => r.tone === 'warn'), '已停用应使用橙色语义警告色')
  const act = (id) => panel.actions[`model:${id}`]
  const modelPrefsPath = `${FAKE_HOME}/.config/dshgo-connect-madao/models.json`
  // 模拟网关实时声明的档位：mock-fast 低/高/最高，mock-pro 高/最高（不补 off）
  const EFFORTS_FAST = { low: 'low', high: 'high', max: 'max' }
  const EFFORTS_PRO = { high: 'high', max: 'max' }

  // 启用 mock-fast：provider 只出现这一个模型，档位按网关声明
  let tr = await act('mock-fast')()
  assert.match(tr.toast, /已启用 Mock-Fast/)
  await wait(700)
  assert.equal(edits.at(-1).providers['madao-go'].models.length, 1)
  assert.deepEqual(edits.at(-1).providers['madao-go'].models[0].reasoningEfforts, EFFORTS_FAST)
  assert.deepEqual(JSON.parse(readFileSync(modelPrefsPath, 'utf8')), { enabled: ['mock-fast'] })
  rows = viewNow().children.at(-1).items
  assert.equal(rows.find((r) => r.subtitle.startsWith('mock-fast')).trailing, '已启用')
  assert.equal(rows.find((r) => r.subtitle.startsWith('mock-fast')).tone, 'good')
  assert.equal(rows.find((r) => r.subtitle.startsWith('mock-pro')).trailing, '已停用')

  // 两个都启用：provider 保留原有自定义 provider，码道模型来自网关
  tr = await act('mock-pro')()
  assert.match(tr.toast, /已启用 Mock-Pro/)
  await wait(700)
  assert.equal(edits.at(-1).providers['madao-go'].models.length, 2)
  assert.deepEqual(edits.at(-1).providers['madao-go'].models.map((m) => m.reasoningEfforts), [EFFORTS_FAST, EFFORTS_PRO])
  const providers = edits.at(-1).providers
  assert.equal(providers['custom-x'].displayName, '自定义')
  assert.equal(providers['madao-go'].baseURL, 'http://127.0.0.1:8796/v1')
  assert.deepEqual(JSON.parse(readFileSync(modelPrefsPath, 'utf8')), { enabled: ['mock-fast', 'mock-pro'] })

  // 停用 mock-fast 再停用 mock-pro：没有启用模型时 provider 应从 profile 移除
  tr = await act('mock-fast')()
  assert.match(tr.toast, /已停用 Mock-Fast/)
  await wait(700)
  assert.equal(edits.at(-1).providers['madao-go'].models.length, 1)
  tr = await act('mock-pro')()
  assert.match(tr.toast, /已停用 Mock-Pro/)
  await wait(700)
  assert.equal(edits.at(-1).providers['madao-go'], undefined, '全部停用后 provider 应被移除')
  assert.deepEqual(JSON.parse(readFileSync(modelPrefsPath, 'utf8')), { enabled: [] })

  // 恢复两个都启用，供后面继续测试
  tr = await act('mock-fast')()
  assert.match(tr.toast, /已启用 Mock-Fast/)
  tr = await act('mock-pro')()
  assert.match(tr.toast, /已启用 Mock-Pro/)
  await wait(700)
  assert.equal(edits.at(-1).providers['madao-go'].models.length, 2)
  console.log('模型开关：默认全部停用 / 启用后写 provider / 全部停用后移除 provider')

  // 签到：可领 → 成功 → 再签提示已签
  let out = await runAction(panel.actions.checkin())
  assert.match(out.toast, /签到成功 \+10/, JSON.stringify(out))
  assert.equal(bridge.state.checkin.status, 'CONFIRMED')
  assert.equal(bridge.state.checkin.claimable, false, '签完不该再显示可签到')
  emitStrip()
  assert.doesNotMatch(emitted.text, /可签到/)
  out = await runAction(panel.actions.checkin())
  assert.match(out.toast, /今日已签到/, JSON.stringify(out))
  const after = await snapshot()
  assert.equal(after.source, '已配置')
  assert.equal(after.checkin, '已到账')
  assert.equal(after.checkinReward, '10 积分')
  emitStrip()
  assert.equal(emitted.text, '码道 剩 380', '签完应回到额度')
  assert.equal(emitted.tone, 'good')

  // 自动签到开关：面板切换要落盘（本套用例显式关掉，默认值由 auto-checkin.mjs 覆盖）
  assert.equal((await snapshot()).autoCheckin, '已关闭')
  let tr2 = await panel.actions.autoCheckin()
  assert.match(tr2.toast, /已开启/)
  assert.equal(bridge.state.autoCheckin, true)
  const settingsPath = `${FAKE_HOME}/.config/dshgo-connect-madao/settings.json`
  assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).autoCheckin, true)
  assert.equal((await snapshot()).autoCheckin, '已开启')
  tr2 = await panel.actions.autoCheckin()
  assert.match(tr2.toast, /已关闭/)
  assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).autoCheckin, false)
  assert.equal(bridge.state.autoCheckin, false)
  console.log('自动签到开关：面板切换 + settings.json 落盘')

  // 关思考被网关拒绝：自动去掉 off 档并用默认思考重发
  const off = await fetch('http://127.0.0.1:8796/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: JSON.stringify({ model: 'mock-fast', stream: false, strength: 'off', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(off.status, 200, '关思考被拒不等于对话失败')
  assert.equal((await off.json()).choices[0].message.content, '你好，mock-fast。第二段。')
  assert.ok(bridge.state.noOff.has('mock-fast'), '本次运行内应记住该模型关不掉思考')
  await wait(700)
  const profileModels = edits.at(-1).providers['madao-go'].models
  // 档位按网关声明，不因为运行时"学到的"结果改 provider
  assert.deepEqual(profileModels.find((m) => m.id === 'mock-pro')?.reasoningEfforts, EFFORTS_PRO)
  assert.deepEqual(profileModels.find((m) => m.id === 'mock-fast')?.reasoningEfforts, EFFORTS_FAST, '按网关声明的档位')
  // 已知关不掉之后，同一次运行里不再发 none 去撞网关：上游只该收到 1 次
  mock.seen.length = 0
  const offAgain = await fetch('http://127.0.0.1:8796/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: JSON.stringify({ model: 'mock-fast', stream: false, strength: 'off', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(offAgain.status, 200)
  await offAgain.text()
  const againCalls = mock.seen.filter((r) => r.path === '/api/v2/chat/completions')
  assert.equal(againCalls.length, 1, '已知关不掉时不应再发一次 none')
  assert.equal(againCalls[0].reasoningEffort, undefined, '应直接不带 reasoning_effort')

  // 面板按钮（测试/同步会同时刷新两个面板，返回的是效果数组）
  const toastOf = (r) => (Array.isArray(r) ? r.find((x) => x.toast)?.toast : r.toast)
  const pendingTest = panel.actions.test()
  assert.equal(pendingTest.pending.timeoutMs, 60_000)
  const testEff = await runAction(pendingTest)
  assert.match(toastOf(testEff), /五项全绿/)
  assert.equal(bridge.state.test.ok, true)
  assert.equal((await panel.actions.openCreds()).open, 'panel:creds')
  assert.match(toastOf(await runAction(panel.actions.sync())), /已拉到 2 个模型/)

  // 额度自动刷新：不再有按钮，靠桥接定时拉
  const creditCalls = () => mock.seen.filter((r) => r.path === '/snap-manager/v1/statistics/plugin').length
  await wait(300)
  const before = creditCalls()
  await wait(700)
  assert.ok(creditCalls() > before, `额度应自动刷新（${before} → ${creditCalls()}）`)
  assert.equal(bridge.status().credit.remain, 380)
  console.log('额度自动刷新：', before, '→', creditCalls(), '次')

  // STS 到期后自动续期并重建客户端
  bridge.state.sts.value.expiresAt = new Date(Date.now() - 1000).toISOString()
  const iamBefore = iamCalls
  const chat = await fetch('http://127.0.0.1:8796/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: JSON.stringify({ model: 'mock-fast', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(chat.status, 200)
  assert.equal((await chat.json()).choices[0].message.content, '你好，mock-fast。第二段。')
  assert.ok(iamCalls > iamBefore, 'STS 过期后应重新换一次')

  // 额度刷新也必须先续期，而不是拿过期 STS 失败后保留旧数字
  bridge.state.sts.value.expiresAt = new Date(Date.now() - 1000).toISOString()
  const iamBeforeCredit = iamCalls
  await bridge.refreshCredit()
  assert.ok(iamCalls > iamBeforeCredit, '额度刷新前应续期 STS')
  assert.equal(bridge.status().credit.remain, 380)

  console.log('\n✅ 原生界面冒烟通过：状态条 / 面板 / 凭证表单 / 签到 / provider / STS 续期')
} finally {
  cancelStrip?.()
  writeFileSync(PATCH, patchBackup, 'utf8') // 兜底：确认测试没有意外改写静态 patch
  await bridge.close().catch(() => {})
  await mock.close()
}
cancelStrip = null
process.exit(0)
