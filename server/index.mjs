import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'server-data'))
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT_DIR, 'dist'))
const HOST = process.env.HOST || '0.0.0.0'
const PORT = Number(process.env.PORT || process.env.AI_IMAGE_PORT || 8787)
const BACKGROUND_UPLOAD_PIXHOST = String(process.env.BACKGROUND_UPLOAD_PIXHOST || 'false').toLowerCase() === 'true'
const AUTH_ENABLED = false
const REGISTRATION_ENABLED = false
const SESSION_TTL_MS = clamp(Number(process.env.SESSION_TTL_DAYS || 30), 1, 365, 30) * 24 * 60 * 60 * 1000
const IDENTITY_TOKEN_MIN_LENGTH = 10
const DERIVED_OWNER_HASH_RE = /^[a-f0-9]{64}$/i

const SIZE_MAP = {
  standard: {
    '1:1': '1024x1024',
    '2:3': '1024x1536',
    '3:2': '1536x1024',
    '3:4': '768x1024',
    '4:3': '1024x768',
    '9:16': '1008x1792',
    '16:9': '1792x1008',
  },
  '2k': {
    '1:1': '2048x2048',
    '2:3': '1344x2016',
    '3:2': '2016x1344',
    '3:4': '1536x2048',
    '4:3': '2048x1536',
    '9:16': '1152x2048',
    '16:9': '2048x1152',
  },
  '4k': {
    '1:1': '2880x2880',
    '2:3': '2336x3504',
    '3:2': '3504x2336',
    '3:4': '2448x3264',
    '4:3': '3264x2448',
    '9:16': '2160x3840',
    '16:9': '3840x2160',
  },
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Identity-Token, Authorization',
}

const PIXHOST_UPLOAD_URL = 'https://api.pixhost.to/images'
const PIXHOST_MAX_BYTES = 10 * 1024 * 1024
const PIXHOST_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif'])

class JsonStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.tasksDir = path.join(dataDir, 'tasks')
    this.imagesDir = path.join(dataDir, 'images')
    this.inputsDir = path.join(dataDir, 'inputs')
    this.tmpDir = path.join(dataDir, 'tmp')
    this.usersPath = path.join(dataDir, 'users.json')
    this.sessionsPath = path.join(dataDir, 'sessions.json')
    this.statsPath = path.join(dataDir, 'stats.json')
    this.queue = Promise.resolve()
  }

  async init() {
    await Promise.all([
      fs.mkdir(this.tasksDir, { recursive: true }),
      fs.mkdir(this.imagesDir, { recursive: true }),
      fs.mkdir(this.inputsDir, { recursive: true }),
      fs.mkdir(this.tmpDir, { recursive: true }),
    ])
  }

  enqueue(action) {
    const next = this.queue.then(action, action)
    this.queue = next.catch(() => undefined)
    return next
  }

  taskPath(taskId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) return null
    return path.join(this.tasksDir, `${taskId}.json`)
  }

  async saveTask(record) {
    return this.enqueue(async () => {
      const filePath = this.taskPath(record.id)
      if (!filePath) throw new Error('任务 ID 无效')
      await writeJsonAtomic(filePath, record, this.tmpDir)
      return record
    })
  }

  async updateTask(taskId, mutator) {
    return this.enqueue(async () => {
      const record = await this.readTaskUnlocked(taskId)
      if (!record) return null
      const updated = await mutator(record) || record
      await writeJsonAtomic(this.taskPath(taskId), updated, this.tmpDir)
      return updated
    })
  }

  async getTask(taskId) {
    return this.readTaskUnlocked(taskId)
  }

  async readTaskUnlocked(taskId) {
    const filePath = this.taskPath(taskId)
    if (!filePath) return null
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async listTasks(limit) {
    const entries = await fs.readdir(this.tasksDir).catch(() => [])
    const records = []
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      try {
        const record = JSON.parse(await fs.readFile(path.join(this.tasksDir, entry), 'utf8'))
        records.push(record)
      } catch {}
    }
    return records
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, limit)
  }

  async getUsers() {
    try {
      const data = JSON.parse(await fs.readFile(this.usersPath, 'utf8'))
      return Array.isArray(data.users) ? data.users : []
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }

  async findUserByUsername(username) {
    const normalized = normalizeUsername(username)
    const users = await this.getUsers()
    return users.find((user) => user.usernameLower === normalized) || null
  }

  async getUserById(userId) {
    const users = await this.getUsers()
    return users.find((user) => user.id === userId) || null
  }

  async createUser(username, password) {
    return this.enqueue(async () => {
      const normalized = normalizeUsername(username)
      if (!isValidUsername(username)) throw new Error('用户名需为 3-64 位，只能包含字母、数字、点、下划线、短横线或 @')
      if (String(password || '').length < 8) throw new Error('密码至少 8 位')

      const users = await this.getUsers()
      if (users.some((user) => user.usernameLower === normalized)) throw new Error('用户名已存在')

      const now = Date.now()
      const user = {
        id: createUserId(),
        username: String(username).trim(),
        usernameLower: normalized,
        passwordHash: await hashPassword(password),
        disabled: false,
        createdAt: now,
        updatedAt: now,
      }
      users.push(user)
      await writeJsonAtomic(this.usersPath, { users }, this.tmpDir)
      return publicUser(user)
    })
  }

  async getSessions() {
    try {
      const data = JSON.parse(await fs.readFile(this.sessionsPath, 'utf8'))
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw error
    }
  }

  async createSession(userId) {
    return this.enqueue(async () => {
      const sessions = await this.getSessions()
      const now = Date.now()
      const token = crypto.randomBytes(32).toString('base64url')
      sessions[hashToken(token)] = {
        userId,
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now + SESSION_TTL_MS,
      }
      await writeJsonAtomic(this.sessionsPath, pruneSessions(sessions, now), this.tmpDir)
      return token
    })
  }

  async getUserBySessionToken(token) {
    if (!token) return null
    return this.enqueue(async () => {
      const sessions = await this.getSessions()
      const tokenHash = hashToken(token)
      const session = sessions[tokenHash]
      const now = Date.now()
      if (!session || Number(session.expiresAt) <= now) {
        if (session) {
          delete sessions[tokenHash]
          await writeJsonAtomic(this.sessionsPath, sessions, this.tmpDir)
        }
        return null
      }

      const user = await this.getUserById(session.userId)
      if (!user || user.disabled) return null
      session.lastSeenAt = now
      sessions[tokenHash] = session
      await writeJsonAtomic(this.sessionsPath, pruneSessions(sessions, now), this.tmpDir)
      return publicUser(user)
    })
  }

  async deleteSession(token) {
    if (!token) return
    await this.enqueue(async () => {
      const sessions = await this.getSessions()
      delete sessions[hashToken(token)]
      await writeJsonAtomic(this.sessionsPath, sessions, this.tmpDir)
    })
  }

  async markInterruptedTasksFailed() {
    const tasks = await this.listTasks(10000)
    const interrupted = new Set(['queued', 'running', 'uploading'])
    const now = Date.now()
    await Promise.all(tasks
      .filter((task) => interrupted.has(task.status))
      .map((task) => this.updateTask(task.id, (record) => ({
        ...record,
        status: 'failed',
        error: '服务重启导致后台任务中断，请重新提交或重试',
        updatedAt: now,
        completedAt: now,
      }))))
  }

  async getStats() {
    try {
      return JSON.parse(await fs.readFile(this.statsPath, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw error
    }
  }

  async incrementGeneratedStats(count, now, ownerHash) {
    const today = getBeijingDateKey(now)
    await this.enqueue(async () => {
      const stats = await this.getStats()
      stats.total_generated = Number(stats.total_generated || 0) + count
      stats[`daily_${today}`] = Number(stats[`daily_${today}`] || 0) + count
      if (ownerHash) {
        const ownerStats = stats.owners && typeof stats.owners === 'object' ? stats.owners : {}
        const current = ownerStats[ownerHash] && typeof ownerStats[ownerHash] === 'object' ? ownerStats[ownerHash] : {}
        const daily = current.daily && typeof current.daily === 'object' ? current.daily : {}
        current.total_generated = Number(current.total_generated || 0) + count
        daily[today] = Number(daily[today] || 0) + count
        current.daily = daily
        current.updated_at = now
        ownerStats[ownerHash] = current
        stats.owners = ownerStats
      }
      stats.updated_at = now
      await writeJsonAtomic(this.statsPath, stats, this.tmpDir)
    })
  }
}

const store = new JsonStore(DATA_DIR)
await store.init()
await store.markInterruptedTasksFailed()

const server = createServer(async (req, res) => {
  try {
    const request = toWebRequest(req)
    const response = await handleRequest(request)
    await sendWebResponse(response, res)
  } catch (error) {
    console.error(error)
    await sendWebResponse(jsonError('internal_error', error instanceof Error ? error.message : '服务器内部错误', 500), res)
  }
})

server.requestTimeout = 0
server.headersTimeout = 0
server.listen(PORT, HOST, () => {
  console.log(`AI Image Generate server listening on http://${HOST}:${PORT}`)
  console.log(`Data directory: ${DATA_DIR}`)
  console.log(`Static directory: ${PUBLIC_DIR}`)
})

function toWebRequest(req) {
  const protocol = firstHeader(req.headers['x-forwarded-proto']) || 'http'
  const host = firstHeader(req.headers.host) || `127.0.0.1:${PORT}`
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(key, item))
    else if (typeof value === 'string') headers.set(key, value)
  }
  const method = req.method || 'GET'
  const hasBody = method !== 'GET' && method !== 'HEAD'
  return new Request(`${protocol}://${host}${req.url || '/'}`, {
    method,
    headers,
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? 'half' : undefined,
  })
}

async function sendWebResponse(response, res) {
  res.statusCode = response.status
  res.statusMessage = response.statusText
  response.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })
  if (!response.body) {
    res.end()
    return
  }
  await response.body.pipeTo(Writable.toWeb(res))
}

function firstHeader(value) {
  return Array.isArray(value) ? value[0] : value
}

async function handleRequest(request) {
  const url = new URL(request.url)

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  if (url.pathname === '/api/auth/config') {
    return json({ ok: true, authEnabled: AUTH_ENABLED, registrationEnabled: AUTH_ENABLED && REGISTRATION_ENABLED })
  }

  if (url.pathname === '/api/auth/register') {
    if (!AUTH_ENABLED) return jsonError('bad_request', '当前后端未开启用户系统', 404)
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    return handleRegister(request)
  }

  if (url.pathname === '/api/auth/login') {
    if (!AUTH_ENABLED) return jsonError('bad_request', '当前后端未开启用户系统', 404)
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    return handleLogin(request)
  }

  if (url.pathname === '/api/auth/me') {
    if (!AUTH_ENABLED) return json({ ok: true, user: null, authEnabled: false })
    if (request.method !== 'GET') return jsonError('bad_request', '仅支持 GET 请求', 405)
    const auth = await requireUser(request)
    if (auth.response) return auth.response
    return json({ ok: true, user: auth.user })
  }

  if (url.pathname === '/api/auth/logout') {
    if (!AUTH_ENABLED) return json({ ok: true })
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    const token = getBearerToken(request)
    await store.deleteSession(token)
    return json({ ok: true })
  }

  if (url.pathname === '/api/health') {
    return json({ ok: true, message: 'Self-hosted Node API is ready', background: true, storage: 'local', isolation: 'identity-token' })
  }

  if (url.pathname === '/api/generate-stream') {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    return handleGenerateStream(request)
  }

  if (url.pathname === '/api/upload-pixhost') {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    return handlePixhostUpload(request)
  }

  if (url.pathname === '/api/image-proxy') {
    if (request.method !== 'GET') return jsonError('bad_request', '仅支持 GET 请求', 405)
    return handleImageProxy(request)
  }

  if (url.pathname === '/api/stats') {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'GET') return jsonError('bad_request', '仅支持 GET 请求', 405)
    return handleStats(auth.ownerHash)
  }

  if (url.pathname === '/api/background-tasks') {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method === 'POST') return handleCreateBackgroundTask(request, auth.ownerHash)
    if (request.method === 'GET') return handleListBackgroundTasks(request, auth.ownerHash)
    return jsonError('bad_request', '仅支持 GET / POST 请求', 405)
  }

  const retryMatch = url.pathname.match(/^\/api\/background-tasks\/([^/]+)\/retry$/)
  if (retryMatch) {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'POST') return jsonError('bad_request', '仅支持 POST 请求', 405)
    return handleRetryBackgroundTask(decodeURIComponent(retryMatch[1]), request, auth.ownerHash)
  }

  const taskImageMatch = url.pathname.match(/^\/api\/background-tasks\/([^/]+)\/images\/(\d+)$/)
  if (taskImageMatch) {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'GET') return jsonError('bad_request', '仅支持 GET 请求', 405)
    return handleGetTaskImage(decodeURIComponent(taskImageMatch[1]), Number(taskImageMatch[2]), auth.ownerHash)
  }

  const taskMatch = url.pathname.match(/^\/api\/background-tasks\/([^/]+)$/)
  if (taskMatch) {
    const auth = await requireApiAccess(request)
    if (auth.response) return auth.response
    if (request.method !== 'GET') return jsonError('bad_request', '仅支持 GET 请求', 405)
    return handleGetBackgroundTask(decodeURIComponent(taskMatch[1]), auth.ownerHash)
  }

  if (url.pathname.startsWith('/api/')) return jsonError('bad_request', '接口不存在', 404)
  return serveStatic(request)
}

async function handleRegister(request) {
  if (!REGISTRATION_ENABLED) return jsonError('bad_request', '当前站点已关闭注册', 403)

  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  try {
    const user = await store.createUser(payload.username, payload.password)
    const token = await store.createSession(user.id)
    return json({ ok: true, user, token })
  } catch (error) {
    return jsonError('bad_request', error instanceof Error ? error.message : '注册失败', 400)
  }
}

async function handleLogin(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  const user = await store.findUserByUsername(payload.username || '')
  if (!user || user.disabled) return jsonError('auth_error', '用户名或密码错误', 401)
  const ok = await verifyPassword(payload.password || '', user.passwordHash)
  if (!ok) return jsonError('auth_error', '用户名或密码错误', 401)

  const token = await store.createSession(user.id)
  return json({ ok: true, user: publicUser(user), token })
}

async function handleGenerateStream(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  let data
  try {
    data = normalizePayload(payload)
  } catch (error) {
    return jsonError('invalid_config', error instanceof Error ? error.message : '参数无效', 400)
  }

  const { readable, writable } = new TransformStream()
  const writer = writable.getWriter()
  void streamGenerate(writer, data).catch(() => undefined)

  return new Response(readable, {
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}

async function streamGenerate(writer, data) {
  const encoder = new TextEncoder()
  const startedAt = Date.now()
  let closed = false
  let writeChain = Promise.resolve()

  function send(event, payload) {
    if (closed) return writeChain
    const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    writeChain = writeChain.then(() => writer.write(encoder.encode(chunk))).catch(() => { closed = true })
    return writeChain
  }

  const pingTimer = setInterval(() => { void send('ping', { time: Date.now() }) }, 10_000)

  try {
    await send('start', { mode: data.mode, ratio: data.ratio, resolution: data.resolution, size: data.size, model: data.model, count: data.count })
    const tasks = Array.from({ length: data.count }, (_, index) => () => generateOne(data, index))
    await runPoolWithEmit(tasks, data.concurrency, async (result) => { await send('result', result) })
    await send('done', { ok: true, elapsedMs: Date.now() - startedAt })
  } catch (error) {
    await send('error', { ok: false, type: 'internal_error', message: error instanceof Error ? error.message : '流式生成失败', status: 500 })
  } finally {
    clearInterval(pingTimer)
    await writeChain.catch(() => undefined)
    if (!closed) await writer.close().catch(() => undefined)
  }
}

async function handlePixhostUpload(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  try {
    const uploaded = await uploadDataUrlToPixhost(payload.image || '', payload.fileName)
    return json({ ok: true, name: uploaded.name, showUrl: uploaded.showUrl, thumbUrl: uploaded.thumbUrl })
  } catch (error) {
    const message = error instanceof Error ? error.message : '图床上传失败'
    return jsonError(message.includes('10MB') ? 'bad_request' : 'upstream_error', message, message.includes('10MB') ? 413 : 400)
  }
}

async function handleImageProxy(request) {
  const requestUrl = new URL(request.url)
  const target = requestUrl.searchParams.get('url') || ''
  let imageUrl

  try {
    imageUrl = new URL(normalizePublicUrl(target))
  } catch {
    return jsonError('bad_request', '图片代理 URL 无效', 400)
  }

  if (!isAllowedPixhostUrl(imageUrl)) {
    return jsonError('bad_request', '图片代理仅允许 PiXhost 图片域名', 400)
  }

  const upstream = await fetch(imageUrl.toString(), {
    headers: {
      Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*,*/*;q=0.8',
      'User-Agent': 'AI-Image-Generate-Server/1.0',
    },
  })

  if (!upstream.ok) {
    return jsonError('upstream_error', `图片代理下载失败：HTTP ${upstream.status}`, upstream.status)
  }

  const contentType = upstream.headers.get('Content-Type') || 'application/octet-stream'
  if (!contentType.toLowerCase().startsWith('image/')) {
    return jsonError('upstream_error', '图片代理只允许图片响应', 415)
  }

  return withImageProxyHeaders(upstream)
}

async function handleCreateBackgroundTask(request, ownerHash) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  let data
  try {
    data = normalizePayload(payload)
  } catch (error) {
    return jsonError('invalid_config', error instanceof Error ? error.message : '参数无效', 400)
  }

  try {
    const taskId = createTaskId()
    const inputImages = data.mode === 'image-to-image'
      ? await storeReferenceImagesLocally(taskId, data.inputImages, ownerHash)
      : []
    const backgroundPayload = { ...data, inputImages }
    const now = Date.now()
    const record = {
      id: taskId,
      ownerHash,
      status: 'queued',
      mode: backgroundPayload.mode,
      prompt: backgroundPayload.prompt,
      ratio: backgroundPayload.ratio,
      resolution: backgroundPayload.resolution,
      size: backgroundPayload.size,
      model: backgroundPayload.model,
      count: backgroundPayload.count,
      concurrency: backgroundPayload.concurrency,
      request: toStoredRequest(backgroundPayload),
      results: [],
      createdAt: now,
      updatedAt: now,
    }

    await store.saveTask(record)
    void runBackgroundTask(taskId, backgroundPayload, ownerHash).catch((error) => {
      const message = error instanceof Error ? error.message : '后台任务执行失败'
      void markTaskFailed(taskId, message)
    })

    return json({ ok: true, task: publicTaskFromRecord(record) })
  } catch (error) {
    return jsonError('internal_error', error instanceof Error ? error.message : '创建后台任务失败', 500)
  }
}

async function handleRetryBackgroundTask(taskId, request, ownerHash) {
  const source = await store.getTask(taskId)
  if (!source) return jsonError('bad_request', '后台任务不存在', 404)
  if (!canAccessRecord(source, ownerHash)) return jsonError('bad_request', '后台任务不存在', 404)

  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonError('bad_request', '请求体不是有效 JSON', 400)
  }

  const stored = parseStoredRequest(source.request)
  const apiKey = String(payload.apiKey || '').trim()
  if (!apiKey) return jsonError('invalid_config', '重试后台任务需要当前浏览器重新提供 API Key，后端不会把 Key 写入本地任务文件', 400)

  try {
    const retryId = createTaskId('retry')
    const workflowPayload = {
      mode: stored.mode,
      prompt: stored.prompt,
      ratio: stored.ratio,
      resolution: stored.resolution,
      size: getImageSize(stored.ratio, stored.resolution),
      model: String(payload.model || stored.model || '').trim(),
      baseUrl: normalizeBaseUrl(String(payload.baseUrl || stored.baseUrl || '').trim()),
      apiKey,
      timeoutSec: clamp(Number(payload.timeoutSec ?? stored.timeoutSec), 10, 900, stored.timeoutSec || 420),
      count: clamp(Number(stored.count), 1, 12, 1),
      concurrency: clamp(Number(payload.concurrency ?? stored.concurrency), 1, 6, stored.concurrency || 2),
      inputImages: stored.inputImages || [],
    }

    if (!workflowPayload.model) throw new Error('模型不能为空')
    if (workflowPayload.mode === 'image-to-image' && workflowPayload.inputImages.length === 0) {
      throw new Error('图生图重试缺少已保存的参考图')
    }

    const now = Date.now()
    const record = {
      id: retryId,
      ownerHash,
      status: 'queued',
      mode: workflowPayload.mode,
      prompt: workflowPayload.prompt,
      ratio: workflowPayload.ratio,
      resolution: workflowPayload.resolution,
      size: workflowPayload.size,
      model: workflowPayload.model,
      count: workflowPayload.count,
      concurrency: workflowPayload.concurrency,
      request: { ...toStoredRequest(workflowPayload), retryOf: taskId },
      retryOf: taskId,
      results: [],
      createdAt: now,
      updatedAt: now,
    }

    await store.saveTask(record)
    void runBackgroundTask(retryId, workflowPayload, ownerHash).catch((error) => {
      const message = error instanceof Error ? error.message : '后台任务执行失败'
      void markTaskFailed(retryId, message)
    })

    return json({ ok: true, task: publicTaskFromRecord(record) })
  } catch (error) {
    return jsonError('internal_error', error instanceof Error ? error.message : '创建重试任务失败', 500)
  }
}

async function runBackgroundTask(taskId, payload, ownerHash) {
  const startedAt = Date.now()
  await store.updateTask(taskId, (record) => ({ ...record, status: 'running', updatedAt: Date.now() }))

  try {
    const results = new Array(payload.count)
    const tasks = Array.from({ length: payload.count }, (_, index) => async () => {
      const result = await generateOneAndStore(payload, index, taskId)
      results[index] = stripImage(result)
      await store.updateTask(taskId, (record) => ({
        ...record,
        status: 'uploading',
        results: results.filter(Boolean),
        updatedAt: Date.now(),
      }))
      return result
    })

    await runPoolWithEmit(tasks, payload.concurrency, () => undefined)
    const compactResults = results.filter(Boolean)
    const okCount = compactResults.filter((item) => item.ok && (item.remoteUrl || item.localImageUrl)).length
    const status = okCount === payload.count ? 'completed' : okCount > 0 ? 'partial_failed' : 'failed'
    const error = status === 'failed'
      ? compactResults.map((item) => item.error || item.uploadError).filter(Boolean).join('；').slice(0, 800) || '后台任务失败'
      : undefined
    const completedAt = Date.now()

    await store.updateTask(taskId, (record) => ({
      ...record,
      status,
      results: compactResults,
      error,
      updatedAt: completedAt,
      completedAt,
      elapsedMs: completedAt - startedAt,
    }))
    if (okCount > 0) await store.incrementGeneratedStats(okCount, completedAt, ownerHash)
  } catch (error) {
    const message = error instanceof Error ? error.message : '后台任务执行失败'
    await markTaskFailed(taskId, message)
    throw error
  }
}

async function handleGetBackgroundTask(taskId, ownerHash) {
  const task = await store.getTask(taskId)
  if (!task) return jsonError('bad_request', '后台任务不存在', 404)
  if (!canAccessRecord(task, ownerHash)) return jsonError('bad_request', '后台任务不存在', 404)
  return json({ ok: true, task: publicTaskFromRecord(task) })
}

async function handleGetTaskImage(taskId, index, ownerHash) {
  if (!Number.isInteger(index) || index < 0) return jsonError('bad_request', '图片序号无效', 400)
  const task = await store.getTask(taskId)
  if (!task) return jsonError('bad_request', '后台任务不存在', 404)
  if (!canAccessRecord(task, ownerHash)) return jsonError('bad_request', '后台任务不存在', 404)
  const result = Array.isArray(task.results) ? task.results.find((item) => Number(item.index) === index) : null
  const localFilePath = result?.localFilePath
  if (!localFilePath) return jsonError('bad_request', '本地回传图片不存在或已清理', 404)

  const resolved = path.resolve(localFilePath)
  if (!isPathInside(DATA_DIR, resolved)) return jsonError('bad_request', '本地图片路径无效', 400)

  try {
    const bytes = await fs.readFile(resolved)
    const mime = result.mime || contentTypeForPath(resolved) || 'image/png'
    return new Response(bytes, {
      headers: {
        ...CORS_HEADERS,
        'Content-Type': mime,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=86400',
        'Content-Disposition': `inline; filename="ai-image-${taskId}-${index + 1}.${mimeToExtension(mime)}"`,
      },
    })
  } catch (error) {
    if (error?.code === 'ENOENT') return jsonError('bad_request', '本地回传图片不存在或已清理', 404)
    throw error
  }
}

async function handleListBackgroundTasks(request, ownerHash) {
  const url = new URL(request.url)
  const limit = clamp(Number(url.searchParams.get('limit') || 20), 1, 100, 20)
  const tasks = await store.listTasks(10000)
  return json({ ok: true, tasks: tasks.filter((task) => canAccessRecord(task, ownerHash)).slice(0, limit).map(publicTaskFromRecord) })
}

async function handleStats(ownerHash) {
  const stats = await store.getStats()
  const today = getBeijingDateKey(Date.now())
  const ownerStats = ownerHash ? (stats.owners && typeof stats.owners === 'object' ? stats.owners[ownerHash] || {} : {}) : null
  const daily = ownerStats?.daily && typeof ownerStats.daily === 'object' ? ownerStats.daily : null
  return json({
    ok: true,
    stats: {
      today,
      todayGenerated: ownerStats ? Number(daily?.[today] || 0) : Number(stats[`daily_${today}`] || 0),
      totalGenerated: ownerStats ? Number(ownerStats.total_generated || 0) : Number(stats.total_generated || 0),
    },
  })
}

async function markTaskFailed(taskId, message) {
  const now = Date.now()
  await store.updateTask(taskId, (record) => ({
    ...record,
    status: 'failed',
    error: message,
    updatedAt: now,
    completedAt: now,
  }))
}

async function requireApiAccess(request) {
  return requireOwnerHash(request)
}

function requireOwnerHash(request) {
  const token = normalizeIdentityToken(request.headers.get('X-Identity-Token') || '')
  if (DERIVED_OWNER_HASH_RE.test(token)) return { ownerHash: token.toLowerCase() }
  const validation = validateSpacePassword(token)
  if (!validation.ok) return { response: jsonError('auth_error', validation.message || '空间密码无效', 401) }
  return { ownerHash: hashIdentityToken(token) }
}

function normalizeIdentityToken(value) {
  return String(value || '').trim()
}

function validateSpacePassword(value) {
  const password = String(value || '').trim()
  if (password.length < IDENTITY_TOKEN_MIN_LENGTH) {
    return { ok: false, message: `空间密码至少需要 ${IDENTITY_TOKEN_MIN_LENGTH} 位` }
  }

  const compact = password.replace(/\s+/g, '')
  const lower = compact.toLowerCase()
  if (!compact) return { ok: false, message: '空间密码不能只包含空格' }
  if (/^(.)\1+$/.test(compact)) return { ok: false, message: '空间密码过于简单：不能使用同一个字符重复' }
  if (/(.)\1{5,}/.test(compact)) return { ok: false, message: '空间密码过于简单：不能包含大量连续重复字符' }
  if (isSequential(lower)) return { ok: false, message: '空间密码过于简单：不能使用连续数字或连续字母' }
  if (hasRepeatedPattern(lower)) return { ok: false, message: '空间密码过于简单：不能使用重复片段' }
  if (containsKeyboardSequence(lower)) return { ok: false, message: '空间密码过于简单：不能使用键盘顺序' }
  if (containsWeakWord(lower)) return { ok: false, message: '空间密码过于简单：不能使用常见弱密码词' }
  if (isDateLike(lower)) return { ok: false, message: '空间密码过于简单：不能使用明显日期或年份重复' }

  const categories = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^a-zA-Z0-9]/.test(password),
  ].filter(Boolean).length
  if (categories < 3) {
    return { ok: false, message: '空间密码过于简单：建议同时包含大小写字母、数字和符号中的至少三类' }
  }

  return { ok: true }
}

function hashIdentityToken(token) {
  return crypto.createHash('sha256').update(`ai-image-generate-owner:v1:${token.trim()}`).digest('hex')
}

function isSequential(value) {
  if (value.length < IDENTITY_TOKEN_MIN_LENGTH) return false
  const digits = '012345678901234567890'
  const reverseDigits = '098765432109876543210'
  const letters = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz'
  const reverseLetters = 'zyxwvutsrqponmlkjihgfedcbazyxwvutsrqponmlkjihgfedcba'
  return digits.includes(value) || reverseDigits.includes(value) || letters.includes(value) || reverseLetters.includes(value)
}

function hasRepeatedPattern(value) {
  for (let size = 1; size <= Math.floor(value.length / 2); size += 1) {
    if (value.length % size !== 0) continue
    const part = value.slice(0, size)
    if (part.repeat(value.length / size) === value) return true
  }
  return false
}

function containsKeyboardSequence(value) {
  const keyboardRows = [
    'qwertyuiop',
    'poiuytrewq',
    'asdfghjkl',
    'lkjhgfdsa',
    'zxcvbnm',
    'mnbvcxz',
    '1qaz2wsx3edc4rfv5tgb',
    '0okm9ijn8uhb7ygv6tfc',
  ]
  return keyboardRows.some((row) => value.includes(row.slice(0, Math.min(row.length, Math.max(6, value.length)))))
    || ['qwerty', 'asdfgh', 'zxcvbn', '1qaz2wsx', 'qwerty123', 'qwertyuiop'].some((item) => value.includes(item))
}

function containsWeakWord(value) {
  const normalized = value.replace(/[^a-z0-9]/g, '')
  const weakWords = [
    'password',
    'admin',
    'administrator',
    'letmein',
    'welcome',
    'iloveyou',
    'qwerty',
    'testtest',
    'aiimage',
    'aigenerate',
    'imagegenerate',
    'cloudtask',
    'myspace',
  ]
  return weakWords.some((word) => normalized.includes(word))
}

function isDateLike(value) {
  if (!/^\d+$/.test(value)) return false
  if (/^(19|20)\d{2}\1/.test(value)) return true
  if (/^(19|20)\d{2}$/.test(value.slice(0, 4)) && hasRepeatedPattern(value)) return true
  return /^(19|20)\d{6,}$/.test(value)
}

async function requireUser(request) {
  const token = getBearerToken(request)
  const user = token ? await store.getUserBySessionToken(token) : null
  if (!user) return { response: jsonError('auth_error', '请先登录', 401) }
  return { user }
}

function getBearerToken(request) {
  return request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim() || ''
}

function requireAccessPassword(request) {
  const expected = String(process.env.ACCESS_PASSWORD || '').trim()
  if (!expected || expected === 'change-me') {
    return jsonError('invalid_config', '后端访问密码尚未配置，请先设置环境变量 ACCESS_PASSWORD', 503)
  }

  const header = request.headers.get('X-Access-Password')?.trim()
  const bearer = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim()
  const provided = header || bearer || ''
  if (provided !== expected) return jsonError('auth_error', '后端访问密码错误或缺失', 401)
  return null
}

function canAccessRecord(record, ownerHash) {
  return Boolean(ownerHash && record?.ownerHash === ownerHash)
}

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase()
}

function isValidUsername(username) {
  const value = String(username || '').trim()
  return /^[a-zA-Z0-9_.@-]{3,64}$/.test(value)
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
  }
}

function createUserId() {
  return `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function pruneSessions(sessions, now = Date.now()) {
  const pruned = {}
  for (const [tokenHash, session] of Object.entries(sessions)) {
    if (Number(session?.expiresAt || 0) > now) pruned[tokenHash] = session
  }
  return pruned
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const key = await scrypt(password, salt)
  return `scrypt:${salt}:${key.toString('hex')}`
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const [, salt, expectedHex] = parts
  const actual = await scrypt(password, salt)
  const expected = Buffer.from(expectedHex, 'hex')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function scrypt(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password || ''), salt, 64, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
}

function safePathSegment(value) {
  return String(value || 'anonymous').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'anonymous'
}

function normalizePayload(payload) {
  const mode = payload.mode === 'image-to-image' ? 'image-to-image' : 'text-to-image'
  const prompt = String(payload.prompt || '').trim()
  const resolution = isResolution(payload.resolution) ? payload.resolution : 'standard'
  const rawRatio = isRatio(payload.ratio) ? payload.ratio : 'auto'
  const ratio = resolution === 'auto' ? rawRatio : rawRatio === 'auto' ? '1:1' : rawRatio
  const size = getImageSize(ratio, resolution)
  const model = String(payload.model || '').trim()
  const baseUrl = normalizeBaseUrl(String(payload.baseUrl || '').trim())
  const apiKey = String(payload.apiKey || '').trim()
  const timeoutSec = clamp(Number(payload.timeoutSec), 10, 900, 420)
  const count = clamp(Number(payload.count), 1, 12, 1)
  const concurrency = clamp(Number(payload.concurrency), 1, 6, 2)
  const inputImages = normalizeInputImages(payload)

  if (!prompt) throw new Error('提示词不能为空')
  if (!model) throw new Error('模型不能为空')
  if (!apiKey) throw new Error('API Key 不能为空')
  if (mode === 'image-to-image' && inputImages.length === 0) throw new Error('图生图模式缺少参考图')
  return { mode, prompt, ratio, resolution, size, model, baseUrl, apiKey, timeoutSec, count, concurrency, inputImages }
}

function normalizeInputImages(payload) {
  const fromArray = Array.isArray(payload.inputImages) ? payload.inputImages : []
  const legacy = payload.inputImage ? [payload.inputImage] : []
  return [...fromArray, ...legacy]
    .filter((image) => Boolean(image?.dataUrl))
    .slice(0, 8)
}

function normalizeBaseUrl(value) {
  if (!value) throw new Error('API URL 不能为空')
  let trimmed = value.trim()
    .replace(/\/+$/, '')
    .replace(/\/images\/generations$/i, '')
    .replace(/\/images\/edits$/i, '')

  let url
  try { url = new URL(trimmed) } catch { throw new Error('API URL 格式无效') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('API URL 仅支持 http 或 https')

  const allowHttp = String(process.env.ALLOW_HTTP_API || 'true').toLowerCase() === 'true'
  if (url.protocol === 'http:' && !allowHttp) throw new Error('当前后端未允许 HTTP API；如需开启请设置 ALLOW_HTTP_API=true')

  const allowPrivate = String(process.env.ALLOW_PRIVATE_HOSTS || 'false').toLowerCase() === 'true'
  if (!allowPrivate && isBlockedHost(url.hostname)) throw new Error('出于安全考虑，默认不允许代理 localhost、内网或 metadata 地址')
  trimmed = url.toString().replace(/\/+$/, '')
  return trimmed
}

function getImageSize(ratio, resolution) {
  if (ratio === 'auto') return '自动'
  return SIZE_MAP[resolution !== 'auto' ? resolution : 'standard'][ratio]
}

function isRatio(value) {
  return value === 'auto' || (typeof value === 'string' && Object.prototype.hasOwnProperty.call(SIZE_MAP.standard, value))
}

function isResolution(value) {
  return value === 'auto' || value === 'standard' || value === '2k' || value === '4k'
}

function clamp(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function isBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === 'metadata.google.internal' || host === '169.254.169.254') return true
  const parts = host.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

async function runPoolWithEmit(tasks, limit, onResult) {
  const results = new Array(tasks.length)
  let next = 0
  async function worker() {
    while (next < tasks.length) {
      const index = next++
      const result = await tasks[index]()
      results[index] = result
      await onResult(result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()))
  return results
}

async function generateOne(payload, index) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort('timeout'), payload.timeoutSec * 1000)
  try {
    const upstream = payload.mode === 'image-to-image'
      ? await callImageEdit(payload, controller.signal)
      : await callTextImage(payload, controller.signal)

    if (!upstream.ok) {
      return { index, ok: false, status: upstream.status, error: await readUpstreamError(upstream), elapsedMs: Date.now() - startedAt }
    }

    const parsed = await parseImageResponse(upstream, controller.signal)
    if (!parsed.image) return { index, ok: false, error: '上游没有返回可用图片', elapsedMs: Date.now() - startedAt }
    return { index, ok: true, image: parsed.image, mime: parsed.mime, elapsedMs: Date.now() - startedAt }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { index, ok: false, error: formatFetchError(message), elapsedMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timeoutId)
  }
}

async function generateOneAndStore(payload, index, taskId) {
  const startedAt = Date.now()
  const generated = await generateOne(payload, index)
  if (!generated.ok || !generated.image) return stripImage(generated)

  if (BACKGROUND_UPLOAD_PIXHOST) {
    try {
      const uploaded = await uploadDataUrlToPixhost(generated.image, `ai-image-task-${payload.mode}-${Date.now()}-${index + 1}.png`)
      return { index, ok: true, mime: generated.mime, elapsedMs: Date.now() - startedAt, remoteUrl: uploaded.showUrl, remoteThumbUrl: uploaded.thumbUrl }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'PiXhost 上传失败'
      const stored = await storeGeneratedImageLocally(taskId, index, generated.image, generated.mime || 'image/png')
      return {
        index,
        ok: true,
        mime: stored.mime,
        elapsedMs: Date.now() - startedAt,
        localImageUrl: `/api/background-tasks/${encodeURIComponent(taskId)}/images/${index}`,
        localImageBytes: stored.byteSize,
        localFilePath: stored.filePath,
        uploadError: message,
      }
    }
  }

  const stored = await storeGeneratedImageLocally(taskId, index, generated.image, generated.mime || 'image/png')
  return {
    index,
    ok: true,
    mime: stored.mime,
    elapsedMs: Date.now() - startedAt,
    localImageUrl: `/api/background-tasks/${encodeURIComponent(taskId)}/images/${index}`,
    localImageBytes: stored.byteSize,
    localFilePath: stored.filePath,
  }
}

function stripImage(result) {
  const { image, ...rest } = result
  return rest
}

async function storeReferenceImagesLocally(taskId, inputImages, ownerHash) {
  const dir = path.join(store.inputsDir, safePathSegment(ownerHash), taskId)
  await fs.mkdir(dir, { recursive: true })
  const saved = []
  for (let index = 0; index < inputImages.length; index += 1) {
    const inputImage = inputImages[index]
    const parsed = parseDataUrlParts(inputImage.dataUrl || '', inputImage.type || 'image/png')
    const filePath = path.join(dir, `${index}.${mimeToExtension(parsed.mime)}`)
    await fs.writeFile(filePath, base64ToBytes(parsed.base64))
    saved.push({
      name: inputImage.name || `reference-${index + 1}.${mimeToExtension(parsed.mime)}`,
      type: parsed.mime,
      size: inputImage.size || parsed.byteSize,
      filePath,
    })
  }
  return saved
}

async function storeGeneratedImageLocally(taskId, index, dataUrl, fallbackMime) {
  const task = await store.getTask(taskId)
  const dir = path.join(store.imagesDir, safePathSegment(task?.ownerHash), taskId)
  await fs.mkdir(dir, { recursive: true })
  const parsed = parseDataUrlParts(dataUrl, fallbackMime)
  const filePath = path.join(dir, `${index}.${mimeToExtension(parsed.mime)}`)
  await fs.writeFile(filePath, base64ToBytes(parsed.base64))
  return { filePath, mime: parsed.mime, byteSize: parsed.byteSize }
}

function buildUpstreamUrl(baseUrl, requestPath) {
  return `${baseUrl.replace(/\/+$/, '')}/${requestPath.replace(/^\/+/, '')}`
}

function normalizeUploadFileName(value, mime) {
  const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1] || 'png'
  const raw = typeof value === 'string' && value.trim() ? value.trim() : `ai-image.${ext}`
  const safe = raw.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-').slice(0, 96)
  return /\.[a-z0-9]{2,5}$/i.test(safe) ? safe : `${safe}.${ext}`
}

function normalizePublicUrl(value) {
  return value.startsWith('//') ? `https:${value}` : value
}

function isAllowedPixhostUrl(url) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  const host = url.hostname.toLowerCase()
  if (host !== 'pixhost.to' && !host.endsWith('.pixhost.to')) return false
  return (
    url.pathname.startsWith('/images/')
    || url.pathname.startsWith('/show/')
    || url.pathname.startsWith('/thumbs/')
    || /\.(png|jpe?g|gif|webp|avif)$/i.test(url.pathname)
  )
}

function withImageProxyHeaders(response) {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
  headers.set('Cache-Control', 'public, max-age=604800, immutable')
  headers.delete('Set-Cookie')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function toPixhostDirectImageUrl(value) {
  const normalized = normalizePublicUrl(value)
  try {
    const url = new URL(normalized)
    const match = url.pathname.match(/^\/show\/([^/]+)\/(.+)$/)
    if (match && /(^|\.)pixhost\.to$/i.test(url.hostname)) return `https://img2.pixhost.to/images/${match[1]}/${match[2]}`
  } catch {}
  return normalized
}

async function uploadDataUrlToPixhost(dataUrl, fileName) {
  const { blob, mime } = dataUrlToBlob(dataUrl)
  return uploadBlobToPixhost(blob, mime, fileName)
}

async function uploadBlobToPixhost(blob, mime, fileName) {
  const normalizedMime = mime || blob.type || 'image/png'
  if (!PIXHOST_IMAGE_TYPES.has(normalizedMime)) throw new Error('PiXhost 仅支持 JPG、PNG、GIF 图片')
  if (blob.size > PIXHOST_MAX_BYTES) throw new Error('PiXhost 单张图片最大 10MB')

  const safeFileName = normalizeUploadFileName(fileName, normalizedMime)
  const form = new FormData()
  form.append('img', blob, safeFileName)
  form.append('content_type', '0')
  form.append('max_th_size', '420')

  const upstream = await fetch(PIXHOST_UPLOAD_URL, { method: 'POST', headers: { Accept: 'application/json' }, body: form })
  if (!upstream.ok) throw new Error(await readUpstreamError(upstream))

  const data = await upstream.json()
  const showUrl = typeof data.show_url === 'string' ? data.show_url : ''
  const thumbUrl = typeof data.th_url === 'string' ? data.th_url : ''
  if (!showUrl) throw new Error('PiXhost 未返回图片 URL')
  return { name: typeof data.name === 'string' ? data.name : safeFileName, showUrl: toPixhostDirectImageUrl(showUrl), thumbUrl: thumbUrl ? normalizePublicUrl(thumbUrl) : undefined }
}

async function callTextImage(payload, signal) {
  const body = {
    model: payload.model,
    prompt: payload.prompt,
    n: 1,
    response_format: 'b64_json',
  }
  if (payload.size !== '自动') body.size = payload.size
  return fetch(buildUpstreamUrl(payload.baseUrl, 'images/generations'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${payload.apiKey}`, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
    signal,
  })
}

async function callImageEdit(payload, signal) {
  if (!payload.inputImages.length) throw new Error('缺少参考图')
  const form = new FormData()
  form.append('model', payload.model)
  form.append('prompt', payload.prompt)
  if (payload.size !== '自动') form.append('size', payload.size)
  form.append('n', '1')
  form.append('response_format', 'b64_json')
  for (let index = 0; index < payload.inputImages.length; index += 1) {
    const inputImage = payload.inputImages[index]
    const { blob, mime } = await inputImageToBlob(inputImage, signal)
    form.append('image[]', blob, inputImage.name || `input-${index + 1}.${mime.split('/')[1] || 'png'}`)
  }
  return fetch(buildUpstreamUrl(payload.baseUrl, 'images/edits'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${payload.apiKey}`, 'Cache-Control': 'no-store' },
    body: form,
    signal,
  })
}

async function inputImageToBlob(inputImage, signal) {
  if (inputImage.dataUrl) return dataUrlToBlob(inputImage.dataUrl)
  if (inputImage.filePath) {
    const resolved = path.resolve(inputImage.filePath)
    if (!isPathInside(DATA_DIR, resolved)) throw new Error('参考图路径无效')
    const bytes = await fs.readFile(resolved)
    const mime = inputImage.type || contentTypeForPath(resolved) || 'image/png'
    return { blob: new Blob([bytes], { type: mime }), mime }
  }
  if (inputImage.url) {
    const response = await fetch(inputImage.url, { signal, cache: 'no-store' })
    if (!response.ok) throw new Error(`参考图下载失败：HTTP ${response.status}`)
    const mime = response.headers.get('Content-Type') || inputImage.type || 'image/png'
    return { blob: await response.blob(), mime }
  }
  throw new Error('参考图无效')
}

async function readUpstreamError(response) {
  const detail = await readResponseErrorDetail(response)
  return formatHttpError(response.status, detail)
}

async function readResponseErrorDetail(response) {
  const contentType = response.headers.get('Content-Type') || ''
  try {
    if (contentType.includes('application/json')) {
      const data = await response.json()
      const error = data.error
      if (typeof error?.message === 'string') return error.message
      if (typeof data.message === 'string') return data.message
      return JSON.stringify(data).slice(0, 800)
    }
    const text = await response.text()
    return text.slice(0, 800)
  } catch {
    return ''
  }
}

function formatFetchError(message) {
  if (/abort|timeout|operation was aborted/i.test(message)) return '请求超时：生图通常需要 100-300 秒，请调高超时时间，或使用后台任务模式避免浏览器断流'
  if (/524|cloudflare/i.test(message)) return formatCloudflare524Error()
  return message || '请求失败'
}

function formatHttpError(status, detail) {
  if (status === 401) return appendErrorDetail('HTTP 401：API Key 错误或额度问题，请检查 Key、账户余额和接口权限', detail)
  if (status === 403) return appendErrorDetail('HTTP 403：无权限访问该接口或模型，模型可能不可用', detail)
  if (status === 413) return appendErrorDetail('HTTP 413：图片太大，请压缩图片、减少参考图或降低分辨率后重试', detail)
  if (status === 429) return appendErrorDetail('HTTP 429：请求过多触发限流，请降低并发、减少张数或稍后重试', detail)
  if (status === 524) return formatCloudflare524Error()
  const fallback = detail?.trim()
  return fallback || `请求失败：HTTP ${status}`
}

function appendErrorDetail(base, detail) {
  const clean = detail?.trim()
  if (!clean || clean === base || /^HTTP\s+\d+$/i.test(clean)) return base
  if (/524|cloudflare/i.test(clean)) return formatCloudflare524Error()
  return `${base}；上游详情：${clean.slice(0, 300)}`
}

function formatCloudflare524Error() {
  return 'HTTP 524：Cloudflare 100 秒自动熔断，可切换其他线路域名，或使用后台任务模式重试'
}

async function parseImageResponse(response, signal) {
  const contentType = response.headers.get('Content-Type') || ''
  if (contentType.startsWith('image/')) {
    const blob = await response.blob()
    return { image: await blobToDataUrl(blob, contentType), mime: contentType }
  }

  const payload = await response.json()
  const data = payload.data
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.b64_json === 'string' && item.b64_json.trim()) return { image: normalizeBase64Image(item.b64_json, 'image/png'), mime: 'image/png' }
      if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) return await fetchImageUrl(item.url, signal)
    }
  }
  return {}
}

async function fetchImageUrl(url, signal) {
  const res = await fetch(url, { signal, cache: 'no-store' })
  if (!res.ok) throw new Error(`图片 URL 下载失败：HTTP ${res.status}`)
  const mime = res.headers.get('Content-Type') || 'image/png'
  const blob = await res.blob()
  return { image: await blobToDataUrl(blob, mime), mime }
}

function normalizeBase64Image(value, fallbackMime) {
  return value.startsWith('data:') ? value : `data:${fallbackMime};base64,${value}`
}

function dataUrlToBlob(dataUrl) {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s)
  if (!match) throw new Error('参考图 data URL 无效')
  const mime = match[1] || 'image/png'
  const isBase64 = Boolean(match[2])
  const payload = match[3] || ''
  const bytes = isBase64 ? base64ToBytes(payload) : new TextEncoder().encode(decodeURIComponent(payload))
  return { blob: new Blob([bytes], { type: mime }), mime }
}

function parseDataUrlParts(dataUrl, fallbackMime = 'image/png') {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s)
  if (!match) throw new Error('图片 data URL 无效')
  const mime = match[1] || fallbackMime
  const isBase64 = Boolean(match[2])
  const payload = match[3] || ''
  const base64 = isBase64 ? payload.replace(/\s/g, '') : bytesToBase64(new TextEncoder().encode(decodeURIComponent(payload)))
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const byteSize = Math.max(0, Math.floor(base64.length * 3 / 4) - padding)
  return { mime, base64, byteSize }
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function base64ToBytes(base64) {
  return Buffer.from(base64.replace(/\s/g, ''), 'base64')
}

async function blobToDataUrl(blob, fallbackMime) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return `data:${blob.type || fallbackMime};base64,${bytesToBase64(bytes)}`
}

function publicTaskFromRecord(record) {
  const completedAt = record.completedAt ? Number(record.completedAt) : undefined
  const results = Array.isArray(record.results) ? record.results.map(stripInternalResult) : []
  return {
    id: record.id,
    status: normalizeTaskStatus(record.status),
    mode: record.mode,
    prompt: record.prompt,
    ratio: record.ratio,
    resolution: record.resolution,
    size: record.size,
    model: record.model,
    count: Number(record.count) || 1,
    concurrency: Number(record.concurrency) || 1,
    results,
    error: record.error || undefined,
    createdAt: Number(record.createdAt),
    updatedAt: Number(record.updatedAt),
    completedAt,
    elapsedMs: completedAt ? completedAt - Number(record.createdAt) : Date.now() - Number(record.createdAt),
    retryOf: record.retryOf || record.request?.retryOf || undefined,
  }
}

function stripInternalResult(result) {
  const { image, localFilePath, ...publicResult } = result
  return publicResult
}

function normalizeTaskStatus(value) {
  if (value === 'queued' || value === 'running' || value === 'uploading' || value === 'completed' || value === 'failed' || value === 'partial_failed') return value
  return 'failed'
}

function toStoredRequest(payload) {
  return {
    mode: payload.mode,
    prompt: payload.prompt,
    ratio: payload.ratio,
    resolution: payload.resolution,
    size: payload.size,
    model: payload.model,
    baseUrl: payload.baseUrl,
    timeoutSec: payload.timeoutSec,
    count: payload.count,
    concurrency: payload.concurrency,
    inputImages: payload.inputImages,
  }
}

function parseStoredRequest(value) {
  const parsed = typeof value === 'string' ? safeJson(value, {}) : (value || {})
  return {
    mode: parsed.mode === 'image-to-image' ? 'image-to-image' : 'text-to-image',
    prompt: String(parsed.prompt || ''),
    ratio: isRatio(parsed.ratio) ? parsed.ratio : 'auto',
    resolution: isResolution(parsed.resolution) ? parsed.resolution : 'standard',
    size: String(parsed.size || '自动'),
    model: String(parsed.model || ''),
    baseUrl: String(parsed.baseUrl || ''),
    timeoutSec: Number(parsed.timeoutSec || 420),
    count: Number(parsed.count || 1),
    concurrency: Number(parsed.concurrency || 2),
    inputImages: Array.isArray(parsed.inputImages)
      ? parsed.inputImages.filter((item) => item && (typeof item.filePath === 'string' || typeof item.url === 'string' || typeof item.dataUrl === 'string')).slice(0, 8)
      : [],
    retryOf: parsed.retryOf,
  }
}

function safeJson(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}

async function serveStatic(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return jsonError('bad_request', '仅支持 GET 请求', 405)

  let requestPath
  try {
    requestPath = decodeURIComponent(new URL(request.url).pathname)
  } catch {
    requestPath = '/'
  }

  let filePath = path.resolve(PUBLIC_DIR, `.${requestPath}`)
  if (!isPathInside(PUBLIC_DIR, filePath)) return jsonError('bad_request', '静态文件路径无效', 400)

  try {
    const stat = await fs.stat(filePath)
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html')
  } catch {
    filePath = path.join(PUBLIC_DIR, 'index.html')
  }

  if (!isPathInside(PUBLIC_DIR, filePath)) return jsonError('bad_request', '静态文件路径无效', 400)

  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return jsonError('bad_request', '静态文件不存在', 404)
    const headers = {
      'Content-Type': contentTypeForPath(filePath),
      'Cache-Control': path.basename(filePath) === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    }
    if (request.method === 'HEAD') return new Response(null, { headers })
    return new Response(await fs.readFile(filePath), { headers })
  } catch (error) {
    if (error?.code === 'ENOENT') return jsonError('invalid_config', 'dist 目录不存在，请先运行 npm run build', 503)
    throw error
  }
}

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.html') return 'text/html; charset=utf-8'
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8'
  if (ext === '.css') return 'text/css; charset=utf-8'
  if (ext === '.json') return 'application/json; charset=utf-8'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.avif') return 'image/avif'
  if (ext === '.ico') return 'image/x-icon'
  if (ext === '.woff2') return 'font/woff2'
  return 'application/octet-stream'
}

function isPathInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function writeJsonAtomic(filePath, data, tmpDir) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.mkdir(tmpDir, { recursive: true })
  const tmpPath = path.join(tmpDir, `${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`)
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`)
  await fs.rename(tmpPath, filePath)
}

function getBeijingDateKey(now) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function mimeToExtension(mime) {
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/avif') return 'avif'
  return 'png'
}

function createTaskId(prefix = 'task') {
  return `${prefix}_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function jsonError(type, message, status) {
  return json({ ok: false, type, message, status }, status)
}
