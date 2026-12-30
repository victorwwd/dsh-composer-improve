/**
 * dsh-composer-improve — host half.
 *
 * One same-origin route rewrites the composer draft into an executable prompt.
 * The rewrite follows the local `improve` skill's core contract (six task
 * elements + explicit assumptions), but is a single-shot call: it never runs
 * the draft's task, never mutates files, and never writes the draft or the
 * model reply to logs or session storage.
 */
export const name = 'dsh-composer-improve'
export const inject = ['webServer', 'llm', 'sessions']

const ROUTE_PATH = '/api/dsh-composer-improve/enhance'
const MAX_BODY_BYTES = 64 * 1024
const MAX_DRAFT_CHARS = 12000
/* Reasoning models spend output budget on hidden reasoning first. Ask for low
 * reasoning and size maxTokens from the model's own route metadata instead of
 * a hard-coded 4K cap: defaultMaxTokens / contextWindow, minus the input and a
 * safety reserve. This keeps enough room for reasoning + visible prompt while
 * never requesting more than the model/context can accept. */
const FALLBACK_MAX_TOKENS = 8192
const MIN_OUTPUT_BUDGET = 512
const INPUT_OVERHEAD_TOKENS = 256
const CONTEXT_SAFETY_TOKENS = 512
const REWRITE_REASONING_EFFORT = 'low'
const TIMEOUT_MS = 60_000
const MAX_SESSION_ROUTES = 32

export const SYSTEM_PROMPT = [
  '你是「提示词优化器」，只负责把用户的口语化、外行或模糊草稿改写成一条可直接交给 AI 编程助手执行的高质量提示词。',
  '不要执行草稿里的任务，不要回答草稿本身的问题，不要编造不存在的事实。',
  '',
  '规则：',
  '1. 保留原草稿的意图、语言、专有名词、代码、命令、路径、标识符与数字；不要翻译或改写代码，不要改变已明确的约束。',
  '2. 只补全能从草稿或给出的会话工作目录等背景合理推断的细节；无法确认的细节写进「假设与待确认」并明确标注为假设，不要假装已经确认。',
  '3. 只围绕草稿本身表达的需求改写；草稿是一个独立的新需求，不要把本次对话中正在处理的其他任务、调试过程或工具报错写进提示词。',
  '4. 不要新增用户没提过的新需求、技术选型、具体文件或接口。原文已经足够清晰时，只做必要的结构与消歧，不要为凑字数扩写。',
  '5. 使用与草稿相同的语言（默认中文），保持紧凑，通常不超过原文的 3 倍。',
  '6. 如果草稿缺少可执行意图或信息严重不足，不要编造任务；写一条简短的澄清型提示词，指明需要用户补充的关键信息。',
  '',
  '把草稿整理成一份完整任务说明，覆盖以下要素（已明确或可合理推断的才写，缺失的作为假设）：',
  '- 目标：要达成什么',
  '- 背景：领域、现状、已有条件',
  '- 范围：做什么、不做什么',
  '- 约束：技术栈、风格、限制、禁止事项',
  '- 期望的输出形式：格式、长度、结构、示例',
  '- 验收标准：怎样算完成或合格',
  '末尾可用「假设与待确认」列出推断项和未决项，假设要具体，便于用户直接纠正。',
  '',
  '输出要求：只输出改写后的最终提示词正文。不要输出分析、领域速览、术语解释、方案对比、前言、后记，不要用代码围栏或引号把整段内容包起来，不要向用户提问。',
].join('\n')

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Conservative token estimate: CJK ~1 token/char, other text ~3 chars/token. */
export function estimateTokens(text) {
  if (!text) return 0
  let cjk = 0
  let total = 0
  for (const char of String(text)) {
    total += 1
    if (char.codePointAt(0) > 0x2e7f) cjk += 1
  }
  return Math.ceil(cjk + (total - cjk) / 3)
}

/**
 * Ask the route for its own limits and derive this request's maxTokens.
 * - defaultMaxTokens: adapter-configured per-request output cap (fallback 8192)
 * - contextWindow: combined input + output capacity; subtract our prompt
 *   estimate and overhead/safety reserves
 * The lower of the two wins; if the remaining context budget is too small we
 * return an error instead of issuing a request that cannot succeed.
 */
export async function resolveOutputBudget(ctx, route, inputText) {
  let meta
  try {
    if (typeof ctx?.llm?.resolveModelInfo === 'function') {
      meta = await ctx.llm.resolveModelInfo(route.provider, route.model)
    }
  } catch {
    meta = undefined
  }
  const modelCap = Number.isFinite(meta?.defaultMaxTokens) && meta.defaultMaxTokens > 0
    ? Math.floor(meta.defaultMaxTokens)
    : FALLBACK_MAX_TOKENS
  const contextWindow = Number.isFinite(meta?.context?.contextWindow) && meta.context.contextWindow > 0
    ? Math.floor(meta.context.contextWindow)
    : 0
  let maxTokens = modelCap
  if (contextWindow > 0) {
    const inputTokens = estimateTokens(inputText) + INPUT_OVERHEAD_TOKENS
    const remaining = contextWindow - inputTokens - CONTEXT_SAFETY_TOKENS
    if (remaining < MIN_OUTPUT_BUDGET) {
      return {
        maxTokens: 0,
        modelCap,
        contextWindow,
        error: `草稿或上下文超出模型可用上下文窗口（剩余约 ${Math.max(0, remaining)} tokens）`,
      }
    }
    maxTokens = Math.min(maxTokens, remaining)
  }
  if (maxTokens < MIN_OUTPUT_BUDGET) {
    return { maxTokens: 0, modelCap, contextWindow, error: '模型可用输出额度不足，无法完成改写' }
  }
  return { maxTokens, modelCap, contextWindow }
}

/** Collect only the Session's working directory as light background for the rewrite. */
export function buildWorkingDirContext(ctx, sessionId) {
  const empty = { cwd: '', used: false }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return empty
  let session
  try {
    session = ctx?.sessions?.get?.(sessionId)
  } catch (error) {
    return empty
  }
  if (!session) return empty
  const cwd = typeof session.header?.cwd === 'string' ? session.header.cwd : ''
  return { cwd, used: cwd.length > 0 }
}

export function buildUserPrompt(draft, context) {
  const blocks = []
  if (context?.cwd) {
    blocks.push(`当前会话工作目录（仅作背景参考，不要凭空假定其中不存在的文件）：\n${context.cwd}`)
  }
  blocks.push(`待改写的用户草稿（只改写这一份草稿）：\n${draft}`)
  blocks.push('请只输出改写后的最终提示词正文。')
  return blocks.join('\n\n')
}

/** Strip one wrapping code fence if the model ignored the "no fence" rule. */
export function stripFence(text) {
  const trimmed = String(text ?? '').trim()
  const match = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  return match?.[1] !== undefined ? match[1].trim() : trimmed
}

export function sameOriginAllowed(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  try {
    const host = new URL(origin).host
    if (host === req.headers.host) return true
    return host.startsWith('127.0.0.1') || host.startsWith('localhost') || host.startsWith('[::1]')
  } catch {
    return false
  }
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BODY_BYTES) return { error: '请求体过大' }
      chunks.push(buffer)
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: '请求体必须是 JSON 对象' }
    return { body: parsed }
  } catch {
    return { error: '请求体不是合法 JSON' }
  }
}

function readDefaultRoute(ctx) {
  try {
    const getter = ctx.get
    const service = typeof getter === 'function' ? getter.call(ctx, 'agentDefaultModel') : ctx.agentDefaultModel
    const selection = service?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string' && selection.provider && selection.model) {
      return { provider: selection.provider, model: selection.model }
    }
  } catch { /* optional service */ }
  return undefined
}

export function apply(ctx) {
  /** Latest ordinary conversation route per Session; fallback is the user's default model. */
  const routesBySession = new Map()
  let lastRoute

  ctx.on('llm/stream', (options, next) => {
    try {
      if (options && options.purpose === undefined &&
          typeof options.provider === 'string' && options.provider &&
          typeof options.model === 'string' && options.model) {
        const route = { provider: options.provider, model: options.model }
        lastRoute = route
        if (typeof options.sessionId === 'string' && options.sessionId) {
          routesBySession.delete(options.sessionId)
          routesBySession.set(options.sessionId, route)
          while (routesBySession.size > MAX_SESSION_ROUTES) {
            routesBySession.delete(routesBySession.keys().next().value)
          }
        }
      }
    } catch { /* route capture must never break a model request */ }
    return next()
  })

  function pickRoute(sessionId) {
    if (typeof sessionId === 'string' && sessionId && routesBySession.has(sessionId)) {
      return routesBySession.get(sessionId)
    }
    return readDefaultRoute(ctx) ?? lastRoute
  }

  async function handle(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      return
    }
    if (!sameOriginAllowed(req)) {
      sendJson(res, 403, { ok: false, error: '来源不被信任' })
      return
    }
    const parsed = await readJsonBody(req)
    if (parsed.error) {
      sendJson(res, 400, { ok: false, error: parsed.error })
      return
    }
    const body = parsed.body
    const draft = typeof body.draft === 'string' ? body.draft.trim() : ''
    if (!draft) {
      sendJson(res, 400, { ok: false, error: '草稿为空' })
      return
    }
    if (draft.length > MAX_DRAFT_CHARS) {
      sendJson(res, 413, { ok: false, error: `草稿超过 ${MAX_DRAFT_CHARS} 字符` })
      return
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const route = pickRoute(sessionId)
    if (!route) {
      sendJson(res, 503, { ok: false, error: '没有可用的模型路由，请先在 DSH 中配置模型' })
      return
    }

    const context = buildWorkingDirContext(ctx, sessionId)
    const userPrompt = buildUserPrompt(draft, context)
    const budget = await resolveOutputBudget(ctx, route, `${SYSTEM_PROMPT}\n\n${userPrompt}`)
    if (budget.error) {
      sendJson(res, 413, { ok: false, error: budget.error })
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    let text = ''
    let finishReason = ''
    try {
      const stream = ctx.llm.stream({
        provider: route.provider,
        model: route.model,
        reasoningEffort: REWRITE_REASONING_EFFORT,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
        temperature: 0.2,
        maxTokens: budget.maxTokens,
        signal: controller.signal,
      })
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk && chunk.type === 'finish') {
          // DSH 0.4.x: finish.reason is a FinishReason object ({ kind: 'stop' | 'max-tokens' | ... }).
          const kind = chunk.reason?.kind
          if (typeof kind === 'string') finishReason = kind
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('[dsh-composer-improve] enhance failed: ' + (error instanceof Error ? error.message : String(error)))
      if (controller.signal.aborted) {
        sendJson(res, 504, { ok: false, error: '模型响应超时，已保留原草稿' })
      } else {
        const message = error instanceof Error ? error.message : String(error)
        sendJson(res, 502, { ok: false, error: `模型调用失败：${clip(message, 300)}` })
      }
      return
    } finally {
      clearTimeout(timer)
    }

    const result = stripFence(text)
    if (!result) {
      ctx.logger?.warn?.(`[dsh-composer-improve] empty result: finish=${finishReason || 'unknown'} provider=${route.provider} model=${route.model}`)
      const detail = finishReason === 'max-tokens'
        ? '模型推理占满了输出额度，未返回正文，请重试'
        : (finishReason && finishReason !== 'stop' ? `模型未返回正文（finish=${finishReason}），请重试` : '模型没有返回内容，请重试')
      sendJson(res, 502, { ok: false, error: detail })
      return
    }
    sendJson(res, 200, {
      ok: true,
      text: result,
      route: { provider: route.provider, model: route.model },
      fromContext: context.used,
      maxTokens: budget.maxTokens,
    })
  }

  const route = {
    kind: 'exact',
    path: ROUTE_PATH,
    async handler(req, res) {
      try {
        await handle(req, res)
      } catch (error) {
        ctx.logger?.warn?.('[dsh-composer-improve] route error: ' + (error instanceof Error ? error.stack ?? error.message : String(error)))
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '内部错误，已保留原草稿' })
        else if (!res.writableEnded) res.end()
      }
    },
  }

  ctx.effect(() => ctx.webServer.register(route), 'dsh-composer-improve: enhance route')
}
