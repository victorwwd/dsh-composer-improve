import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, buildUserPrompt, buildWorkingDirContext, estimateTokens, resolveOutputBudget, sameOriginAllowed, stripFence, SYSTEM_PROMPT } from '../index.js'

test('system prompt carries the improve contract and forbids task execution', () => {
  for (const needle of ['目标', '背景', '范围', '约束', '输出形式', '验收标准', '假设与待确认', '不要执行草稿里的任务']) {
    assert.ok(SYSTEM_PROMPT.includes(needle), `missing ${needle}`)
  }
})

test('user prompt includes cwd and the draft only', () => {
  const prompt = buildUserPrompt('把日志页的时间筛选换成下拉', {
    cwd: 'D:\\repo', used: true,
  })
  assert.match(prompt, /当前会话工作目录/)
  assert.match(prompt, /D:\\repo/)
  assert.match(prompt, /待改写的用户草稿/)
  assert.match(prompt, /把日志页的时间筛选换成下拉/)
  assert.doesNotMatch(prompt, /最近对话/)
})

test('context carries only the session working directory, never conversation history', () => {
  const fake = {
    sessions: {
      get(id) {
        assert.equal(id, 's1')
        return {
          header: { cwd: 'C:\\work' },
          deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '不应被发送的对话历史' }] }],
        }
      },
    },
  }
  const ctx = buildWorkingDirContext(fake, 's1')
  assert.equal(ctx.cwd, 'C:\\work')
  assert.equal(ctx.used, true)
  assert.equal('text' in ctx, false)
  const prompt = buildUserPrompt('我想加个自带的文件搜索功能', ctx)
  assert.doesNotMatch(prompt, /不应被发送的对话历史/)
})

test('stripFence removes one wrapping fence and preserves inner text', () => {
  assert.equal(stripFence('```markdown\n目标：做一件事\n```'), '目标：做一件事')
  assert.equal(stripFence('目标：做一件事'), '目标：做一件事')
})

test('same-origin fence accepts same host and rejects foreign origin', () => {
  assert.equal(sameOriginAllowed({ headers: { host: '127.0.0.1:57591' } }), true)
  assert.equal(sameOriginAllowed({ headers: { host: '127.0.0.1:57591', origin: 'http://127.0.0.1:57591' } }), true)
  assert.equal(sameOriginAllowed({ headers: { host: '127.0.0.1:57591', origin: 'https://evil.example' } }), false)
})

test('route rewrites draft with captured route and returns stripped text', async () => {
  let registered
  let requestOptions
  const fakeCtx = {
    logger: { warn() {}, info() {} },
    on() { return () => {} },
    get() { return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) } },
    sessions: { get() { return undefined } },
    llm: {
      async resolveModelInfo() { return { defaultMaxTokens: 8192, context: { contextWindow: 128000 } } },
      async *stream(options) {
        requestOptions = options
        yield { type: 'text-delta', text: '```text\n' }
        yield { type: 'text-delta', text: '目标：完成优化\n```' }
      },
    },
    webServer: { register(route) { registered = route; return () => {} } },
    effect(fn) { fn() },
  }
  apply(fakeCtx)
  assert.ok(registered)
  assert.equal(registered.path, '/api/dsh-composer-improve/enhance')
  assert.equal(registered.kind, 'exact')

  const listeners = []
  const chunk = JSON.stringify({ sessionId: 's1', draft: '帮我优化一下' })
  const req = {
    method: 'POST',
    headers: { host: '127.0.0.1:57591', origin: 'http://127.0.0.1:57591' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(chunk) },
  }
  let status
  let body
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code) { status = code; this.headersSent = true },
    end(payload) { body = JSON.parse(payload); this.writableEnded = true },
  }
  await registered.handler(req, res)
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.text, '目标：完成优化')
  assert.equal(body.route.provider, 'fake-provider')
  assert.equal(requestOptions.provider, 'fake-provider')
  assert.equal(requestOptions.model, 'fake-model')
  assert.equal(requestOptions.reasoningEffort, 'low')
  assert.equal(requestOptions.maxTokens, 8192)
  assert.equal(requestOptions.messages[0].role, 'user')
})

test('output budget follows model defaultMaxTokens and contextWindow', async () => {
  const route = { provider: 'p', model: 'm' }
  const withMeta = async (meta) => ({
    async resolveModelInfo() { return meta },
  })
  assert.equal((await resolveOutputBudget({ llm: await withMeta({ defaultMaxTokens: 4096 }) }, route, '短草稿')).maxTokens, 4096)
  const cappable = await resolveOutputBudget(
    { llm: await withMeta({ defaultMaxTokens: 16384, context: { contextWindow: 6000 } }) },
    route,
    '目标：这是一段用于测试上下文窗口扣减的提示词输入。'.repeat(20),
  )
  assert.ok(cappable.maxTokens > 0 && cappable.maxTokens < 16384, JSON.stringify(cappable))
  const fallback = await resolveOutputBudget({ llm: {} }, route, '短草稿')
  assert.equal(fallback.maxTokens, 8192)
  const tooLong = await resolveOutputBudget(
    { llm: await withMeta({ defaultMaxTokens: 8192, context: { contextWindow: 2000 } }) },
    route,
    '很长的输入'.repeat(800),
  )
  assert.equal(tooLong.maxTokens, 0)
  assert.match(tooLong.error, /上下文窗口/)
})

test('token estimator is conservative for CJK and compresses ASCII', () => {
  assert.equal(estimateTokens('你好世界'), 4)
  assert.equal(estimateTokens('abcdef'), 2)
  assert.equal(estimateTokens(''), 0)
})

test('reasoning-only max-tokens finish returns a clear empty-result error', async () => {
  let registered
  const fakeCtx = {
    logger: { warn() {} },
    on() { return () => {} },
    get() { return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) } },
    sessions: { get() { return undefined } },
    llm: {
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'thinking...' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
    webServer: { register(route) { registered = route; return () => {} } },
    effect(fn) { fn() },
  }
  apply(fakeCtx)
  const req = {
    method: 'POST',
    headers: { host: '127.0.0.1:57591' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ draft: '随便写点什么' })) },
  }
  let status
  let body
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead(code) { status = code; this.headersSent = true },
    end(payload) { body = JSON.parse(payload); this.writableEnded = true },
  }
  await registered.handler(req, res)
  assert.equal(status, 502)
  assert.match(body.error, /推理占满/)
})

test('route rejects empty draft without calling the model', async () => {
  let called = false
  let registered
  const fakeCtx = {
    logger: { warn() {} },
    on() { return () => {} },
    get() { return undefined },
    sessions: { get() { return undefined } },
    llm: { async *stream() { called = true; yield { type: 'text-delta', text: 'x' } } },
    webServer: { register(route) { registered = route; return () => {} } },
    effect(fn) { fn() },
  }
  apply(fakeCtx)
  const req = {
    method: 'POST',
    headers: { host: '127.0.0.1:57591' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ draft: '   ' })) },
  }
  let status
  let body
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead(code) { status = code; this.headersSent = true },
    end(payload) { body = JSON.parse(payload); this.writableEnded = true },
  }
  await registered.handler(req, res)
  assert.equal(called, false)
  assert.equal(status, 400)
  assert.equal(body.error, '草稿为空')
})
test('finish reason object is read from kind and reported in the empty-result error', async () => {
  let registered
  const fakeCtx = {
    logger: { warn() {} },
    on() { return () => {} },
    get() { return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) } },
    sessions: { get() { return undefined } },
    llm: {
      async *stream() {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
      },
    },
    webServer: { register(route) { registered = route; return () => {} } },
    effect(fn) { fn() },
  }
  apply(fakeCtx)
  const req = {
    method: 'POST',
    headers: { host: '127.0.0.1:57591' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ draft: '优化一下' })) },
  }
  let status
  let body
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead(code) { status = code; this.headersSent = true },
    end(payload) { body = JSON.parse(payload); this.writableEnded = true },
  }
  await registered.handler(req, res)
  assert.equal(status, 502)
  assert.match(body.error, /模型未返回正文（finish=aborted）/)
})

test('manifest and client target the latest DSH surfaces', async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines.dsh, '^0.4.1-alpha.1')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'))
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.ok(pkg.files.includes('locale/*.json'))
  assert.ok(pkg.files.includes('icon.svg'))
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /window\.__ModuleLoader__\.load\(\{\s*id: 'dsh-composer-improve'/)
  assert.match(client, /conversation\.input\.right/)
  assert.match(client, /--dsw-alias-state-error-primary/)
  assert.doesNotMatch(client, /--dsw-alias-label-error/)
})
