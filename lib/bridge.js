// 码道（CodeArts Agent）→ 本机 OpenAI 兼容桥。
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { completeKeyExchange, createEcdhPair, decryptChunk, encryptRequest, signGateway, signIam } from './crypto.js'
import { effortsFor, normalizeStrengths } from './efforts.js'

export const PORT = 8766
export const PROVIDER = 'madao-go'
/** 运行中模块的版本；/healthz 用它确认引擎确实加载了新代码。 */
export const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()
const GATEWAY = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const CHAT_PATH = '/api/v2/chat/completions'
const KEY_PATH = '/api/v1/security/key-exchange'
const IAM_HOST = 'iam.cn-north-4.myhuaweicloud.com'
const IAM_PATH = '/v3.0/OS-CREDENTIAL/securitytokens'
const IDENTITY = { pluginName: 'codemate_vscode', pluginVersion: '26.11.100', ideName: 'VSCode', ideVersion: '26.11.100' }
const REFRESH_MARGIN_MS = 300_000
/** 网关收的是 base64 密文，约为明文的 4/3；留 7MB 明文避免 10MB 网关上限被撞穿。 */
const BODY_LIMIT = 7 * 1024 * 1024
const GATEWAY_BODY_LIMIT = 10 * 1024 * 1024
/** 只读接口（IAM / 模型 / 额度 / 签到 / 心跳）的应用层超时。 */
const META_TIMEOUT_MS = 20_000
/** 本机桥的 Bearer 值；provider 配置里用的也是它。 */
export const BRIDGE_TOKEN = 'bridge-local'

/** 给只读请求加超时；有父 signal 时合并，父级取消也能立刻中断。 */
const requestSignal = (signal, ms = META_TIMEOUT_MS) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

const log = (...args) => console.log('[dshgo-connect-madao]', ...args)

// ── 凭证 ────────────────────────────────────────────────────
const CRED_DIR = join(homedir(), '.config', 'dshgo-connect-madao')
export const CRED_PATH = join(CRED_DIR, 'credentials.json')
const LEGACY_PATHS = [join(homedir(), '.config', 'dsh-connect-madao', 'credentials.json'), join(homedir(), '.dsh-connect-madao', 'credentials.json')]

// ── 模型清单缓存 ────────────────────────────────────────────
/** 上次成功同步的模型清单缓存。 */
export const MODEL_CACHE_PATH = join(CRED_DIR, 'models-cache.json')

const modelFrom = (m) => ({
  id: String(m.id),
  name: String(m.name || m.id),
  context: Number(m.context),
  maxOutput: Number(m.maxOutput),
  images: m.images === true,
  ratio: typeof m.ratio === 'string' ? m.ratio : undefined,
  strengths: normalizeStrengths(m.strengths),
  defaultStrength: typeof m.defaultStrength === 'string' ? m.defaultStrength : undefined,
})

function readModelCache(path) {
  if (!path) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const list = Array.isArray(raw?.models) ? raw.models : []
    const models = list
      .filter((m) => m && typeof m.id === 'string' && m.id && Number.isFinite(m.context) && m.context > 0 && Number.isFinite(m.maxOutput) && m.maxOutput > 0)
      .map(modelFrom)
    return models.length > 0 ? { models, at: Number(raw?.at) || 0 } : null
  } catch {
    return null
  }
}

/** 清单没变就不重写。 */
async function writeModelCache(path, models, previous = null) {
  if (!path) return
  if (previous && JSON.stringify(previous) === JSON.stringify(models)) return
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    await mkdir(CRED_DIR, { recursive: true, mode: 0o700 })
    await writeFile(tmp, `${JSON.stringify({ at: Date.now(), models })}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  } catch (err) {
    log('模型清单缓存写入失败：', String(err?.message ?? err).slice(0, 120))
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

function parseCred(raw, where) {
  const ak = raw.ak ?? raw.accessKeyId
  const sk = raw.sk ?? raw.secretAccessKey
  if (!ak || !sk) throw new Error(`${where} 里缺少 ak / sk`)
  const securityToken = raw.securityToken ?? raw.security_token ?? raw.token
  const expiresAt = raw.expiresAt ?? raw.expires_at
  return {
    ak: String(ak).trim(),
    sk: String(sk).trim(),
    ...(securityToken ? { securityToken: String(securityToken) } : {}),
    ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
  }
}

/** 环境变量优先，其次新路径和旧插件路径。 */
export async function loadCredentials() {
  const ak = process.env.MADAO_AK?.trim()
  const sk = process.env.MADAO_SK?.trim()
  if (ak && sk) {
    const token = process.env.MADAO_SECURITY_TOKEN?.trim()
    const expiresAt = process.env.MADAO_SECURITY_TOKEN_EXPIRES?.trim()
    return { key: { ak, sk, ...(token ? { securityToken: token } : {}), ...(token && expiresAt ? { expiresAt } : {}) }, source: '环境变量' }
  }
  // 坏文件不挡后续兼容路径。
  const errors = []
  for (const path of [CRED_PATH, ...LEGACY_PATHS]) {
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    try {
      return { key: parseCred(JSON.parse(text), path), source: '凭证文件' }
    } catch (err) {
      errors.push(`${path} 内容不对：${err?.message ?? err}`)
    }
  }
  if (errors.length > 0) throw new Error(errors.join('；'))
  throw new Error('还没有码道凭证。打开「dshgo-connect-madao」面板，在「凭证设置」里填 AK/SK 后保存。')
}

export async function saveCredentials(ak, sk) {
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${CRED_PATH}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(tmp, JSON.stringify({ ak, sk }, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, CRED_PATH)
    await chmod(CRED_PATH, 0o600)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  return CRED_PATH
}

// ── IAM → STS ───────────────────────────────────────────────
async function getSts(ak, sk, durationSeconds = 3600, signal) {
  const body = JSON.stringify({ auth: { identity: { methods: ['token'], token: { duration_seconds: durationSeconds } } } })
  const headers = signIam({ method: 'POST', host: IAM_HOST, path: `${IAM_PATH}/`, contentType: 'application/json;charset=utf8', body, ak, sk })
  const res = await fetch(`https://${IAM_HOST}${IAM_PATH}`, { method: 'POST', headers, body, signal: requestSignal(signal) })
  const text = await res.text()
  if (!res.ok) throw new Error(`换 STS 失败：HTTP ${res.status} ${text.slice(0, 200)}`)
  const cred = JSON.parse(text).credential
  if (!cred?.access || !cred?.secret || !cred?.securitytoken) throw new Error('IAM 响应里没有 credential')
  // 缺 expires_at 时给一个有限期。
  const parsed = Date.parse(cred.expires_at ?? '')
  const expiresAt = Number.isFinite(parsed) ? cred.expires_at : new Date(Date.now() + Math.max(60, durationSeconds - 600) * 1000).toISOString()
  return { ak: cred.access, sk: cred.secret, securityToken: cred.securitytoken, expiresAt }
}

class StsCache {
  constructor(ak, sk) {
    this.ak = ak
    this.sk = sk
    this.value = null
    this.pending = null
  }
  expiring() {
    const t = Date.parse(this.value?.expiresAt ?? '')
    if (!Number.isFinite(t)) return Boolean(this.value)
    return Date.now() > t - 600_000
  }
  /** 下次强制换 STS。 */
  invalidate() {
    this.value = null
  }
  async get(signal) {
    if (this.value && !this.expiring()) return this.value
    if (!this.pending) {
      this.pending = getSts(this.ak, this.sk, 3600, signal)
        .then((v) => (this.value = v))
        .finally(() => (this.pending = null))
    }
    return this.pending
  }
}

// ── 网关客户端 ──────────────────────────────────────────────
const sha = (v) => createHash('sha256').update(v).digest('hex')

class Client {
  constructor({ gateway, credentials, sessionSeed }) {
    this.gateway = (gateway || GATEWAY).replace(/\/+$/, '')
    this.creds = credentials
    // 会话 id 固定复用；种子用长期 AK，不能用会轮换的 STS 临时 AK。
    this.sessionId = `madao-${sha(sessionSeed || credentials.ak || 'default').slice(0, 16)}`
    this.key = null
    this.negotiating = null
  }

  /** 可中断、可限时的协商；并发调用复用同一次。 */
  async negotiateWith(signal) {
    if (this.key && Date.now() < this.key.expiresAt - REFRESH_MARGIN_MS) return this.key
    if (!this.negotiating) {
      this.negotiating = this.negotiate(signal).finally(() => (this.negotiating = null))
    }
    return this.negotiating
  }

  async negotiate(signal) {
    const url = new URL(this.gateway + KEY_PATH)
    const pair = createEcdhPair()
    const body = JSON.stringify({ clientPublicKey: pair.publicKeyB64, sessionId: randomUUID().replace(/-/g, ''), timestamp: Date.now() })
    const headers = signGateway({ method: 'POST', url, contentType: 'application/json', body, credentials: this.creds })
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'User-Agent': `codearts/${IDENTITY.ideVersion}` },
      body,
      signal: requestSignal(signal),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`密钥协商失败：HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ''}`)
    }
    const json = await res.json()
    if (!json.keyId || !json.serverPublicKey) throw new Error('密钥协商响应不完整')
    this.key = completeKeyExchange(pair, json.serverPublicKey, json.keyId, json.expiresIn ?? 7200)
    return this.key
  }

  async _signed(url, { method, contentType, body = '', bodyBytes }) {
    return signGateway({ method, url, contentType, body, bodyBytes, credentials: this.creds })
  }

  identityHeaders() {
    return {
      'Agent-Type': 'PromptCenter',
      'x-language': 'zh-cn',
      'plugin-name': IDENTITY.pluginName,
      'plugin-version': IDENTITY.pluginVersion,
      'ide-name': IDENTITY.ideName,
      'ide-version': IDENTITY.ideVersion,
    }
  }

  /** 加密对话，返回已解密的 SSE 文本流。 */
  async chat(payload, signal) {
    const session = await this.negotiateWith()
    const url = new URL(this.gateway + CHAT_PATH)
    const ts = Date.now()
    const { body, headers: enc } = encryptRequest(session, Buffer.from(JSON.stringify(payload), 'utf8'), 'POST', CHAT_PATH, ts)
    const signed = await this._signed(url, { method: 'POST', contentType: enc['Content-Type'], bodyBytes: body })
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...signed,
        ...enc,
        Accept: 'text/event-stream',
        'X-Encrypt-Capable': 'sm4-gcm',
        'User-Agent': 'ai-sdk/provider-utils/4.0.21 runtime/bun/1.3.14',
        ...this.identityHeaders(),
        'user-session-id': this.sessionId,
        'user-msg-id': randomUUID(),
      },
      body,
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let plain = text.slice(0, 300)
      try {
        plain = decryptChunk(session, text.trim(), 0).slice(0, 600)
      } catch {}
      throw new Error(`对话请求失败：HTTP ${res.status} ${plain}`)
    }
    if (res.headers.get('x-encrypt-algo') !== 'sm4-gcm') return res.body
    return decryptStream(res.body, session)
  }

  async getJson(path, signal) {
    const url = new URL(this.gateway + path)
    const headers = await this._signed(url, { method: 'GET' })
    const res = await fetch(url, {
      headers: { ...headers, 'User-Agent': `codearts/${IDENTITY.ideVersion}`, ...this.identityHeaders() },
      signal: requestSignal(signal),
    })
    if (!res.ok) {
      // 4xx 响应体往往是唯一的原因说明。
      const text = await res.text().catch(() => '')
      throw new Error(`GET ${path} 失败：HTTP ${res.status}${text ? ` ${text.slice(0, 300)}` : ''}`)
    }
    return res.json()
  }

  async postJson(path, payload, signal) {
    const url = new URL(this.gateway + path)
    const body = JSON.stringify(payload)
    const headers = await this._signed(url, { method: 'POST', contentType: 'application/json', body })
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'User-Agent': `codearts/${IDENTITY.ideVersion}`, ...this.identityHeaders() },
      body,
      signal: requestSignal(signal),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`POST ${path} 失败：HTTP ${res.status}${text ? ` ${text.slice(0, 300)}` : ''}`)
    }
    return res.json()
  }

  /** 标记会话 busy / idle；失败不影响对话。 */
  async heartbeat(status, signal) {
    const path = `/snap-manager/v1/chat-session/heartbeat?status=${status}`
    const url = new URL(this.gateway + path)
    const headers = await this._signed(url, { method: 'PUT' })
    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'User-Agent': `codearts/${IDENTITY.ideVersion}`, ...this.identityHeaders(), 'user-session-id': this.sessionId },
      signal: requestSignal(signal, 10_000),
    })
    if (!res.ok) throw new Error(`心跳 ${status} 失败：HTTP ${res.status}`)
    return true
  }
}

/** 统一 SSE 行尾为 \n。 */
const normalizeNewlines = (text) => text.replace(/\r\n/g, '\n')

function decryptStream(upstream, session) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  let index = 0
  let reader
  const release = async (reason) => {
    try {
      await reader?.cancel(reason)
    } catch {}
    try {
      reader?.releaseLock()
    } catch {}
  }
  const flush = (controller, chunk) => {
    const plain = decryptChunk(session, chunk, index++)
    controller.enqueue(encoder.encode(plain.endsWith('\n\n') ? plain : `${plain}\n\n`))
  }
  return new ReadableStream({
    async start(controller) {
      reader = upstream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            const rest = buffer.trim()
            if (rest) flush(controller, rest)
            try {
              reader.releaseLock()
            } catch {}
            try {
              controller.close()
            } catch {}
            return
          }
          buffer = normalizeNewlines(buffer + decoder.decode(value, { stream: true }))
          let sep
          while ((sep = buffer.indexOf('\n\n')) !== -1) {
            const chunk = buffer.slice(0, sep).trim()
            buffer = buffer.slice(sep + 2)
            if (chunk) flush(controller, chunk)
          }
        }
      } catch (err) {
        await release(err)
        try {
          controller.error(err)
        } catch {}
      }
    },
    async cancel(reason) {
      await release(reason)
    },
  })
}

// ── 模型清单 ────────────────────────────────────────────────
export async function discoverModels(client, signal) {
  try {
    const raw = await client.getJson('/v1/model/builtin', signal)
    const list = raw?.builtinModels ?? []
    if (list.length === 0) return { ok: false, error: '网关返回空模型清单' }
    let variants
    try {
      variants = (await client.postJson('/v1/model/thinking-variants', { model_names: list.map((m) => m.model_id) }, signal))?.variants
    } catch (err) {
      const message = String(err?.message ?? err)
      log('思考档位声明拉取失败：', message.slice(0, 120))
      return { ok: false, error: `思考档位声明拉取失败：${message}` }
    }
    if (!variants || typeof variants !== 'object') return { ok: false, error: '网关没有返回思考档位声明' }
    const models = list
      .filter((m) => m?.model_id && m.enable !== false)
      .map((m) => {
        const context = Number(m.context_window)
        if (!Number.isFinite(context) || context <= 0) {
          log(`模型 ${m.model_id} 缺少有效 context_window，已跳过`)
          return null
        }
        const rawMax = Number(m.max_tokens)
        if (!Number.isFinite(rawMax) || rawMax <= 0) {
          log(`模型 ${m.model_id} 缺少有效 max_tokens，已跳过`)
          return null
        }
        const v = variants[m.model_id]
        if (!v || !Array.isArray(v.strengths)) {
          log(`模型 ${m.model_id} 缺少思考档位声明，已跳过`)
          return null
        }
        return modelFrom({
          id: String(m.model_id),
          name: String(m.model_name || m.model_id),
          context,
          maxOutput: rawMax,
          ratio: m.credit?.[0]?.ratio_display,
          images: m.supports_images === true,
          strengths: v.strengths,
          defaultStrength: typeof v.default_strength === 'string' ? v.default_strength : undefined,
        })
      })
      .filter(Boolean)
    if (models.length === 0) return { ok: false, error: '网关清单里没有可用模型（可能全部被停用或缺少必要参数）' }
    return { ok: true, models, source: 'gateway' }
  } catch (err) {
    const message = String(err?.message ?? err)
    log('模型清单拉取失败，保留现有清单：', message)
    return { ok: false, error: message }
  }
}

// ── 额度 ────────────────────────────────────────────────────
const metric = (list, name) => list.find((m) => m?.name === name)
const pkgOf = (m) => (m ? { amount: Number(m.package_credit_amount ?? 0), used: Number(m.package_credit_used ?? 0), remain: Number(m.package_credit_remain ?? 0) } : undefined)

/** @returns {{ credit: object } | { error: string }} */
async function queryCredit(client, signal) {
  try {
    const r = await client.getJson('/snap-manager/v1/statistics/plugin', signal)
    const list = r?.metrics ?? []
    const total = metric(list, 'usageTotalPackageCredit')
    if (!total) return { error: '额度接口没有 usageTotalPackageCredit 指标' }
    const bonus = metric(list, 'usageBonusPackageCredit')
    return {
      credit: {
        total: Number(total.package_credit_amount ?? 0),
        used: Number(total.package_credit_used ?? 0),
        remain: Number(total.package_credit_remain ?? 0),
        basic: pkgOf(metric(list, 'usageBasicPackageCredit')),
        bonus: pkgOf(bonus),
        expiring: Number(bonus?.package_credit_expiring_amount ?? 0) || 0,
        end: typeof r?.end_date === 'string' ? r.end_date : undefined,
        at: Date.now(),
      },
    }
  } catch (err) {
    return { error: String(err?.message ?? err).slice(0, 300) }
  }
}

// ── 每日签到 ────────────────────────────────────────────────
const CHECKIN_CAMPAIGN = 34

const dailyView = (it) => ({
  campaignId: Number(it?.campaignId),
  title: String(it?.title ?? '每日签到'),
  status: it?.status ?? null,
  claimable: it?.claimable === true || it?.claimable === 1,
  amount: Number(it?.pendingTotalAmount ?? it?.benefitAmount ?? 0),
  unit: String(it?.benefitUnit ?? 'CREDIT'),
  expireAt: it?.expireAt ?? null,
})

async function fetchCampaigns(client, signal) {
  const d = await client.getJson('/v1/ops/delivery?channel=IDE', signal)
  const items = d?.data?.items
  return Array.isArray(items) ? items : []
}

/** 查询每日签到活动（campaignId=34）。 */
export async function queryCheckin(client, signal) {
  const daily = (await fetchCampaigns(client, signal)).find((x) => Number(x?.campaignId) === CHECKIN_CAMPAIGN)
  if (!daily) return { ok: true, available: false, reason: '网关福利列表里没有每日签到' }
  return { ok: true, available: true, ...dailyView(daily) }
}

async function confirmClaim(client, campaignId) {
  try {
    return (await client.postJson('/v1/ops/confirm', { campaignId }))?.code === 0
  } catch {
    return false
  }
}

/** 领取今日签到，必要时补 confirm。 */
export async function claimCheckin(client) {
  const state = await queryCheckin(client)
  if (!state.available) return { ...state, claimed: false }
  // claimable 是权威判断，status 只用于说明原因。
  if (!state.claimable) {
    const why =
      state.status === 'CONSUMED'
        ? '今日已领取（积分已用完）'
        : state.status === 'CONFIRMED'
          ? '今日已签到'
          : state.status === 'CLAIMED'
            ? '今日已签到（待确认）'
            : '当前不可签到'
    return { ...state, claimed: false, claimable: false, reason: `${why}（${state.status ?? 'null'}）` }
  }
  const r = await client.postJson('/v1/ops/claim', { campaignId: CHECKIN_CAMPAIGN, idempotentKey: randomUUID().replace(/-/g, ''), channel: 'IDE' })
  const claimed = r?.code === 0
  if (claimed) await confirmClaim(client, CHECKIN_CAMPAIGN)
  const confirmedAmount = Number(r?.data?.totalAmount)
  return {
    ...state,
    claimed,
    claimable: false,
    status: r?.data?.status ?? (claimed ? 'CONFIRMED' : state.status),
    // 网关没回 totalAmount 时保留原待领取额。
    ...(claimed && Number.isFinite(confirmedAmount) ? { amount: confirmedAmount } : {}),
    ...(claimed ? {} : { reason: String(r?.message ?? '签到失败') }),
  }
}

// ── 请求体规范化 ────────────────────────────────────────────
function normPart(p) {
  if (!p || typeof p !== 'object') return null
  if (p.type === 'text' && typeof p.text === 'string') return { type: 'text', text: p.text }
  if (p.type === 'image_url' && p.image_url?.url) return { type: 'image_url', image_url: { url: String(p.image_url.url) } }
  return null
}

function normContent(content) {
  if (typeof content === 'string') return content
  if (content == null) return ''
  const parts = (Array.isArray(content) ? content : [content]).map(normPart).filter(Boolean)
  if (parts.length === 0) return ''
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('')
  return parts
}

function unsupportedPart(messages) {
  for (const m of messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const p of m.content) {
      if (typeof p?.type === 'string' && p.type !== 'text' && p.type !== 'image_url') return p.type
    }
  }
  return null
}

function hasImage(messages) {
  for (const m of messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const p of m.content) if (p?.type === 'image_url') return true
  }
  return false
}

/** 输出上限按模型声明收敛：不传就用模型上限，传大了也压回去。 */
function clampMaxTokens(requested, maxOutput) {
  const cap = Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : undefined
  const value = Number(requested)
  if (!Number.isFinite(value) || value <= 0) return cap
  if (cap === undefined) return Math.floor(value)
  return Math.min(Math.floor(value), cap)
}

function upstreamBody(req, maxOutput) {
  return {
    model: req.model,
    messages: (req.messages ?? []).map((m) => ({
      // 网关不认 developer 角色，会静默返回空内容：降级成 system。
      role: m.role === 'developer' ? 'system' : m.role,
      content: normContent(m.content),
      ...(m.name ? { name: m.name } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
    })),
    max_tokens: clampMaxTokens(req.max_tokens ?? req.max_completion_tokens, maxOutput),
    stream: true,
    ...(req.stream_options ? { stream_options: req.stream_options } : {}),
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' ? { top_p: req.top_p } : {}),
    ...(req.stop ? { stop: req.stop } : {}),
    ...(req.tools ? { tools: req.tools } : {}),
    ...(req.tool_choice ? { tool_choice: req.tool_choice } : {}),
    // 网关认 reasoning_effort；off 走 none。
    ...(typeof req.effort === 'string' && req.effort ? { reasoning_effort: req.effort === 'off' ? 'none' : req.effort } : {}),
  }
}

function resolveModel(raw, models) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const low = text.toLowerCase()
  const shown = (m) => (m.ratio ? `${m.name} · ${m.ratio}` : m.name)
  const hit =
    models.find((m) => m.id.toLowerCase() === low) ||
    models.find((m) => shown(m) === text || m.name === text) ||
    models.find((m) => shown(m).toLowerCase() === low) ||
    models.find((m) => m.id.toLowerCase() === text.split('·')[0].trim().toLowerCase())
  return hit?.id ?? null
}

const CJK = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/u
function estimateTokens(value) {
  let images = 0
  const text = JSON.stringify(value ?? '', (_k, v) => {
    if (typeof v === 'string' && v.startsWith('data:image/')) {
      images++
      return '__IMG__'
    }
    return v
  })
  let cjk = 0
  for (const ch of text) if (CJK.test(ch)) cjk++
  return Math.ceil(cjk / 2.5 + (text.length - cjk) / 5) + images * 1500
}

// ── 上游 SSE 解析 ───────────────────────────────────────────
async function* events(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parse = function* (block) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue
      const text = line.slice(5).trim()
      if (!text) continue
      if (text === '[DONE]') return
      let obj
      try {
        obj = JSON.parse(text)
      } catch {
        continue
      }
      if (obj.error_code) yield { error: { code: obj.error_code, message: String(obj.error_msg ?? '') } }
      else if (obj.error && !Array.isArray(obj.choices)) yield { error: { code: String(obj.error.code ?? 'upstream_error'), message: String(obj.error.message ?? '') } }
      else if (Array.isArray(obj.choices)) {
        if (obj.usage) yield { usage: obj.usage }
        const ch = obj.choices[0]
        if (!ch) continue
        const d = ch.delta ?? ch.message ?? {}
        yield {
          text: typeof d.content === 'string' ? d.content : '',
          reasoning: typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '',
          toolCalls: Array.isArray(d.tool_calls) ? d.tool_calls : undefined,
          finish: ch.finish_reason ? String(ch.finish_reason) : undefined,
        }
      }
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer.trim()) yield* parse(normalizeNewlines(buffer))
        return
      }
      buffer = normalizeNewlines(buffer + decoder.decode(value, { stream: true }))
      let sep
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        yield* parse(block)
      }
    }
  } finally {
    // 消费方结束时关闭底层连接。
    try {
      await reader.cancel()
    } catch {}
    try {
      reader.releaseLock()
    } catch {}
  }
}

const chunk = (id, model, delta, finish = null) => ({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] })
const line = (payload) => `data: ${JSON.stringify(payload)}\n\n`

// ── 桥接服务 ────────────────────────────────────────────────
export function createBridge({
  port = PORT,
  gateway,
  onModels,
  onChange,
  refreshMs = 15_000,
  modelCache = MODEL_CACHE_PATH,
  reconnectBaseMs = 2_000,
  // 自动签到默认关，由 lib/index.js 按用户设置打开。
  autoCheckin: autoCheckinEnabled = false,
  autoCheckinBaseMs = 10 * 60_000,
} = {}) {
  const cached = readModelCache(modelCache)
  let closed = false
  const state = {
    loaded: null,
    configured: false,
    client: null,
    sts: null,
    // 临时令牌到期时间，0 = 不用临时令牌。
    tokenOnly: 0,
    lastCreds: null,
    // 本次运行拒绝过"关闭思考"的模型，不落盘。
    noOff: new Set(),
    error: null,
    listenError: null,
    heartbeatFailures: 0,
    heartbeatError: null,
    // 自动重连状态。
    reconnectFailures: 0,
    nextReconnectAt: 0,
    // 优先用缓存，否则等拉取。
    models: cached ? cached.models : [],
    modelsSource: cached ? 'cache' : 'none',
    modelsCachedAt: cached?.at || 0,
    credit: null,
    creditError: null,
    creditFailures: 0,
    checkin: null,
    checkinError: null,
    checkinAt: 0,
    // 自动签到状态。
    autoCheckin: Boolean(autoCheckinEnabled),
    autoCheckinAt: 0,
    autoCheckinFailures: 0,
    autoNextAt: 0,
    test: null,
    testing: false,
    port,
    startedAt: Date.now(),
  }
  const notify = () => {
    try {
      onChange?.()
    } catch {}
  }

  /** 有成功证据时把旧自检失败标为 stale。 */
  function clearTestFailure() {
    const t = state.test
    if (t && !t.stale && (t.ok === false || t.warn)) {
      state.test = { ...t, stale: true }
      notify()
    }
  }

  /** 连接失败自动退避重连。 */
  let reconnectTimer = null
  let connecting = 0
  function clearReconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    state.nextReconnectAt = 0
  }
  function scheduleReconnect() {
    if (closed || !state.configured || state.client || reconnectTimer) return
    const wait = Math.min(60_000, Math.max(500, reconnectBaseMs) * 2 ** Math.min(state.reconnectFailures, 5))
    state.nextReconnectAt = Date.now() + wait
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void runReconnect()
    }, wait)
    reconnectTimer.unref?.()
    notify()
  }
  async function runReconnect() {
    if (closed || state.client) return
    if (!(await connect())) {
      scheduleReconnect()
      return
    }
    log('自动重连成功')
    void syncModels().then((r) => {
      if (r.ok) onModels?.(state.models)
    })
    void refreshCredit({ force: true })
    void (state.autoCheckin ? autoCheckin({ force: true }) : refreshCheckin({ force: true }))
  }
  /** 无客户端时尝试连接（3 秒冷却）。 */
  async function ensureConnected() {
    if (state.client) return true
    if (closed) return false
    if (Date.now() - connecting < 3_000) return false
    connecting = Date.now()
    if (await connect()) {
      state.reconnectFailures = 0
      clearReconnect()
      return true
    }
    scheduleReconnect()
    return false
  }

  async function connect(signal) {
    try {
      let loaded
      try {
        loaded = await loadCredentials()
      } catch (err) {
        // 没有凭证 = 未配置。
        state.error = String(err?.message ?? err)
        state.loaded = null
        state.configured = false
        state.client = null
        state.sts = null
        state.credit = null
        state.creditError = null
        state.creditFailures = 0
        state.checkin = null
        state.lastCreds = null
        state.test = null
        state.reconnectFailures = 0
        clearReconnect()
        return false
      }
      // 有凭证即算已配置。
      const prevAk = state.loaded?.key.ak
      state.loaded = loaded
      state.configured = true
      state.error = null
      // 换账号时清掉旧账号的额度 / 签到状态。
      if (prevAk !== loaded.key.ak) {
        state.credit = null
        state.creditError = null
        state.creditFailures = 0
        state.checkin = null
        state.checkinError = null
        state.checkinAt = 0
        state.autoCheckinAt = 0
        resetAutoCheckinBackoff()
      }
      const tokenExpiry = Date.parse(loaded.key.expiresAt ?? '')
      const tokenExpired = Number.isFinite(tokenExpiry) && tokenExpiry - Date.now() <= 60_000
      if (loaded.key.securityToken && !tokenExpired) {
        // 临时令牌直接用，过期后自动退回 STS。
        state.sts = null
        state.tokenOnly = Number.isFinite(tokenExpiry) ? tokenExpiry : 0
        state.lastCreds = loaded.key
        state.client = new Client({ gateway, credentials: loaded.key, sessionSeed: loaded.key.ak })
        if (!Number.isFinite(tokenExpiry)) {
          log('凭证里的 securityToken 没有 expiresAt：无法预判过期，401 后请重填或改用 AK/SK')
        }
      } else {
        // AK/SK 或过期令牌：换 STS。
        state.sts = new StsCache(loaded.key.ak, loaded.key.sk)
        state.tokenOnly = 0
        state.lastCreds = await state.sts.get(signal)
        state.client = new Client({ gateway, credentials: state.lastCreds, sessionSeed: loaded.key.ak })
      }
      state.test = null
      // 换客户端后重置心跳计数。
      state.heartbeatFailures = 0
      state.heartbeatError = null
      state.reconnectFailures = 0
      clearReconnect()
      return true
    } catch (err) {
      state.error = String(err?.message ?? err)
      state.client = null
      state.credit = null
      state.creditError = null
      state.creditFailures = 0
      state.checkin = null
      state.lastCreds = null
      state.test = null
      // 凭证在但这次没连上，稍后自动重试。
      state.reconnectFailures += 1
      scheduleReconnect()
      return false
    } finally {
      notify()
    }
  }

  /** 续期 STS 或把到期的临时令牌换成 STS；凭证变了就重建客户端。 */
  async function ensureFresh(signal) {
    // 临时令牌到期前 1 分钟换成 STS。
    if (state.tokenOnly && !state.sts && state.client) {
      if (Date.now() < state.tokenOnly - 60_000) return
      const ak = state.loaded?.key.ak
      const sk = state.loaded?.key.sk
      if (!ak || !sk) {
        log('临时令牌已过期，且没有 AK/SK 可以续期：请在面板重新填写凭证')
        return
      }
      state.sts = new StsCache(ak, sk)
      state.tokenOnly = 0
      log('临时令牌即将过期，改走 AK/SK 换 STS')
    }
    if (!state.sts || !state.client) return
    try {
      const creds = await state.sts.get(signal)
      if (creds !== state.lastCreds) {
        state.lastCreds = creds
        state.client = new Client({ gateway, credentials: creds, sessionSeed: state.loaded?.key.ak })
        log('STS 已续期，客户端已重建')
      }
    } catch (err) {
      log('STS 续期失败：', err?.message ?? err)
    }
  }

  const isUnauthorized = (err) => /\bHTTP 401\b/.test(String(err?.message ?? err))

  /** 收到 401 后用 AK/SK 换 STS。 */
  async function recoverAuth() {
    const ak = state.loaded?.key.ak
    const sk = state.loaded?.key.sk
    if (!ak || !sk) return false
    try {
      if (state.sts) state.sts.invalidate()
      else state.sts = new StsCache(ak, sk)
      state.tokenOnly = 0
      const creds = await state.sts.get()
      state.lastCreds = creds
      state.client = new Client({ gateway, credentials: creds, sessionSeed: ak })
      log('上游回 401：改走 AK/SK 换 STS 后重试')
      notify()
      return true
    } catch (err) {
      log('上游回 401，换 STS 也失败：', String(err?.message ?? err).slice(0, 160))
      return false
    }
  }

  /** 对话请求遇到 401 时重试一次。 */
  async function chatWithAuth(body, signal) {
    try {
      return await state.client.chat(body, signal)
    } catch (err) {
      if (!isUnauthorized(err) || !(await recoverAuth())) throw err
      return state.client.chat(body, signal)
    }
  }

  async function reload() {
    await connect()
    void refreshCredit({ force: true })
    void (state.autoCheckin ? autoCheckin({ force: true }) : refreshCheckin({ force: true }))
    return Boolean(state.client)
  }

  /** 签到失败时保留上次结果。 */
  async function refreshCheckin({ force = false } = {}) {
    if (!state.client) return null
    if (!force && state.checkin && Date.now() - state.checkinAt < 60_000) return state.checkin
    await ensureFresh()
    if (!state.client) return null
    try {
      state.checkin = await queryCheckin(state.client)
      state.checkinError = null
    } catch (err) {
      const message = String(err?.message ?? err).slice(0, 200)
      if (state.checkinError !== message) log('签到状态查询失败（保留上次结果）：', message)
      state.checkinError = message
    }
    state.checkinAt = Date.now()
    notify()
    return state.checkin
  }

  /** 手动与自动签到共用一次领取请求。 */
  let claimPending = null
  function claimOnce() {
    if (claimPending) return claimPending
    claimPending = claimCheckin(state.client).finally(() => {
      claimPending = null
    })
    return claimPending
  }

  async function checkin() {
    if (!state.client) return { ok: false, reason: '还没有可用凭证' }
    await ensureFresh()
    if (!state.client) return { ok: false, reason: '没有可用凭证' }
    const r = await claimOnce()
    state.checkin = r
    state.checkinAt = Date.now()
    state.checkinError = null
    if (r?.claimed) resetAutoCheckinBackoff()
    clearTestFailure()
    notify()
    return r
  }

  /** 签到失败退避：10 分钟起翻倍，最长 2 小时。 */
  function autoCheckinBackoff() {
    const base = Math.max(1_000, Number(autoCheckinBaseMs) || 10 * 60_000)
    return Math.min(2 * 60 * 60_000, base * 2 ** Math.min(Math.max(state.autoCheckinFailures - 1, 0), 4))
  }

  function resetAutoCheckinBackoff() {
    state.autoCheckinFailures = 0
    state.autoNextAt = 0
  }

  const autoBackoffLabel = () => {
    const ms = autoCheckinBackoff()
    return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.max(1, Math.round(ms / 1000))} 秒`
  }

  let autoTimer = null
  function scheduleAutoCheckin(delay = 1_200) {
    if (closed || !state.autoCheckin || autoTimer) return
    autoTimer = setTimeout(() => {
      autoTimer = null
      void autoCheckin().catch(() => {})
    }, Math.max(0, delay))
    autoTimer.unref?.()
  }

  let autoPending = null
  /** 自动签到：只在可领时 claim，失败按退避重试。 */
  async function autoCheckin({ force = false } = {}) {
    if (closed || !state.autoCheckin || !state.client) return state.checkin
    if (autoPending) return autoPending
    if (!force && Date.now() < state.autoNextAt) return state.checkin
    autoPending = (async () => {
      await ensureFresh()
      if (!state.client) return state.checkin
      let view
      try {
        view = await queryCheckin(state.client)
      } catch (err) {
        const message = String(err?.message ?? err).slice(0, 200)
        state.checkinError = message
        state.autoCheckinFailures += 1
        state.autoNextAt = Date.now() + autoCheckinBackoff()
        if (state.autoCheckinFailures === 1) log('自动签到：查询失败，稍后重试：', message)
        notify()
        return state.checkin
      }
      state.checkin = view
      state.checkinAt = Date.now()
      state.checkinError = null
      notify()
      if (!view.available || !view.claimable) {
        resetAutoCheckinBackoff()
        return view
      }
      try {
        const r = await claimOnce()
        state.checkin = r
        state.checkinAt = Date.now()
        state.checkinError = null
        if (r?.claimed) {
          state.autoCheckinAt = Date.now()
          resetAutoCheckinBackoff()
          log(`自动签到成功：+${r.amount} ${r.unit === 'CREDIT' ? '积分' : r.unit}`)
          clearTestFailure()
          void refreshCredit({ force: true })
        } else if (r?.claimable === false && /^今日已/.test(String(r?.reason ?? ''))) {
          // 已领过不是失败。
          resetAutoCheckinBackoff()
        } else {
          state.autoCheckinFailures += 1
          state.autoNextAt = Date.now() + autoCheckinBackoff()
          log(`自动签到未成功，${autoBackoffLabel()}后重试：`, String(r?.reason ?? '未知原因').slice(0, 120))
        }
        notify()
        return r
      } catch (err) {
        const message = String(err?.message ?? err).slice(0, 200)
        state.checkinError = message
        state.autoCheckinFailures += 1
        state.autoNextAt = Date.now() + autoCheckinBackoff()
        log(`自动签到失败，${autoBackoffLabel()}后重试：`, message)
        notify()
        return state.checkin
      }
    })().finally(() => {
      autoPending = null
    })
    return autoPending
  }

  /** 切换自动签到开关；落盘由 index.js 负责。 */
  function setAutoCheckin(enabled) {
    state.autoCheckin = Boolean(enabled)
    resetAutoCheckinBackoff()
    if (state.autoCheckin) scheduleAutoCheckin(0)
    notify()
    return state.autoCheckin
  }

  let creditPending = null
  /** 额度失败指数退避，最长 5 分钟。 */
  function creditBackoffMs() {
    return Math.min(30_000 * 2 ** Math.max(0, Math.min(state.creditFailures - 1, 3)), 300_000)
  }
  let creditAt = 0
  async function refreshCredit({ force = false } = {}) {
    if (!state.client) return null
    await ensureFresh()
    if (!state.client) return null
    if (creditPending) return creditPending
    const now = Date.now()
    const base = Math.min(2000, Math.max(250, Number(refreshMs) || 2000))
    // force 跳过失败退避，但仍保留最小间隔。
    const floor = state.creditFailures > 0 && !force ? Math.max(base, creditBackoffMs()) : base
    if (now - creditAt < floor) return state.credit
    creditPending = queryCredit(state.client)
      .then((r) => {
        if (r.credit) {
          state.credit = r.credit
          if (state.creditError) log('额度查询已恢复')
          state.creditError = null
          state.creditFailures = 0
          clearTestFailure()
        } else {
          state.creditFailures += 1
          state.creditError = r.error
          // 只在首次和每 10 次记录。
          if (state.creditFailures === 1 || state.creditFailures % 10 === 0) log(`额度查询失败（第 ${state.creditFailures} 次，退避 ${Math.round(creditBackoffMs() / 1000)}s）：`, r.error)
        }
        notify()
        return state.credit
      })
      .finally(() => {
        creditAt = Date.now()
        creditPending = null
      })
    return creditPending
  }

  async function syncModels(signal) {
    if (!state.client) return { ok: false, error: '还没有可用凭证' }
    await ensureFresh(signal)
    if (!state.client) return { ok: false, error: '没有可用凭证' }
    const found = await discoverModels(state.client, signal)
    if (!found.ok) {
      log('模型清单未更新，保留现有清单：', found.error)
      return { ok: false, error: found.error, models: state.models.length, source: state.modelsSource }
    }
    const previous = state.models
    state.models = found.models
    state.modelsSource = found.source
    state.modelsCachedAt = Date.now()
    notify()
    void writeModelCache(modelCache, found.models, previous)
    clearTestFailure()
    const written = onModels ? await onModels(found.models) : null
    return { ok: true, models: found.models.length, source: found.source, written }
  }

  /** 自检：凭证/协商/模型清单为硬步骤，额度/签到为软步骤，总时长 50 秒内。 */
  let testPromise = null
  function test(signal) {
    if (testPromise) return testPromise
    testPromise = runTest(signal).finally(() => {
      testPromise = null
    })
    return testPromise
  }
  async function runTest(signal) {
    state.testing = true
    notify()
    try {
      return await runTestSteps(signal)
    } finally {
      state.testing = false
      notify()
    }
  }
  async function runTestSteps(signal) {
    const deadline = Date.now() + 50_000
    const left = () => Math.max(1000, Math.min(META_TIMEOUT_MS, deadline - Date.now()))
    const slice = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(left())]) : AbortSignal.timeout(left()))
    const steps = []
    const step = async (name, fn, { optional = false } = {}) => {
      const t0 = Date.now()
      try {
        const detail = await fn()
        steps.push({ name, ok: true, optional, detail, ms: Date.now() - t0 })
        return true
      } catch (err) {
        steps.push({ name, ok: false, optional, detail: String(err?.message ?? err).slice(0, 160), ms: Date.now() - t0 })
        return false
      }
    }
    const credOk = await step('凭证', async () => {
      await connect(signal)
      if (!state.client) throw new Error(state.error ?? '未配置')
      return `${state.loaded?.source ?? '凭证'} · ${state.loaded.key.ak.slice(0, 4)}…`
    })
    if (credOk) {
      await step('密钥协商', async () => {
        state.client.key = null
        await state.client.negotiateWith(slice())
        return `keyId ${String(state.client.key?.keyId ?? '').slice(0, 8)}`
      })
      await step('模型清单', async () => {
        const r = await syncModels(slice())
        if (!r.ok) throw new Error(r.error)
        return `${r.models} 个（${r.source}）`
      })
      await step(
        '额度',
        async () => {
          const r = await queryCredit(state.client, slice())
          if (!r.credit) {
            state.creditError = r.error
            throw new Error(r.error)
          }
          state.credit = r.credit
          state.creditError = null
          state.creditFailures = 0
          return `剩余 ${r.credit.remain} / ${r.credit.total}`
        },
        { optional: true },
      )
      await step(
        '签到',
        async () => {
          const c = await queryCheckin(state.client, slice())
          state.checkin = c
          state.checkinAt = Date.now()
          state.checkinError = null
          // 没有签到活动是正常状态。
          if (!c.available) return c.reason ?? '无签到活动'
          return c.claimable ? '今日可领取' : `今日${c.status ?? '不可领'}`
        },
        { optional: true },
      )
    }
    const hard = steps.filter((s) => !s.optional)
    const softFailed = steps.some((s) => s.optional && !s.ok)
    state.test = { ok: hard.every((s) => s.ok), steps, at: Date.now(), ...(softFailed ? { warn: true } : {}) }
    return state.test
  }

  /** 心跳失败记次数，首次和每 10 次记录。 */
  async function sendHeartbeat(client, status) {
    try {
      await client.heartbeat(status)
      if (state.heartbeatFailures > 0) {
        state.heartbeatFailures = 0
        state.heartbeatError = null
        notify()
      }
      return true
    } catch (err) {
      state.heartbeatFailures += 1
      state.heartbeatError = String(err?.message ?? err).slice(0, 160)
      if (state.heartbeatFailures === 1 || state.heartbeatFailures % 10 === 0) {
        log(`心跳失败（第 ${state.heartbeatFailures} 次，可能占着并发名额）：`, state.heartbeatError)
        notify()
      }
      return false
    }
  }

  async function chatCompletion(res, client, rawBody) {
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return sendJson(res, 400, { error: { message: '请求体必须是 JSON 对象', type: 'invalid_request_error' } })
    }
    if (!Array.isArray(rawBody.messages) || rawBody.messages.some((m) => m === null || typeof m !== 'object' || Array.isArray(m))) {
      return sendJson(res, 400, { error: { message: 'messages 必须是消息对象数组', type: 'invalid_request_error' } })
    }
    const bad = unsupportedPart(rawBody.messages)
    if (bad) return sendJson(res, 400, { error: { message: `不支持的内容类型：${bad}。码道路由只认 text 和 image_url。`, type: 'unsupported_content' } })

    const model = resolveModel(rawBody.model, state.models)
    if (!model) {
      const names = state.models.map((m) => m.id).join('、')
      return sendJson(res, 400, { error: { message: `未知模型 ${JSON.stringify(String(rawBody.model ?? ''))}。可用：${names}`, type: 'model_not_found' } })
    }
    const body = { ...rawBody, model, effort: rawBody.strength ?? rawBody.reasoning_effort }
    const info = state.models.find((m) => m.id === model)
    // 模型不支持图片时提前返回 400。
    if (info && info.images !== true && hasImage(rawBody.messages)) {
      return sendJson(res, 400, {
        error: { message: `「${info.name}」不支持图片输入，请换成支持图片的模型，或去掉图片再发。`, type: 'unsupported_content' },
      })
    }
    const upstream = upstreamBody(body, info?.maxOutput)
    // 已知关不掉思考时不再发送 none。
    if (upstream.reasoning_effort === 'none' && state.noOff.has(model)) delete upstream.reasoning_effort

    let bytes = 0
    try {
      bytes = Buffer.byteLength(JSON.stringify(upstream))
    } catch {}
    if (bytes > BODY_LIMIT) {
      return sendJson(res, 413, { error: { message: `明文请求体 ${(bytes / 1048576).toFixed(1)} MB，加密后约 ${(bytes * 4 / 3 / 1048576).toFixed(1)} MB，超过网关约 ${(GATEWAY_BODY_LIMIT / 1048576).toFixed(0)} MB 上限。请压缩会话或减少工具定义。`, type: 'request_too_large' } })
    }
    const est = estimateTokens(rawBody.messages) + (Array.isArray(rawBody.tools) ? estimateTokens(rawBody.tools) : 0)
    if (info?.context > 0 && est > (info.context - 4096) * 1.2) {
      return sendJson(res, 400, {
        error: { message: `上下文超出「${info.name}」的窗口 ${info.context}：估算 ${est} tokens（含工具定义）。压缩会话、减少工具，或换窗口更大的模型。`, type: 'context_length_exceeded' },
      })
    }

    const id = `chatcmpl-${Date.now().toString(36)}`
    const wantStream = rawBody.stream !== false
    // 客户端断开时取消上游。
    const abort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) abort.abort(new Error('client closed'))
    }
    res.on('close', onClose)
    void sendHeartbeat(state.client ?? client, 'busy')
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      void sendHeartbeat(state.client ?? client, 'idle')
    }
    // 只在明确表示不支持 off/none 时视为"关不掉思考"。
    const alwaysThinks = (text) =>
      /始终思考|不支持关闭思考|reasoning[_ ]?effort\s*[=:：]\s*["']?(?:none|off)["']?[^。.;\n]{0,30}(?:not\s+supported|unsupported|invalid|not\s+allowed|not\s+permitted|rejected|不支持|无效|不允许)|(?:none|off)\s*(?:is\s+)?(?:not\s+supported|unsupported|invalid|not\s+allowed|not\s+permitted|rejected|不支持|无效|不允许)/i.test(
        String(text ?? ''),
      )
    // 已输出内容后不能再重发。
    let emittedContent = false
    const learnNoOff = (id) => {
      if (state.noOff.has(id)) return
      state.noOff.add(id)
      notify()
      // 本次运行内避免重复发送被拒的 none。
      log(`${id} 拒绝了关闭思考，本次运行不再给该模型发 none（档位仍按网关声明）`)
    }
    // usage 里有 reasoning_tokens 也算关不掉。
    const learnNoOffFromUsage = (u) => {
      if (upstream.reasoning_effort !== 'none') return
      if (Number(u?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) learnNoOff(model)
    }
    /** 去掉 reasoning_effort 后重发。 */
    const retryWithoutEffort = async () => {
      const body = { ...upstream }
      delete body.reasoning_effort
      return chatWithAuth(body, abort.signal)
    }

    let triedOff = false
    let upstreamStream
    try {
      upstreamStream = await chatWithAuth(upstream, abort.signal)
    } catch (err) {
      const message = String(err?.message ?? err)
      if (abort.signal.aborted) {
        done()
        return
      }
      if (upstream.reasoning_effort === 'none' && !triedOff && alwaysThinks(message)) {
        triedOff = true
        learnNoOff(model)
        try {
          upstreamStream = await retryWithoutEffort()
        } catch (err2) {
          done()
          if (abort.signal.aborted) return
          return sendJson(res, 502, { error: { message: String(err2?.message ?? err2), type: 'upstream_error' } })
        }
      } else {
        done()
        return sendJson(res, 502, { error: { message, type: 'upstream_error' } })
      }
    }

    // 处理 200 响应流里的错误帧重试。
    async function* withOffFallback(first) {
      let stream = first
      let prev = null
      for (;;) {
        const iterator = events(stream)
        let retried = false
        for await (const ev of iterator) {
          if (ev.error && upstream.reasoning_effort === 'none' && !triedOff && !emittedContent && alwaysThinks(ev.error.message)) {
            triedOff = true
            learnNoOff(model)
            const stale = stream
            try {
              stream = await retryWithoutEffort()
            } catch (err) {
              yield { error: { code: 'upstream_error', message: String(err?.message ?? err) } }
              return
            }
            prev = stale
            retried = true
            break
          }
          yield ev
        }
        try {
          const dropped = prev?.cancel?.()
          if (dropped && typeof dropped.catch === 'function') dropped.catch(() => {})
        } catch {}
        prev = null
        if (!retried) return
      }
    }

    const it = withOffFallback(upstreamStream)

    if (!wantStream) {
      let text = ''
      let reasoning = ''
      let finish = null
      let usage
      const calls = []
      try {
        for await (const ev of it) {
          if (ev.reasoning) {
            reasoning += ev.reasoning
            emittedContent = true
          }
          if (ev.text) {
            text += ev.text
            emittedContent = true
          }
          if (ev.toolCalls) {
            emittedContent = true
            for (const tc of ev.toolCalls) {
              // 续传帧缺 index 时沿用上一个调用。
              const i = typeof tc?.index === 'number' ? tc.index : Math.max(0, calls.length - 1)
              const cur = calls[i] ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
              if (tc.id) cur.id = tc.id
              if (tc.type) cur.type = tc.type
              if (tc.function?.name) cur.function.name += tc.function.name
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
              calls[i] = cur
            }
          }
          if (ev.error) {
            done()
            if (abort.signal.aborted) return
            return sendJson(res, 400, { error: { message: `${ev.error.message}（${ev.error.code}）`, type: 'upstream_error', code: ev.error.code } })
          }
          if (ev.finish) finish = ev.finish
          if (ev.usage) usage = ev.usage
        }
      } catch (err) {
        done()
        if (abort.signal.aborted) return
        return sendJson(res, 502, { error: { message: String(err?.message ?? err), type: 'upstream_error' } })
      }
      if (abort.signal.aborted) {
        done()
        return
      }
      learnNoOffFromUsage(usage)
      res.off('close', onClose)
      done()
      // 成功对话清掉旧的自检失败。
      clearTestFailure()
      void refreshCredit()
      const merged = calls.filter(Boolean)
      return sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(merged.length ? { tool_calls: merged } : {}) },
            finish_reason: finish ?? 'stop',
          },
        ],
        ...(usage ? { usage } : {}),
      })
    }

    if (abort.signal.aborted) {
      done()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, max-age=0, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(line(chunk(id, model, { role: 'assistant' })))
    let finish = null
    let usage
    let streamFailed = false
    // 流式续传帧缺 index 时补齐。
    let lastCallIndex = -1
    let nextCallIndex = 0
    const withCallIndex = (list) =>
      list.map((tc) => {
        if (!tc || typeof tc !== 'object') return tc
        let index = Number.isInteger(tc.index) ? tc.index : undefined
        if (index === undefined) index = tc.id ? Math.max(lastCallIndex + 1, nextCallIndex) : lastCallIndex >= 0 ? lastCallIndex : 0
        lastCallIndex = index
        nextCallIndex = Math.max(nextCallIndex, index + 1)
        return { ...tc, index }
      })
    try {
      for await (const ev of it) {
        if (abort.signal.aborted) break
        if (ev.reasoning) {
          emittedContent = true
          res.write(line(chunk(id, model, { reasoning_content: ev.reasoning })))
        }
        if (ev.text) {
          emittedContent = true
          res.write(line(chunk(id, model, { content: ev.text })))
        }
        if (ev.toolCalls) {
          emittedContent = true
          res.write(line(chunk(id, model, { tool_calls: withCallIndex(ev.toolCalls) })))
        }
        if (ev.error) {
          streamFailed = true
          res.write(line({ error: { message: `${ev.error.message}（${ev.error.code}）`, type: 'upstream_error', code: ev.error.code } }))
          break
        }
        if (ev.finish) finish = ev.finish
        if (ev.usage) usage = ev.usage
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        streamFailed = true
        res.write(line({ error: { message: String(err?.message ?? err), type: 'upstream_error' } }))
      }
    }
    if (abort.signal.aborted) {
      done()
      try {
        res.end()
      } catch {}
      return
    }
    learnNoOffFromUsage(usage)
    if (streamFailed) {
      // 已发错误帧时直接结束，不补 finish/[DONE]，也不算自检成功。
      res.off('close', onClose)
      try {
        res.end()
      } catch {}
      done()
      return
    }
    if (usage) res.write(line({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }))
    res.write(line(chunk(id, model, {}, finish ?? 'stop')))
    res.write('data: [DONE]\n\n')
    res.off('close', onClose)
    res.end()
    done()
    clearTestFailure()
    void refreshCredit()
  }

  function sendJson(res, status, payload, extraHeaders) {
    const text = JSON.stringify(payload)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...extraHeaders })
    res.end(text)
  }

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let failed = false
      const limit = BODY_LIMIT + 1_000_000
      const tooLarge = () => {
        const err = new Error(`请求体 ${(size / 1048576).toFixed(1)} MB 超过本机桥上限 ${(limit / 1048576).toFixed(1)} MB`)
        err.code = 'PAYLOAD_TOO_LARGE'
        return err
      }
      req.on('data', (c) => {
        if (failed) return
        size += c.length
        if (size > limit) {
          // 超限后不再累积数据。
          failed = true
          chunks.length = 0
          return reject(tooLarge())
        }
        chunks.push(Buffer.from(c))
      })
      req.on('end', () => {
        if (failed) return
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      req.on('error', (err) => {
        if (failed) return
        failed = true
        reject(err)
      })
    })

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    // 拒绝浏览器跨源请求。
    if (req.headers.origin) {
      return sendJson(res, 403, { error: { message: '浏览器来源不允许访问本机桥', type: 'forbidden_origin' } })
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    const authorized = req.headers.authorization === `Bearer ${BRIDGE_TOKEN}`
    if (url.pathname === '/healthz' || url.pathname === '/v1/status') {
      // 未鉴权只返回存活信息。
      if (!authorized) {
        return sendJson(res, 200, { ok: Boolean(state.client), stage: state.client ? 'ready' : state.configured ? 'handshake' : 'credentials' })
      }
      return sendJson(res, 200, status())
    }
    if (!authorized) {
      return sendJson(res, 401, { error: { message: `需要 Authorization: Bearer ${BRIDGE_TOKEN}`, type: 'unauthorized' } })
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: state.models.map((m) => ({
          id: m.id,
          object: 'model',
          name: m.name,
          owned_by: 'huawei-codearts',
          context_window: m.context,
          max_output_tokens: m.maxOutput,
          supports_images: m.images,
          strengths: m.strengths,
          default_strength: m.defaultStrength,
          efforts: effortsFor(m.strengths),
        })),
      })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const mediaType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return sendJson(res, 415, { error: { message: '请求体必须是 application/json', type: 'unsupported_media_type' } })
      }
      await ensureFresh()
      if (!state.client && !(await ensureConnected())) {
        return sendJson(res, 503, { error: { message: state.error ?? '还没有可用凭证', type: 'credentials_error' } })
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch (err) {
        if (err?.code === 'PAYLOAD_TOO_LARGE') {
          // 超限时关闭连接，让对端停止发送。
          return sendJson(res, 413, { error: { message: `${err.message}。请压缩会话、开新会话或减少工具定义。`, type: 'request_too_large' } }, { Connection: 'close' })
        }
        return sendJson(res, 400, { error: { message: `请求体不是合法 JSON：${err?.message ?? err}`, type: 'invalid_request_error' } })
      }
      return chatCompletion(res, state.client, body)
    }
    sendJson(res, 404, { error: { message: `未知路径 ${url.pathname}`, type: 'not_found' } })
  }

  function status() {
    const c = state.credit
    return {
      ok: Boolean(state.client),
      version: PLUGIN_VERSION,
      stage: state.client ? 'ready' : state.listenError ? 'bridge' : state.configured ? 'handshake' : 'credentials',
      configured: state.configured,
      error: state.error ?? state.listenError ?? undefined,
      ak: state.loaded ? `${state.loaded.key.ak.slice(0, 4)}…${state.loaded.key.ak.slice(-4)}` : undefined,
      source: state.loaded?.source,
      stsUntil: state.sts?.value?.expiresAt,
      models: state.models.length,
      modelsSource: state.modelsSource,
      credit: c ? { remain: c.remain, total: c.total, used: c.used, expiring: c.expiring, end: c.end, at: c.at } : null,
      creditError: state.creditError,
      creditFailures: state.creditFailures,
      checkin: state.checkin,
      checkinError: state.checkinError,
      autoCheckin: state.autoCheckin,
      autoCheckinAt: state.autoCheckinAt || undefined,
      autoCheckinFailures: state.autoCheckinFailures,
      autoNextAt: state.autoNextAt || undefined,
      noOff: [...state.noOff],
      heartbeatFailures: state.heartbeatFailures,
      heartbeatError: state.heartbeatError,
      reconnectFailures: state.reconnectFailures,
      nextReconnectAt: state.nextReconnectAt || undefined,
      tokenOnly: Boolean(state.tokenOnly),
      checkinAt: state.checkinAt || undefined,
      modelsCachedAt: state.modelsCachedAt || undefined,
      test: state.test,
      testing: state.testing,
      port: state.port,
      startedAt: state.startedAt,
    }
  }

  let creditTimer = null
  let welfareTimer = null
  if (refreshMs > 0) {
    creditTimer = setInterval(() => {
      if (state.client) void refreshCredit()
    }, refreshMs)
    creditTimer.unref?.()
    // 签到 / 自动签到低频轮询。
    welfareTimer = setInterval(() => {
      if (!state.client) return
      void (state.autoCheckin ? autoCheckin() : refreshCheckin())
    }, Math.max(refreshMs * 20, 300_000))
    welfareTimer.unref?.()
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      // 兜底断开时的写响应异常。
      try {
        if (!res.headersSent) sendJson(res, 500, { error: { message: String(err?.message ?? err), type: 'internal_error' } })
        else res.end()
      } catch {}
    })
  })

  return {
    state,
    server,
    status,
    connect,
    reload,
    test,
    syncModels,
    refreshCredit,
    refreshCheckin,
    checkin,
    autoCheckin,
    setAutoCheckin,
    listen: () =>
      new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('error', onError)
          state.listenError = String(err?.message ?? err)
          reject(err)
        }
        server.once('error', onError)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', onError)
          state.listenError = null
          resolve(`http://127.0.0.1:${port}`)
        })
      }),
    close: () =>
      new Promise((resolve) => {
        closed = true
        clearReconnect()
        if (autoTimer) clearTimeout(autoTimer)
        autoTimer = null
        clearInterval(creditTimer)
        clearInterval(welfareTimer)
        server.close(() => resolve())
        // 断开现有连接，便于热重载复用端口。
        server.closeAllConnections?.()
      }),
  }
}
