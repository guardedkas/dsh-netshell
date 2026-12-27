/**
 * NetShell — DSH 远程终端插件(Loader 静态包 · 宿主半区)
 *
 * 由 scripts/build.mjs 从 src/nsh-host.js 生成,请勿手改;
 * 改 dev/ 源码后运行 `pnpm build` 重新生成。
 *
 * 静态模式与动态沙箱的差异全部收敛在本文件的 shim 里:
 *   - harness.handle(method, fn)   → 内存 handler 表 + 一个 POST <RPC 路由> 分发
 *   - harness.defineTool(def)      → @deepseek-ai/dsh-tools 的 defineTool(归一化参数 schema)
 *   - harness.registerTool(ctx, t) → ctx.tools.register(t)
 * 业务逻辑(SSH 会话、Guard、凭据)与动态模式完全同一份源码。
 *
 * DSH profiles use a hoisted node_modules layout. Installing dsh-tools as a
 * plugin dependency can shadow the runtime's compatible copy and disable the
 * required tools service. Resolve it from the DSH host entry first instead.
 */
import { createRequire as createHostRequire } from 'node:module'
import { readFileSync as readHostManifest } from 'node:fs'
import { pathToFileURL as hostFileUrl } from 'node:url'

async function loadHostDshTools() {
  const hostEntry = process.argv[1]
  if (!hostEntry) throw new Error('netshell: cannot resolve @deepseek-ai/dsh-tools without the DSH host entry')
  try {
    const resolved = createHostRequire(hostEntry).resolve('@deepseek-ai/dsh-tools')
    return await import(hostFileUrl(resolved).href)
  } catch (error) {
    throw new Error('netshell: @deepseek-ai/dsh-tools was not found from the DSH host entry; install the plugin in a compatible DSH profile.', { cause: error })
  }
}

const hostDshTools = await loadHostDshTools()
const defineTool = hostDshTools.defineTool

const name = 'netshell'

/** 宿主 DSH 的主/次版本号;读不到清单时返回 null。 */
function hostVersion() {
  const hostEntry = process.argv[1]
  if (!hostEntry) return null
  try {
    const manifest = createHostRequire(hostEntry).resolve('@deepseek-ai/dsh/package.json')
    const { version } = JSON.parse(readHostManifest(manifest, 'utf8'))
    const [major, minor] = String(version).split('.').map((part) => Number.parseInt(part, 10))
    return Number.isFinite(major) && Number.isFinite(minor) ? { major, minor } : null
  } catch {
    return null
  }
}

/** 宿主版本号是否 >= 0.<minor>。 */
function hostAtLeast(minor) {
  const v = hostVersion()
  return v !== null && (v.major > 0 || (v.major === 0 && v.minor >= minor))
}

/**
 * DSH 0.3 的 connection.admit 会把凭据校验交给子服务 connection.authentication
 * (0.4 起按 cordis-associate-colon 改为 connection:authentication);消费者必须显式
 * 注入它,否则调用时 Cordis 抛 "cannot get property ... without inject"。0.2 没有这个
 * 子服务,无条件注入会让插件永远等不到依赖,因此按宿版本决定。
 */
function hostConnectionAuthenticationKey() {
  if (!hostAtLeast(3)) return null
  return hostAtLeast(4) ? 'connection:authentication' : 'connection.authentication'
}

/**
 * DSH 0.4 的 cordis-std-timer 把服务名从 timer 改成 std:timer;0.3 及以前仍是 timer。
 */
function hostTimerKey() {
  return hostAtLeast(4) ? 'std:timer' : 'timer'
}

/** 静态 loader 需要的服务:动态注入的三项 + 工具注册表 + Web 路由表 + 连接认证。 */
const connectionAuthenticationKey = hostConnectionAuthenticationKey()
const inject = ['subprocess', 'credentials', hostTimerKey(), 'tools', 'webServer', 'connection',
  ...connectionAuthenticationKey ? [connectionAuthenticationKey] : []]

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: boolean, routePath?: string }} [config]
 */
function apply(ctx, config) {
  if (config && config.enabled === false) return
  const routePath = (config && config.routePath) || '/netshell/rpc'

  /** @type {Map<string, (args: any) => any>} harness.handle 注册的 RPC 方法表 */
  const handlers = new Map()

  const harness = {
    handle(method, fn) {
      handlers.set(String(method), fn)
      return () => { if (handlers.get(String(method)) === fn) handlers.delete(String(method)) }
    },
    defineTool,
    registerTool: (c, tool) => c.tools.register(tool),
  }

  /** 读整个请求体(上限 2 MB,防呆)。 */
  function readBody(req) {
    return new Promise((resolveBody, rejectBody) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 2 * 1024 * 1024) { rejectBody(new Error('body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
      req.on('error', rejectBody)
    })
  }

  /** 单一 RPC 端点:POST { method, args } → handler(args) 的 JSON 结果。 */
  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: routePath,
    handler: async (req, res) => {
      const json = (code, value) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(value))
      }
      try {
        const admission = ctx.connection.admit({ headers: req.headers })
        if ('rejection' in admission) {
          return json(admission.rejection, { error: admission.rejection === 401 ? 'unauthorized' : 'forbidden' })
        }
        if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
        const parsed = JSON.parse((await readBody(req)) || '{}')
        const handler = handlers.get(String(parsed.method))
        if (handler === undefined) return json(404, { error: 'unknown method: ' + String(parsed.method) })
        return json(200, await handler(parsed.args || {}))
      } catch (error) {
        return json(500, { error: String((error && error.message) || error) })
      }
    },
  })
  ctx.effect(() => disposeRoute, 'netshell: rpc route')
  if (typeof ctx.on === 'function') {
    ctx.on('webserver/index-inject', (table) => {
      table.push({ kind: 'global', name: '__DSH_NETSHELL_RPC_PATH__', value: routePath })
    })
  }

  // 内联动态源码(函数体):var …; return { inject, apply }
  const plugin = (function (harness) {
var OUT_CAP = 160000, OUT_KEEP = 120000, EV_CAP = 500, HIST_CAP = 100
var COLS = 120, ROWS = 32
var PKEY = 'netshell/profiles'
// 工具 ask 挂起(面板裁决)与 confirmToken 的共同有效期:到期自动撤销挂起并作废令牌。
var TOOL_ASK_TTL = 600000

var BUILTIN_RULES = [
  { pattern: 'rm -rf /*', action: 'deny', note: 'рекурсивное удаление корня' },
  { pattern: 'rm -fr /*', action: 'deny', note: 'рекурсивное удаление корня' },
  { pattern: 'rm -rf /', action: 'deny', note: 'рекурсивное удаление корня' },
  { pattern: 'mkfs*', action: 'deny', note: 'форматирование файловой системы' },
  { pattern: 'dd if=* of=/dev/*', action: 'deny', note: 'прямая запись dd на устройство' },
  { pattern: 'dd of=/dev/*', action: 'deny', note: 'прямая запись dd на устройство' },
  { pattern: '*>/dev/sd*', action: 'deny', note: 'перезапись диска' },
  { pattern: ':(){ :|:& };:', action: 'deny', note: 'fork-бомба' },
  { pattern: 'chmod -R 777 /*', action: 'deny', note: 'полные права на корень' },
  { pattern: 'rm -rf *', action: 'ask', note: 'рекурсивное удаление с --force' },
  { pattern: 'rm -fr *', action: 'ask', note: 'рекурсивное удаление с --force' },
  { pattern: 'rm -r *', action: 'ask', note: 'рекурсивное удаление' },
  { pattern: 'rm *', action: 'ask', note: 'удаление файлов/каталогов' },
  { pattern: 'shutdown*', action: 'ask', note: 'выключение' },
  { pattern: 'reboot*', action: 'ask', note: 'перезагрузка' },
  { pattern: 'halt*', action: 'ask', note: 'остановка' },
  { pattern: 'poweroff*', action: 'ask', note: 'выключение' },
  { pattern: 'init 0', action: 'ask', note: 'выключение' },
  { pattern: 'init 6', action: 'ask', note: 'перезагрузка' },
  { pattern: 'drop database *', action: 'ask', note: 'удаление базы данных' },
  { pattern: 'drop table *', action: 'ask', note: 'удаление таблицы' },
  { pattern: 'truncate table *', action: 'ask', note: 'очистка таблицы' },
  { pattern: 'git push --force*', action: 'ask', note: 'force-push поверх удалённой ветки' },
  { pattern: 'git push -f*', action: 'ask', note: 'force-push поверх удалённой ветки' },
  { pattern: 'git reset --hard*', action: 'ask', note: 'hard reset с потерей изменений' },
  { pattern: 'iptables -F*', action: 'ask', note: 'очистка правил firewall' },
  { pattern: 'nft flush*', action: 'ask', note: 'очистка правил firewall' },
  { pattern: 'crontab -r*', action: 'ask', note: 'удаление всех заданий cron' },
  { pattern: 'docker system prune*', action: 'ask', note: 'очистка ресурсов docker' },
  { pattern: 'docker volume rm*', action: 'ask', note: 'удаление docker-томов' },
  { pattern: 'kubectl delete *', action: 'ask', note: 'удаление ресурсов k8s' },
  { pattern: 'chmod -R 777 *', action: 'ask', note: 'рекурсивно полные права' },
  { pattern: 'apt remove*', action: 'ask', note: 'удаление системного пакета' },
  { pattern: 'apt-get remove*', action: 'ask', note: 'удаление системного пакета' },
  { pattern: 'apt purge*', action: 'ask', note: 'удаление системного пакета' },
  { pattern: 'yum remove*', action: 'ask', note: 'удаление системного пакета' },
  { pattern: 'yum erase*', action: 'ask', note: 'удаление системного пакета' },
  { pattern: 'dd*', action: 'ask', note: 'низкоуровневая запись на диск' },
  { pattern: 'history -c', action: 'ask', note: 'очистка истории shell' }
]

// 跨 realm 要点:本插件代码运行在 node:vm 沙箱 realm,沙箱里new的对象字面量
// 的 Object.prototype 是沙箱的,credentials-local(宿主 realm)的 assertJsonValue
// 用宿主的 Object.prototype 做全等比较,必然不等。因此所有要写进 GrantRecord
// payload 的对象,必须以宿主 realm 出身的对象为基础改造:
//  · credentials.describe() 返回的 CredentialInfo(宿主 realm)→ delete 字段后当空白对象
//  · readRecord 返回的 rec.payload.servers(宿主 realm YAML 解析)→ 原地改
//  · RPC args 里的 server/rules(宿主 realm JSON 解析)→ 原地改
// 数组走 Array.isArray(跨 realm 安全),原始值无 realm 概念,均不受限。

var globCache = new Map()
function globToRe(p) {
  var re = globCache.get(p)
  if (re) return re
  var src = ''
  for (var i = 0; i < p.length; i++) {
    var ch = p[i]
    if (ch === '*') src += '[\\s\\S]*'
    else if (ch === '?') src += '.'
    else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  re = new RegExp('^' + src + '$', 'i')
  globCache.set(p, re)
  return re
}

function variants(cmd) {
  var out = [cmd]
  var cur = cmd
  for (var i = 0; i < 3; i++) {
    var n = cur.replace(/^(sudo|doas|nice|nohup|env)\s+/, '').replace(/\s+$/, '')
    if (n === cur) break
    out.push(n); cur = n
  }
  return out
}

function matchRule(rules, cmd) {
  var vs = variants(cmd)
  for (var i = 0; i < rules.length; i++) {
    var r = rules[i]
    if (!r || !r.pattern) continue
    var re = globToRe(r.pattern)
    for (var j = 0; j < vs.length; j++) {
      if (re.test(vs[j])) return r
    }
  }
  return null
}

function evaluateFor(server, cmd) {
  var custom = (server && Array.isArray(server.rules)) ? server.rules : []
  var deny = matchRule(custom.filter(function (r) { return r.action === 'deny' }), cmd)
  if (deny) return { action: 'deny', rule: deny }
  var hit = matchRule(custom.filter(function (r) { return r.action !== 'deny' }), cmd)
  if (hit) return { action: hit.action, rule: hit }
  var bdeny = matchRule(BUILTIN_RULES.filter(function (r) { return r.action === 'deny' }), cmd)
  if (bdeny) return { action: 'deny', rule: bdeny }
  var secret = secretReadRule(cmd)
  if (secret) return { action: 'ask', rule: secret }
  var bhit = matchRule(BUILTIN_RULES.filter(function (r) { return r.action === 'ask' }), cmd)
  if (bhit) return { action: 'ask', rule: bhit }
  var level = server && server.level ? server.level : 'guarded'
  if (level === 'locked') return { action: 'ask', rule: { pattern: '*', note: 'режим locked: всё вне белого списка требует подтверждения' } }
  return { action: 'allow', rule: null }
}

// 输出给模型前的脱敏:已知值(本服务器密码)原样替换,再按常见格式遮蔽。
// 只作用于 netshell_run 的工具结果;人工终端面板仍看到原始输出。
var MASK_TOKEN = '***'
function maskSecretsText(text, knownValues) {
  if (typeof text !== 'string' || text.length === 0) return text
  var out = text
  if (knownValues && knownValues.length) {
    for (var i = 0; i < knownValues.length; i++) {
      var val = knownValues[i]
      if (typeof val !== 'string' || val.length < 3) continue
      var escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      var valRe = new RegExp('(?<![A-Za-z0-9])' + escaped + '(?![A-Za-z0-9])', 'g')
      out = out.replace(valRe, MASK_TOKEN)
    }
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, MASK_TOKEN)
  out = out.replace(/(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s\r\n]+/gi, function (m, head) { return head + MASK_TOKEN })
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}=*/gi, function (m, head) { return head + MASK_TOKEN })
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s\/@]+:)[^@\s\/]+@/gi, function (m, head) { return head + MASK_TOKEN + '@' })
  var keyRe = /\b((?:[A-Za-z0-9]+[_-])*(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|session[_-]?key|credentials?))\b(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi
  out = out.replace(keyRe, function (m, key, sep, value) {
    var bare = String(value).replace(/^["']|["']$/g, '')
    if (bare.length < 4) return m
    if (/^(?:true|false|null|none|yes|no|undefined|\*+)$/i.test(bare)) return m
    return key + sep + MASK_TOKEN
  })
  return out
}

// 读取类命令 + 敏感路径 → ask(只要求确认,不 deny)。排除公钥与示例文件。
var SECRET_READ_VERB = /\b(?:cat|head|tail|less|more|grep|egrep|fgrep|rg|awk|sed|strings|xxd|hexdump|od|base64|cp|scp|rsync|tar|zip|gzip|tee|nl|cut|sort|uniq|diff|vi|vim|nano|openssl|type|Get-Content|Select-String|sls|Copy-Item)\b/i
var SECRET_BASENAMES = {
  '.netrc': 1, '.pgpass': 1, '.my.cnf': 1, '.git-credentials': 1, '.npmrc': 1, '.pypirc': 1,
  'id_rsa': 1, 'id_dsa': 1, 'id_ecdsa': 1, 'id_ed25519': 1
}
function secretReadRule(cmd) {
  var s = String(cmd || '')
  if (!s) return null
  // env / printenv:输出整个环境(但 env VAR=val cmd 只是包装器,不算转储)
  var envDump = /(?:^|[;&|]\s*|\s)(?:sudo\s+)?printenv(?=\s|$)/i.test(s)
  var envCall = /(?:^|[;&|]\s*|\s)(?:sudo\s+)?env(?=\s|$)/i.test(s)
  var envWrap = /(?:^|\s)env\s+[A-Za-z_][A-Za-z0-9_]*=/.test(s)
  if (envDump || (envCall && !envWrap)) return { pattern: 'env', action: 'ask', note: 'чтение переменных окружения (могут содержать секреты)' }
  if (!SECRET_READ_VERB.test(s)) return null
  var parts = s.split(/\s+/)
  for (var i = 0; i < parts.length; i++) {
    var raw = parts[i].replace(/^[('"]+|[\]\)'";|&,]+$/g, '')
    if (!raw) continue
    var low = raw.toLowerCase()
    var base = low.replace(/\\/g, '/').split('/').pop()
    var hit = null
    if (base === '.env' || (base.indexOf('.env.') === 0 && !/^\.env\.(?:example|sample|dist|template)(?:\.[\w-]+)?$/.test(base))) hit = 'файл .env'
    else if (SECRET_BASENAMES[base]) hit = 'файл ' + base
    else if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(base) && !/\.pub$/.test(base)) hit = 'приватный SSH-ключ'
    else if (base === 'shadow' && /\/etc\/shadow$/.test(low)) hit = '/etc/shadow'
    else if (base === 'gshadow' && /\/etc\/gshadow$/.test(low)) hit = '/etc/gshadow'
    else if (base === 'environ' && /^\/proc\/[^\/]+\/environ$/.test(low)) hit = 'окружение процесса'
    else if (/\.p12$|\.pfx$/.test(base)) hit = 'файл ключа ' + base
    else if (/\/\.aws\/credentials$|^\.aws\/credentials$/.test(low) || /\/\.docker\/config\.json$/.test(low) || /\/\.kube\/config$/.test(low)) hit = 'файл учётных данных ' + base
    else if (/\/etc\/ssl\/private\//.test(low)) hit = 'каталог приватных ключей /etc/ssl/private'
    if (hit) return { pattern: raw, action: 'ask', note: 'чтение секрета (' + hit + ') требует подтверждения' }
  }
  return null
}

function refFor(id) {
  return 'NETSHELL_PW_' + String(id).replace(/[^A-Za-z0-9]/g, '').toUpperCase()
}

var nsToken = Math.random().toString(36).slice(2, 8)

return {
  inject: ['subprocess', 'credentials', 'timer', 'connection'],
  apply: function (ctx) {
    var subprocess = ctx.subprocess
    var credentials = ctx.credentials
    // DSH 0.4 把 timer 服务改名为 std:timer(cordis-std-timer):声明 inject:['std:timer']
    // 后按 ctx.std.timer 访问。0.3 及以前仍是注入在 ctx.timer 上的同名服务。
    var timer = (ctx.std && ctx.std.timer) || ctx.timer
    var connection = ctx.connection
    var NL = String.fromCharCode(10)
    var sessions = new Map()
    var nonce = 0
    // 危险命令的工具挂起记录(askTokens):首选路径是插件直调宿主 userQuestions.ask
    // 在对话窗口弹原生确认卡、原地等待真人回答(机制性绑定,无令牌);仅当弹卡不可用
    // (无 answerer / 子代理上下文 / 动态加载无服务)时回退「面板挂起 + 一次性令牌」——
    // 令牌只有在面板真实裁决(allow/always/deny)后才可兑现,choice 参数不作授权依据。
    var askTokens = new Map()
    // 模型建连确认的在途请求:同一 Agent + 服务器同时只允许一条确认/建连流程,
    // 避免并发工具调用在用户回答前各自启动 SSH;底层 SSH 会话仍由所有 Agent 共享。
    var modelConnectJobs = new Map()
    // 会话级服务器门禁:会话 id(= Agent id,也就是 DSH 对话会话 id)→ 服务器 id →
    // 'allow' | 'deny'。没有记录等价于 unset:AI 首次使用先弹连接确认卡。
    // 只存在内存里,插件停止/DSH 重启即清空;网关只约束 AI,netshell_run 之外的人工
    // 连接不受影响。显式 deny 不再重复弹卡,直到用户在终端面板左侧重新启用。
    var sessionGates = new Map()
    var activeSessionByAgent = new Map()

    function modelAgentId(agent) {
      return agent && agent.id != null ? String(agent.id) : null
    }

    function gateState(sessionId, serverId) {
      if (sessionId == null || serverId == null) return null
      var gates = sessionGates.get(String(sessionId))
      if (!gates) return null
      var value = gates.get(String(serverId))
      return value === 'allow' || value === 'deny' ? value : null
    }

    function setGateState(sessionId, serverId, state) {
      if (sessionId == null || serverId == null) return
      if (state !== 'allow' && state !== 'deny') return
      var key = String(sessionId)
      var gates = sessionGates.get(key)
      if (!gates) { gates = new Map(); sessionGates.set(key, gates) }
      gates.set(String(serverId), state)
    }

    function clearGate(sessionId, serverId) {
      if (sessionId == null || serverId == null) return
      var key = String(sessionId)
      var gates = sessionGates.get(key)
      if (!gates) return
      gates.delete(String(serverId))
      if (gates.size === 0) sessionGates.delete(key)
    }

    // 用户主动断开或删除服务器档案时,清除该服务器在所有会话里的门禁记录
    // (与旧版“主动断开即撤销服务器级授权”的语义保持一致)。
    function clearServerGates(serverId) {
      if (serverId == null) return
      var target = String(serverId)
      sessionGates.forEach(function (gates, sessionId) {
        gates.delete(target)
        if (gates.size === 0) sessionGates.delete(sessionId)
      })
    }

    function sessionGateBlockedResult(server, cmd) {
      var name = (server && (server.name || server.host)) || 'целевой сервер'
      return {
        ok: false, blocked: true, action: 'session-disabled', rule: null, output: '', command: cmd,
        message: 'текущая сессия отключила сервер «' + name + '»: чтобы использовать его, включите сервер в панели «Терминал» слева.',
      }
    }

    // 宿主 realm 空白对象工厂:describe 返回的 CredentialInfo 是宿主 realm
    // 出身,delete 掉字段后就是干净的宿主 plain object。
    function hostBlank(ref) {
      return credentials.describe(ref).then(function (info) {
        try { delete info.configured } catch (e) {}
        try { delete info.source } catch (e) {}
        try { delete info.writable } catch (e) {}
        return info
      })
    }

    function pushEvent(s, ev) {
      s.evSeq += 1
      ev.seq = s.evSeq
      ev.at = Date.now()
      s.events.push(ev)
      if (s.events.length > EV_CAP) s.events.splice(0, 100)
    }

    function onOutput(s, chunk) {
      s.outAll += chunk
      if (s.outAll.length > OUT_CAP) {
        var cut = s.outAll.length - OUT_KEEP
        s.outAll = s.outAll.slice(cut)
        s.outBase += cut
        s.dropped += cut
      }
      s.tail = (s.tail + chunk).slice(-60)
      if (/permission denied/i.test(chunk)) s.hint = 'аутентификация не удалась: неверный пароль или сервер отклонил вход'
      else if (/connection refused/i.test(chunk)) s.hint = 'в соединении отказано: целевой порт закрыт'
      else if (/connection timed out|operation timed out/i.test(chunk)) s.hint = 'таймаут соединения'
      else if (/could not resolve hostname/i.test(chunk)) s.hint = 'не удалось разрешить имя хоста'
      else if (/host key verification failed|remote host identification has changed/i.test(chunk)) s.hint = 'проверка ключа хоста не удалась: отпечаток не совпадает с записанным (возможна переустановка системы или MITM); если это переустановка, удалите запись хоста из ~/.dsh/netshell/known_hosts и повторите'
      if (s.status === 'connecting') s.status = 'live'
      if (/password\s*:\s*$/i.test(s.tail) || /password for .*:/i.test(s.tail)) s.atPwPrompt = true
    }

    function onExit(s, outcome) {
      if (s.status === 'closed') return
      s.status = 'closed'
      s.pending = null
      s.aiCommandActive = false
      s.aiInterrupted = false
      s.agentBusy = false
      s.closedReason = s.hint || ('удалённая сессия завершена (exit=' + (outcome && outcome.exitCode != null ? outcome.exitCode : 'signal') + ')')
      pushEvent(s, { type: 'closed', reason: s.closedReason })
      cleanupAskpass(s)
    }

    function cleanupAskpass(s) {
      if (!s) return
      var askpassPath = s.askpassPath
      var keyCopyPath = s.keyCopyPath
      s.askpassPath = null
      s.keyCopyPath = null
      if (s.platform === 'windows') {
        if (askpassPath) ignoreAsync(runWindowsPowerShell('Remove-Item -LiteralPath $env:NS_FILE -Force -ErrorAction SilentlyContinue', { NS_FILE: askpassPath }))
        if (s.keyCopyDir) ignoreAsync(runWindowsPowerShell('Remove-Item -LiteralPath $env:NS_DIR -Recurse -Force -ErrorAction SilentlyContinue', { NS_DIR: s.keyCopyDir }))
        else if (keyCopyPath) ignoreAsync(runWindowsPowerShell('Remove-Item -LiteralPath $env:NS_FILE -Force -ErrorAction SilentlyContinue', { NS_FILE: keyCopyPath }))
        return
      }
      var paths = []
      if (askpassPath) paths.push(askpassPath)
      if (keyCopyPath) paths.push(keyCopyPath)
      if (paths.length === 0) return
      try {
        var cleanup = subprocess.spawn({
          argv: ['/bin/sh', '-c', 'rm -f -- "$1"', 'sh', paths[0]],
          cwd: '/tmp',
          stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
          graceMs: 3000
        })
        ignoreAsync(cleanup && cleanup.done)
      } catch (e) {}
    }

    function ignoreAsync(value) {
      try {
        if (value && typeof value.catch === 'function') value.catch(function () {})
      } catch (e) {}
    }

    function write(s, data) {
      if (!s || !s.handle) return Promise.resolve()
      var previous = s.writeQueue || Promise.resolve()
      var job = previous.catch(function () {}).then(function () { return s.handle.write(data) })
      s.writeQueue = job
      // Callers that do not need to await the write still must not create an
      // unhandled rejection when an SSH PTY disappears concurrently.
      job.catch(function () {})
      return job
    }

    function waitWrites(s) {
      return s && s.writeQueue ? s.writeQueue : Promise.resolve()
    }

    function terminateHandle(s) {
      if (!s || !s.handle) return Promise.resolve()
      try {
        var job = Promise.resolve(s.handle.terminate())
        job.catch(function () {})
        return job
      } catch (e) {
        return Promise.reject(e)
      }
    }

    function submitEnter(s) {
      if (s.pending) return
      var cmd = s.line.replace(/^\s+|\s+$/g, '')
      s.line = ''
      if (s.atPwPrompt || cmd === '') {
        s.atPwPrompt = false
        write(s, '\r')
        return
      }
      var v = evaluateFor(s.server, cmd)
      if (v.action === 'allow') {
        write(s, '\r')
        s.hist.push(cmd)
        if (s.hist.length > HIST_CAP) s.hist.shift()
        pushEvent(s, { type: 'exec', command: cmd })
      } else if (v.action === 'deny') {
        write(s, '\u0015')
        pushEvent(s, { type: 'deny', command: cmd, rule: v.rule.note || v.rule.pattern })
      } else {
        nonce += 1
        // from: 'line' = 人工在终端敲的行(裁决放行后向 PTY 写 \r 执行);
        // from: 'tool' = netshell_run 面板回退挂起(命令尚未写入 PTY,重试后走同一 shell)。
        s.pending = { id: 'pd' + nonce, command: cmd, rule: v.rule && (v.rule.note || v.rule.pattern), from: 'line' }
        pushEvent(s, { type: 'ask', command: cmd, rule: v.rule && (v.rule.note || v.rule.pattern) })
      }
    }

    function recallSet(s, text) {
      write(s, '\u0015')
      s.line = text
      if (text) write(s, text)
    }

    function recallHistory(s, dir) {
      if (s.hist.length === 0) return
      if (dir === 'up') {
        if (s.histIdx === undefined) s.histIdx = s.hist.length - 1
        else if (s.histIdx > 0) s.histIdx -= 1
        else return
      } else {
        if (s.histIdx === undefined) return
        if (s.histIdx < s.hist.length - 1) s.histIdx += 1
        else { s.histIdx = undefined; recallSet(s, ''); return }
      }
      recallSet(s, s.hist[s.histIdx])
    }

    function onInput(s, data) {
      if (s.status === 'closed') return
      if (s.pending) return
      if (data === '\r') { submitEnter(s); return }
      if (data === '\u007f') { s.line = s.line.slice(0, -1); write(s, data); return }
      if (data === '\u0015' || data === '\u0003' || data === '\u000c') { s.line = ''; write(s, data); return }
      if (data === '\u001b[A') { recallHistory(s, 'up'); return }
      if (data === '\u001b[B') { recallHistory(s, 'down'); return }
      if (data.indexOf('\u001b[') === 0) { write(s, data); return }
      if (data === '\t') { write(s, data); return }
      s.line += data
      write(s, data)
    }

    // 防绕过:netshell.input 的 data 若内嵌 \r / \n,必须拆段送入——每一段回车都
    // 走 onInput('\r') → submitEnter → evaluateFor,保证不存在「绕过 Guard 直达
    // PTY」的输入形态(0.6.0 及之前,一条多字符 data 可整体旁路 Guard 直接执行)。
    // 合法浏览器客户端只发单键(回车是单独一条 '\r'),含换行的多字符只可能来自
    // 粘贴等批量输入,拆段语义与逐键等价。
    function feedMultiline(s, data) {
      var segs = data.replace(/\r\n/g, '\r').split(/[\r\n]/)
      for (var i = 0; i < segs.length; i++) {
        var seg = segs[i]
        for (var j = 0; j < seg.length; j++) onInput(s, seg.charAt(j))
        if (i < segs.length - 1) onInput(s, '\r')
      }
    }

    function addServerAllowRule(server, cmd) {
      return credentials.modifyRecord(PKEY, function (cur) {
        if (!cur || cur.kind !== 'grant' || !cur.payload || !Array.isArray(cur.payload.servers)) return cur
        var arr = cur.payload.servers
        for (var i = 0; i < arr.length; i++) {
          if (arr[i] && arr[i].id === server.id) {
            var rules = Array.isArray(arr[i].rules) ? arr[i].rules : []
            for (var j = 0; j < rules.length; j++) if (rules[j] && rules[j].pattern === cmd) return cur
            return hostBlank(refFor(server.id)).then(function (rule) {
              rule.pattern = cmd
              rule.action = 'allow'
              rule.note = 'разрешено пользователем навсегда'
              rules.push(rule)
              arr[i].rules = rules
              return cur
            })
          }
        }
        return cur
      })
    }

    // 宿主 userQuestions 服务(与内置 ask_user_question 同一实例):确认卡弹在对话
    // 窗口、工具原地等待真人回答,答案由宿主返回——模型无从代答。
    // 该服务由 base bundle 的 user-questions 行提供;为兼容静态/动态两种挂载形态,
    // 依次尝试:自身 ctx → live agent 的 ctx(agent.ctx)→ agents 注册表取 live 再取 ctx。
    // 每一步的成败写入 diag,回退时随 message 带出,便于定位「为什么没弹原生卡」。
    function resolveUserQuestions(agent) {
      var uq
      var diag = []
      try {
        uq = ctx.get('userQuestions')
        diag.push('own=' + (uq ? 'yes' : 'no'))
      } catch (e) { diag.push('own=throw:' + (e && e.message)) }
      if (uq) return { uq: uq, diag: diag.join(',') }
      if (agent) {
        diag.push('agent=' + (agent.id || 'yes'))
        if (agent.ctx) {
          try {
            uq = agent.ctx.get('userQuestions')
            diag.push('agentCtx=' + (uq ? 'yes' : 'no'))
          } catch (e) { diag.push('agentCtx=throw:' + (e && e.message)) }
        } else {
          diag.push('agentCtx=none')
        }
        if (!uq) {
          try {
            var agents = ctx.get('agents')
            diag.push('agents=' + (agents ? 'yes' : 'no'))
            if (agents) {
              var live = agents.get(agent.id)
              diag.push('live=' + (live ? 'yes' : 'no'))
              if (live && live.ctx) {
                try {
                  uq = live.ctx.get('userQuestions')
                  diag.push('liveCtx=' + (uq ? 'yes' : 'no'))
                } catch (e) { diag.push('liveCtx=throw:' + (e && e.message)) }
              } else if (live) {
                diag.push('liveCtx=none')
              }
            }
          } catch (e) { diag.push('agents=throw:' + (e && e.message)) }
        }
      } else {
        diag.push('agent=missing')
      }
      return { uq: uq, diag: diag.join(',') }
    }

    function modelConnectionResult(server, action, detail) {
      var name = (server && (server.name || server.host)) || 'целевой сервер'
      var suffix = detail ? ' ' + detail : ''
      return {
        ok: false,
        blocked: true,
        action: action,
        needsConfirmation: true,
        server: server && server.id,
        output: '',
        message: 'нет удалённого подключения к «' + name + '».' + suffix
      }
    }

    // 模型首次使用服务器,或用户主动断开后授权已被清除时,必须先取得真人确认。
    // 确认服务不可用时 fail closed:不建立 SSH,也不把连接确认降级成模型可伪造的参数。
    function requestModelConnectionApproval(server, cmd, exec) {
      var rq = resolveUserQuestions(exec && exec.agent)
      var uq = rq.uq
      if (!uq || !exec || !exec.agent) {
        return Promise.resolve({
          approved: false,
          result: modelConnectionResult(server, 'connect-confirmation-unavailable', 'карточка подтверждения сейчас недоступна, поэтому соединение не установлено из соображений безопасности. [' + rq.diag + ']')
        })
      }
      var question = {
        id: 'netshell-connect',
        header: 'Подтверждение удалённого подключения',
        question: 'Модель запрашивает подключение к «' + (server.name || server.host) + '» и выполнение удалённой команды. Разрешить?' + NL + '$ ' + String(cmd || ''),
        detail: 'Этот сервер используется впервые, или вы ранее вручную отключали его. После разрешения текущая сессия модели сможет пользоваться сервером (включить/отключить можно в панели «Терминал» слева); отказ отключит сервер в этой сессии.',
        options: [
          { label: 'Разрешить это подключение', description: 'Разрешает текущей сессии модели подключаться и пользоваться сервером; отключить можно в панели терминала слева' },
          { label: 'Отклонить', description: 'Не устанавливать удалённое соединение и отключить сервер в этой сессии' }
        ]
      }
      function ask(withAgent) {
        var req = { questions: [question], signal: exec.signal }
        if (withAgent) req.agent = exec.agent
        return Promise.resolve().then(function () { return uq.ask(req) })
      }
      function parseAnswer(ans) {
        var selected = ans && ans.answers && ans.answers[0] && ans.answers[0].selected
        var pick = Array.isArray(selected) && selected.length > 0 ? selected[0] : ''
        if (pick === 'Разрешить это подключение') return { approved: true }
        if (pick === 'Отклонить') {
          // 用户明确选择拒绝:除本次阻止外,还会把该服务器在当前会话标记为
          // deny,之后同一会话的模型调用不再重复弹卡(可在终端面板左侧重新启用)。
          return {
            approved: false,
            denied: true,
            result: modelConnectionResult(server, 'connect-deny', 'пользователь отклонил подтверждение подключения, сервер отключён в этой сессии.'),
          }
        }
        // 空答案/自定义答案不是明确的拒绝选择,本次按安全默认阻止,但不改变门禁。
        return {
          approved: false,
          result: modelConnectionResult(server, 'connect-deny', 'подтверждение подключения не получило допустимого выбора.'),
        }
      }
      function failed(e, diag) {
        var code = (e && e.code) || '?'
        if (code === 'ASK_ABORTED') {
          return { approved: false, result: modelConnectionResult(server, 'aborted', 'Пользователь прервал подтверждение подключения.') }
        }
        return {
          approved: false,
          result: modelConnectionResult(server, 'connect-confirmation-unavailable', 'Подтверждение пользователя сейчас невозможно, поэтому соединение не установлено из соображений безопасности. [' + diag + ' code=' + code + ']')
        }
      }
      return ask(true).then(parseAnswer, function (e) {
        // 与危险命令确认一致:带 agent 的作用域没有 answerer 时,
        // 退一次全局 waterfall,但授权仍然只来自真人答案。
        if (e && e.code === 'NO_PROVIDER') {
          return ask(false).then(parseAnswer, function (e2) { return failed(e2, rq.diag + ',global') })
        }
        return failed(e, rq.diag)
      })
    }

    // 查找「面板已裁决、尚未被兑现」的工具令牌:(服务器, 命令) 精确匹配。
    function findDecided(serverId, cmd) {
      var found = null
      askTokens.forEach(function (entry, key) {
        if (!found && entry.decision && entry.serverId === serverId && entry.cmd === cmd) {
          found = { key: key, entry: entry }
        }
      })
      return found
    }

    // 弹卡不可用时的回退:在共享会话挂起(面板横幅可见)+ 签发一次性令牌。
    // 令牌只有在面板真实点击(allow/always/deny)后才可兑现,模型无法自行放行。
    // diag 是「为什么没弹原生卡」的诊断串,随 message 带出并打日志。
    function panelAskFallback(disp, server, cmd, askRule, diag) {
      try { console.error('[netshell] нативная карточка недоступна, используется панель, diag=' + (diag || 'none')) } catch (e) {}
      if (disp.pending) {
        return Promise.resolve({
          ok: false, blocked: true, action: 'ask', rule: askRule, command: cmd, output: '',
          message: 'В этой сессии уже есть команда, ожидающая подтверждения (' + disp.pending.command + '); сначала попросите пользователя завершить решение в панели «Терминал». [' + (diag || '') + ']'
        })
      }
      nonce += 1
      var tkey = 'ct' + nonce
      nonce += 1
      var pid = 'pd' + nonce
      askTokens.set(tkey, { serverId: server.id, cmd: cmd, at: Date.now(), pendingId: pid, decision: null })
      disp.pending = { id: pid, command: cmd, rule: askRule, from: 'tool', token: tkey }
      pushEvent(disp, { type: 'ask', command: cmd, rule: askRule })
      // 与令牌同窗自动过期:防止模型弃走后挂起永久阻塞该会话输入。
      timer.timeout(TOOL_ASK_TTL).then(function () {
        var entry = askTokens.get(tkey)
        if (entry && entry.pendingId === pid) {
          askTokens.delete(tkey)
          if (disp.pending && disp.pending.id === pid) cancelPending(disp, cmd)
        }
      }, function () {})
      return Promise.resolve({
        ok: false, blocked: true, action: 'ask', needsConfirmation: true,
        confirmToken: tkey, rule: askRule, command: cmd, output: '',
        message: 'Команда сработала по опасному правилу «' + askRule + '» и приостановлена до решения пользователя (действует 10 минут). Вызовите ask_user_question, чтобы попросить пользователя открыть панель «Терминал» и нажать «Выполнить один раз / Всегда разрешать эту команду / Отклонить»; решение в панели — единственное основание для авторизации, затем повторно вызовите инструмент с полученным confirmToken. [нативная карточка не показана:' + (diag || 'неизвестно') + ']'
      })
    }

    function decide(s, pendingId, action) {
      if (!s.pending || s.pending.id !== pendingId) return Promise.reject(new Error('нет подходящего запроса на подтверждение'))
      var cmd = s.pending.command
      var from = s.pending.from || 'line'
      var token = s.pending.token || null
      s.pending = null
      var canWrite = !!s.handle
      var hasHist = Array.isArray(s.hist)
      // 工具挂起(from 'tool')的裁决记到 askTokens 令牌上,作为 netshell_run 兑现的
      // 唯一授权凭证;命令尚未写入 PTY,模型重试后才进入当前交互 shell 执行。
      // 人工挂起(from 'line')保持原行为:\r 执行 / \u0015 复位远端行。
      if (token) {
        var entry = askTokens.get(token)
        if (entry) entry.decision = action
      }
      if (action === 'deny') {
        var denyWrite = canWrite && from === 'line' ? write(s, '\u0015') : Promise.resolve()
        return denyWrite.then(function () {
          pushEvent(s, { type: 'deny', command: cmd, rule: 'отклонено пользователем' })
          return { ok: true }
        })
      }
      var after = function () {
        var allowWrite = canWrite && from === 'line' ? write(s, '\r') : Promise.resolve()
        return allowWrite.then(function () {
          if (hasHist && from === 'line') s.hist.push(cmd)
          pushEvent(s, { type: 'ask-allow', command: cmd })
          return { ok: true }
        })
      }
      if (action === 'always') {
        return addServerAllowRule(s.server, cmd).then(after)
      }
      return after()
    }

function runWindowsPowerShell(command, env) {
      return subprocess.resolveExecutable('powershell.exe').then(function (powershellPath) {
        var h = subprocess.spawn({
          argv: [powershellPath, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' + command],
          cwd: '.',
          env: env || {},
          stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
          graceMs: 5000
        })
        return h.done.then(function (out) {
          var stdout = h.collected && h.collected.stdout ? h.collected.stdout.readFrom(0).text : ''
          var stderr = h.collected && h.collected.stderr ? h.collected.stderr.readFrom(0).text : ''
          if (!out || out.exitCode !== 0) {
            throw new Error('Сбой операции Windows PowerShell (exit=' + (out && out.exitCode) + ')' + (stderr ? ': ' + stderr.trim() : ''))
          }
          return stdout.replace(/^\s+|\s+$/g, '')
        })
      })
    }

    function preparePrivateKey(s, sourcePath) {
      if (!sourcePath) return Promise.reject(new Error('для входа по ключу нужно указать путь к приватному ключу'))
      if (s.platform !== 'windows') return Promise.resolve(sourcePath)
      nonce += 1
      var directoryName = 'netshell-key-' + nsToken + '-' + nonce
      var command = "$ErrorActionPreference = 'Stop'; $source = $env:NS_KEY_SOURCE; $directory = Join-Path $env:TEMP $env:NS_KEY_DIR; try { " +
        "if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Private key file not found' }; " +
        "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
        "$directoryAcl = [System.Security.AccessControl.DirectorySecurity]::new(); $directoryAcl.SetAccessRuleProtection($true, $false); $directoryAcl.SetOwner($sid); " +
        "$directoryRule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit), [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow); [void]$directoryAcl.AddAccessRule($directoryRule); " +
        "[void][System.IO.Directory]::CreateDirectory($directory, $directoryAcl); $destination = Join-Path $directory 'id_key.pem'; " +
        "$sourceStream = [System.IO.File]::Open($source, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); " +
        "try { $destinationStream = [System.IO.File]::Open($destination, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None); " +
        "try { $sourceStream.CopyTo($destinationStream); $destinationStream.Flush($true) } finally { $destinationStream.Dispose() } } finally { $sourceStream.Dispose() }; " +
        "$fileAcl = Get-Acl -LiteralPath $destination; $fileAcl.SetAccessRuleProtection($true, $false); foreach ($ace in @($fileAcl.Access)) { [void]$fileAcl.RemoveAccessRuleSpecific($ace) }; $fileAcl.SetOwner($sid); " +
        "$userRule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow); [void]$fileAcl.AddAccessRule($userRule); Set-Acl -LiteralPath $destination -AclObject $fileAcl; " +
        "Write-Output $destination; Write-Output $directory } catch { Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue; throw }"
      return runWindowsPowerShell(command, { NS_KEY_SOURCE: sourcePath, NS_KEY_DIR: directoryName }).then(function (paths) {
        var parts = paths.split(/\r?\n/)
        var copyPath = parts[0]
        var copyDirectory = parts[1]
        if (!copyPath || !copyDirectory) throw new Error('не удалось создать копию приватного ключа с ограниченными правами в Windows')
        s.keyCopyPath = copyPath
        s.keyCopyDir = copyDirectory
        return copyPath
      })
    }

    function makeAskpass(s) {
      nonce += 1
      if (s.platform === 'windows') {
        var windowsFileName = 'netshell-askpass-' + nsToken + '-' + nonce + '.cmd'
        var CRLF = String.fromCharCode(13) + String.fromCharCode(10)
        var quote = String.fromCharCode(39)
        var windowsScript = '@echo off' + CRLF +
          '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::WriteLine([Environment]::GetEnvironmentVariable(' + quote + 'NETSHELL_PW' + quote + '))"' + CRLF
        var writeCommand = "$ErrorActionPreference = 'Stop'; $path = Join-Path $env:TEMP $env:NS_FILE; [System.IO.File]::WriteAllText($path, $env:NS_SCRIPT); Write-Output $path"
        return runWindowsPowerShell(writeCommand, { NS_FILE: windowsFileName, NS_SCRIPT: windowsScript }).then(function (dest) {
          if (!dest) throw new Error('не удалось создать вспомогательный скрипт askpass для Windows: не возвращён путь к файлу')
          s.askpassPath = dest
          return dest
        })
      }
      var dest = '/tmp/.netshell-askpass-' + nsToken + '-' + nonce + '.sh'
      var NL = String.fromCharCode(10)
      var BACK = String.fromCharCode(92)
      var script = '#!/bin/sh' + NL + 'printf "%s' + BACK + 'n" "$NETSHELL_PW"' + NL
      var cmd = 'umask 077 && printf %s "$NS_SCRIPT" > "$1" && chmod 700 "$1"'
      return subprocess.spawn({
        argv: ['/bin/sh', '-c', cmd, 'sh', dest],
        cwd: '/tmp',
        env: { NS_SCRIPT: script },
        stdio: { stdin: 'ignore', stdout: { maxBytes: 2048 }, stderr: { maxBytes: 2048 } },
        graceMs: 5000
      }).done.then(function (out) {
        if (out.exitCode !== 0) throw new Error('не удалось создать вспомогательный скрипт askpass (exit=' + out.exitCode + ')')
        s.askpassPath = dest
        return dest
      })
    }

    // 插件私有 known_hosts:Windows 使用 DSH_HOME(或 USERPROFILE/.dsh),POSIX 保留 0700/0600 权限。
    var khFileJobs = { posix: null, windows: null }
    function knownHostsFile(platform) {
      var mode = platform === 'windows' ? 'windows' : 'posix'
      if (khFileJobs[mode]) return khFileJobs[mode]
      var job
      if (mode === 'windows') {
        var windowsCommand = "$ErrorActionPreference = 'Stop'; $root = $env:DSH_HOME; if (-not $root) { $root = Join-Path $env:USERPROFILE '.dsh' }; $directory = Join-Path $root 'netshell'; New-Item -ItemType Directory -Force -Path $directory | Out-Null; $file = Join-Path $directory 'known_hosts'; $stream = [System.IO.File]::Open($file, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite); $stream.Dispose(); Write-Output $file"
        job = runWindowsPowerShell(windowsCommand).then(function (text) {
          if (!text) throw new Error('не удалось инициализировать приватный файл known_hosts плагина (DSH_HOME/netshell или ~/.dsh/netshell)')
          return text
        })
      } else {
        var cmd = 'D="${DSH_HOME:-$HOME/.dsh}/netshell"; F="$D/known_hosts";' +
          ' mkdir -p "$D" && chmod 700 "$D" && touch "$F" && chmod 600 "$F" && printf %s "$F"'
        var h = subprocess.spawn({
          argv: ['/bin/sh', '-c', cmd, 'sh'],
          cwd: '/tmp',
          stdio: { stdin: 'ignore', stdout: { maxBytes: 2048 }, stderr: { maxBytes: 2048 } },
          graceMs: 3000
        })
        job = h.done.then(function (out) {
          var text = h.collected && h.collected.stdout ? h.collected.stdout.readFrom(0).text : ''
          text = text.replace(/^\s+|\s+$/g, '')
          if (!out || out.exitCode !== 0 || !text) throw new Error('не удалось инициализировать приватный файл known_hosts плагина (~/.dsh/netshell/)')
          return text
        })
      }
      khFileJobs[mode] = job
      job.catch(function () { if (khFileJobs[mode] === job) khFileJobs[mode] = null })
      return job
    }

    function sanitize(server, info) {
      var out = {}
      for (var k in server) out[k] = server[k]
      out.hasPassword = !!(info && info.configured)
      return out
    }

    harness.handle('netshell.profiles.list', function () {
      return credentials.readRecord(PKEY).then(function (rec) {
        var payload = rec && rec.kind === 'grant' ? rec.payload : null
        var servers = payload && Array.isArray(payload.servers) ? payload.servers : []
        var jobs = servers.map(function (sv) {
          return credentials.describe(refFor(sv.id)).then(function (info) { return sanitize(sv, info) }).catch(function () { return sanitize(sv, null) })
        })
        return Promise.all(jobs).then(function (list) { return { servers: list } })
      })
    })

    harness.handle('netshell.profiles.save', function (args) {
      var sv = args && args.server
      if (!sv || !sv.name || !sv.host || !sv.user) return Promise.reject(new Error('Название, хост и пользователь обязательны'))
      var port = parseInt(String(sv.port || '22'), 10)
      if (!(port >= 1 && port <= 65535)) return Promise.reject(new Error('Порт должен быть целым числом от 1 до 65535'))
      return credentials.readRecord(PKEY).then(function (rec) {
        var old = rec && rec.kind === 'grant' && rec.payload && Array.isArray(rec.payload.servers) ? rec.payload.servers : null
        var target = null
        if (old) {
          for (var i = 0; i < old.length; i++) if (old[i] && old[i].id === sv.id) target = old[i]
        }
        var isNew = target === null
        var jobs = []
        if (isNew) {
          jobs.push(hostBlank(refFor('srvnew' + (++nonce))).then(function (blank) {
            target = blank
            if (old) old.push(target)
          }))
        }
        return Promise.all(jobs).then(function () {
          target.id = target.id || ('srv' + Math.random().toString(36).slice(2, 10))
          if (!target.createdAt) target.createdAt = Date.now()
          target.name = String(sv.name)
          target.host = String(sv.host)
          target.port = port
          target.user = String(sv.user)
          target.auth = sv.auth === 'key' || sv.auth === 'agent' ? sv.auth : 'password'
          if (target.auth === 'key') target.keyPath = String(sv.keyPath || '')
          else { try { delete target.keyPath } catch (e) {} }
          target.level = sv.level === 'open' || sv.level === 'locked' ? sv.level : 'guarded'
          target.rules = Array.isArray(sv.rules) ? sv.rules.filter(function (r) { return r && r.pattern }) : []
          try { delete target.hasPassword } catch (e) {}
          var servers = old ? old : [target]
          var pwJobs = []
          if (target.auth === 'password') {
            if (typeof args.password === 'string' && args.password.length > 0) pwJobs.push(credentials.set(refFor(target.id), args.password))
            else if (args.clearPassword) pwJobs.push(credentials.unset(refFor(target.id)))
          }
          return Promise.all(pwJobs).then(function () {
            return credentials.describe(refFor(target.id)).then(function (info) {
              var hasPassword = !!(info && info.configured)
              try { delete info.configured } catch (e) {}
              try { delete info.source } catch (e) {}
              try { delete info.writable } catch (e) {}
              info.version = 1
              info.servers = servers
              var next = { kind: 'grant', payload: info }
              return credentials.modifyRecord(PKEY, function () { return next }).then(function () {
                var out = {}
                for (var k in target) out[k] = target[k]
                out.hasPassword = hasPassword
                return { server: out }
              })
            })
          })
        })
      })
    })

    harness.handle('netshell.profiles.delete', function (args) {
      var id = args && args.id
      if (!id) return Promise.reject(new Error('не указан id'))
      clearServerGates(id)
      var stopJobs = []
      sessions.forEach(function (s) {
        if (s.server && s.server.id === id && s.status !== 'closed') stopJobs.push(terminateHandle(s))
      })
      return Promise.all(stopJobs).then(function () { return credentials.readRecord(PKEY) }).then(function (rec) {
        if (!rec || rec.kind !== 'grant' || !rec.payload || !Array.isArray(rec.payload.servers)) return { ok: true }
        rec.payload.servers = rec.payload.servers.filter(function (x) { return x && x.id !== id })
        return credentials.modifyRecord(PKEY, function () { return rec }).then(function () {
          return credentials.unset(refFor(id)).catch(function () {})
        }).then(function () { return { ok: true } })
      })
    })

        // ---- 服务器 / 会话 辅助 ----
    function resolveServer(serverId) {
      return credentials.readRecord(PKEY).then(function (rec) {
        var payload = rec && rec.kind === 'grant' ? rec.payload : null
        var servers = payload && Array.isArray(payload.servers) ? payload.servers : []
        for (var i = 0; i < servers.length; i++) if (servers[i] && servers[i].id === serverId) return servers[i]
        return null
      })
    }

    function makeVirtualSession(server) {
      var s = {
        id: 'ns' + Date.now().toString(36) + (++nonce),
        server: server, status: 'live', outAll: '', outBase: 0, dropped: 0,
        events: [], evSeq: 0, line: '', hist: [], histIdx: undefined,
        pending: null, tail: '', atPwPrompt: false, hint: null, closedReason: null, askpassPath: null
      }
      sessions.set(s.id, s)
      return s
    }

    function remotePlatform() {
      if (typeof subprocess.terminalEnvironment !== 'function') return Promise.resolve('posix')
      return subprocess.terminalEnvironment().then(function (env) {
        return env && env.platform === 'windows' ? 'windows' : 'posix'
      })
    }

    function spawnSession(server, signal) {
      return remotePlatform().then(function (platform) {
        return subprocess.resolveExecutable('ssh').then(function (sshPath) {
          var s = {
            id: 'ns' + Date.now().toString(36) + (++nonce),
            server: server, platform: platform, status: 'connecting', createdAt: Date.now(), lastHumanInputAt: 0,
            outAll: '', outBase: 0, dropped: 0,
            events: [], evSeq: 0, line: '', hist: [], histIdx: undefined,
            pending: null, tail: '', atPwPrompt: false, hint: null, closedReason: null, askpassPath: null, keyCopyPath: null
          }
          var envJob = Promise.resolve(null)
          if (server.auth === 'password') {
            envJob = credentials.resolve(refFor(server.id)).then(function (rc) {
              if (!rc || !rc.value) return Promise.reject(new Error('для этого сервера не задан пароль — сохраните его в настройках'))
              return rc.value
            })
          }
          var keyJob = server.auth === 'key' ? preparePrivateKey(s, server.keyPath) : Promise.resolve(null)
          return Promise.all([envJob, knownHostsFile(platform), keyJob]).then(function (rs) {
            var pw = rs[0]
            var khFile = rs[1]
            var keyPath = rs[2]
            var askpassJob = server.auth === 'password' ? makeAskpass(s) : Promise.resolve(null)
            return askpassJob.then(function () {
              var argv = [sshPath, '-tt',
                '-o', 'StrictHostKeyChecking=accept-new',
                '-o', 'UserKnownHostsFile=' + khFile,
                '-o', 'NumberOfPasswordPrompts=1',
                '-o', 'ServerAliveInterval=15',
                '-o', 'ConnectTimeout=12']
              if (server.auth === 'agent') argv.push('-o', 'BatchMode=yes')
              if (server.auth === 'key') argv.push('-i', keyPath, '-o', 'IdentitiesOnly=yes')
              argv.push('-p', String(server.port || 22), server.user + '@' + server.host)
              var env = { TERM: 'xterm-256color', DISPLAY: 'netshell:0' }
              if (server.auth === 'password') {
                env.SSH_ASKPASS = s.askpassPath
                env.SSH_ASKPASS_REQUIRE = 'force'
                env.NETSHELL_PW = pw
              }
              return subprocess.spawnTerminal({
                argv: argv, cwd: platform === 'windows' ? '.' : '/tmp', env: env, rows: ROWS, cols: COLS,
                terminalType: 'xterm-256color', graceMs: 3000, signal: signal
              }).then(function (handle) {
                s.handle = handle
                sessions.set(s.id, s)
                var outputIterator = handle.output[Symbol.asyncIterator]()
                var consume = function () {
                  return outputIterator.next().then(function (r) {
                    if (!r.done) { onOutput(s, r.value); return consume() }
                  })
                }
                void consume().catch(function () {})
                handle.done.then(function (out) { onExit(s, out) }).catch(function () { onExit(s, { exitCode: null, signal: null }) })
                return s
              })
            })
          }).catch(function (error) {
            cleanupAskpass(s)
            throw error
          })
        })
      })
    }

    function findOpenSession(serverId) {
      var found = null
      var foundAt = -1
      sessions.forEach(function (s) {
        if (!s.handle || !s.server || s.server.id !== serverId || s.status === 'closed') return
        var usedAt = s.lastHumanInputAt || s.createdAt || 0
        if (!found || usedAt >= foundAt) { found = s; foundAt = usedAt }
      })
      return found
    }

    function ensureSession(server, signal, preferredSessionId) {
      var preferred = preferredSessionId ? sessions.get(preferredSessionId) : null
      if (preferred && preferred.handle && preferred.status !== 'closed' && preferred.server && preferred.server.id === server.id) {
        return Promise.resolve(preferred)
      }
      var existing = findOpenSession(server.id)
      if (existing) return Promise.resolve(existing)
      return spawnSession(server, signal)
    }

    function ensureModelSession(server, cmd, exec) {
      var agent = exec && exec.agent
      var sessionId = modelAgentId(agent)
      var jobKey = sessionId == null ? String(server.id) : sessionId + '\u0000' + String(server.id)
      var active = modelConnectJobs.get(jobKey)
      if (active) return active

      var job = Promise.resolve().then(function () {
        var state = sessionId == null ? null : gateState(sessionId, server.id)
        var approval
        if (state === 'allow') approval = Promise.resolve({ approved: true })
        else if (state === 'deny') approval = Promise.resolve({ approved: false, denied: true, result: sessionGateBlockedResult(server, cmd) })
        else approval = requestModelConnectionApproval(server, cmd, exec)
        return approval.then(function (decision) {
          if (!decision.approved) {
            // 只有用户在确认卡里明确拒绝才落 deny;中止/无法弹卡等不代表用户选择,
            // 不能把服务器永久禁用。
            if (decision.denied && sessionId != null) setGateState(sessionId, server.id, 'deny')
            return decision
          }
          // 用户在确认卡等待期间可能已经在面板里手动禁用该服务器:批准后复查一次,
          // 避免“先点禁用、后点允许”的竞态把 deny 覆盖成 allow。
          if (sessionId != null) {
            if (gateState(sessionId, server.id) === 'deny') {
              return { approved: false, denied: true, result: sessionGateBlockedResult(server, cmd) }
            }
            // 真人批准后,allow 保留到插件生命周期结束或用户主动断开该服务器;
            // 门禁按会话(Agent)生效,底层 SSH 会话仍由所有 Agent 共享。
            setGateState(sessionId, server.id, 'allow')
          }
          var preferredSessionId = sessionId == null ? null : activeSessionByAgent.get(sessionId)
          return ensureSession(server, exec && exec.signal, preferredSessionId).then(function (session) {
            return { approved: true, session: session }
          }, function (e) {
            return {
              approved: false,
              result: modelConnectionResult(server, 'connect-failed', 'не удалось установить SSH-сессию: ' + String((e && e.message) || e).slice(0, 180))
            }
          })
        })
      })
      modelConnectJobs.set(jobKey, job)
      var clear = function () { if (modelConnectJobs.get(jobKey) === job) modelConnectJobs.delete(jobKey) }
      job.then(clear, clear)
      return job
    }

    function waitLive(s, timeoutMs, signal) {
      var deadline = Date.now() + (timeoutMs || 20000)
      return new Promise(function (resolve) {
        function tick() {
          if (signal && signal.aborted) return resolve(false)
          if (s.status === 'live') return resolve(true)
          if (s.status === 'closed') return resolve(false)
          if (Date.now() >= deadline) return resolve(s.status === 'live')
          timer.timeout(120).then(tick, function () { resolve(false) })
        }
        tick()
      })
    }

    function cancelPending(s, cmd) {
      if (!s.pending) return Promise.resolve()
      var from = s.pending.from || 'line'
      var rule = s.pending.rule || ''
      s.pending = null
      // 只有「人工敲入的行」才需要向远端发 \u0015 清掉已回写的命令;工具挂起从未
      // 碰过 PTY 行缓冲,清行反而会误伤用户可能正在输入的内容。
      var clear = from === 'line' && s.handle ? write(s, '\u0015') : Promise.resolve()
      pushEvent(s, { type: 'deny', command: cmd, rule: rule || 'таймаут или отмена' })
      return clear
    }

    function shellPromptAtEnd(raw) {
      var clean = String(raw || '')
        .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\r/g, '')
      var line = clean.slice(clean.lastIndexOf('\n') + 1)
      return /^\s*PS\s+[A-Za-z]:\\.*>\s*$/i.test(line) ||
        /^\s*[A-Za-z]:\\[^>\r\n]*>\s*$/.test(line) ||
        /^\s*\[[^\]\r\n]+\]\s*[$#%]\s*$/.test(line) ||
        /^\s*[$#%]\s*$/.test(line) ||
        /^\s*[\w.-]+@[\w.-]+(?:[: ][^\r\n]*)?[$#%]\s*$/.test(line) ||
        /^\s*[\w.-]+[$#%]\s*$/.test(line)
    }

    function outputSince(s, fromAbs) {
      var start = fromAbs - s.outBase
      if (start < 0) start = 0
      return s.outAll.slice(start)
    }

    function shellPromptAfter(s, fromAbs) {
      var output = outputSince(s, fromAbs)
      return output.length > 0 && shellPromptAtEnd(output)
    }

    function waitForShellPrompt(s, fromAbs, timeoutMs, signal) {
      var capMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 30000
      var deadline = Date.now() + capMs
      return new Promise(function (resolve) {
        function tick() {
          if (signal && signal.aborted) return resolve({ outcome: 'aborted' })
          if (s.status === 'closed') return resolve({ outcome: 'closed' })
          if (shellPromptAfter(s, fromAbs)) return resolve({ outcome: 'prompt' })
          if (Date.now() >= deadline) return resolve({ outcome: 'timeout' })
          timer.timeout(100).then(tick, function () { resolve({ outcome: 'timer-failed' }) })
        }
        tick()
      })
    }

    function waitShellReady(s, timeoutMs, signal) {
      var deadline = Date.now() + (timeoutMs || 15000)
      return new Promise(function (resolve) {
        function tick() {
          if (signal && signal.aborted) return resolve(false)
          if (s.status === 'closed') return resolve(false)
          if (shellPromptAtEnd(s.outAll)) return resolve(true)
          if (Date.now() >= deadline) return resolve(false)
          timer.timeout(100).then(tick, function () { resolve(false) })
        }
        tick()
      })
    }

    function monitorShellRecovery(s, fromAbs) {
      if (s.aiPromptMonitor) return
      s.aiPromptMonitor = true
      function tick() {
        if (!s.aiCommandActive) { s.aiPromptMonitor = false; return }
        if (s.status === 'closed' || shellPromptAfter(s, fromAbs)) {
          s.aiCommandActive = false
          s.aiInterrupted = false
          s.agentBusy = false
          s.aiPromptMonitor = false
          return
        }
        timer.timeout(250).then(tick, function () { s.aiPromptMonitor = false })
      }
      timer.timeout(100).then(tick, function () { s.aiPromptMonitor = false })
    }

    function runOnSession(s, cmd, timeoutMs, signal) {
      var errorResult = function (message, action) {
        return { ok: false, blocked: false, action: action || 'error', error: message, output: '', command: cmd }
      }
      if (/[\r\n]/.test(cmd)) return Promise.resolve(errorResult('общий терминал принимает только однострочные команды; сохраните многострочный скрипт в файл и запустите его.'))
      if (!s || !s.handle || s.status === 'closed') return Promise.resolve(errorResult('сессия терминала отключена, команда не выполнена.'))
      if (s.pending) return Promise.resolve(errorResult('в терминале есть команда, ожидающая подтверждения; сначала завершите или отклоните её.', 'busy'))
      if (s.line) return Promise.resolve(errorResult('в терминале есть неотправленный ввод; сначала выполните или очистите строку.', 'busy'))
      if (s.aiCommandActive) return Promise.resolve(errorResult('в этом терминале уже выполняется команда ИИ.', 'busy'))
      return waitShellReady(s, 15000, signal).then(function (ready) {
        if (!ready) {
          var reason = signal && signal.aborted ? 'команда отменена, в терминале не выполнена.' : 'терминал не вернулся к распознаваемому приглашению shell, команда не выполнена.'
          return errorResult(reason, signal && signal.aborted ? 'aborted' : 'busy')
        }
        if (s.pending || s.line) return errorResult('терминал занят другим вводом, команда не выполнена.', 'busy')
        if (s.status === 'closed' || !s.handle) return errorResult('сессия терминала отключена, команда не выполнена.')
        var fromAbs = s.outBase + s.outAll.length
        s.aiCommandActive = true
        s.aiInterrupted = false
        s.line = ''
        s.hist.push(cmd)
        if (s.hist.length > HIST_CAP) s.hist.shift()
        pushEvent(s, { type: 'exec', command: cmd })
        return write(s, cmd + '\r').then(function () {
          var capMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 30000
          return waitForShellPrompt(s, fromAbs, capMs, signal)
        }).then(function (res) {
          if (res.outcome === 'prompt') {
            var interrupted = s.aiInterrupted
            s.aiCommandActive = false
            s.aiInterrupted = false
            var result = {
              ok: !interrupted, blocked: false,
              action: interrupted ? 'interrupted' : 'allow',
              output: outputSince(s, fromAbs), command: cmd
            }
            if (interrupted) result.error = 'команда прервана пользователем.'
            return result
          }
          if (res.outcome === 'closed') {
            s.aiCommandActive = false
            return errorResult('сессия терминала отключена.', 'closed')
          }
          var reason = res.outcome === 'aborted' ? 'вызов инструмента отменён' : 'истекло время выполнения команды'
          return write(s, '\u0003').catch(function () {}).then(function () {
            return waitForShellPrompt(s, fromAbs, 5000, null)
          }).then(function (recovered) {
            if (recovered.outcome === 'prompt' || s.status === 'closed') {
              s.aiCommandActive = false
              s.aiInterrupted = false
            } else monitorShellRecovery(s, fromAbs)
            return {
              ok: false, blocked: false, action: res.outcome === 'aborted' ? 'aborted' : 'timeout',
              error: reason + ', в PTY отправлен Ctrl+C.' + (s.aiCommandActive ? ' терминал восстанавливается, пока принимается только Ctrl+C.' : ''),
              output: outputSince(s, fromAbs), command: cmd
            }
          })
        }, function (error) {
          s.aiCommandActive = false
          s.aiInterrupted = false
          return errorResult('не удалось записать команду в терминал: ' + String((error && error.message) || error))
        })
      })
    }

    // 工具结果发给模型前脱敏(仅 output 字段;错误文本不含远端输出)。
    // 已知值:本服务器保存的登录密码(经 credentials.resolve 读取,不进入模型)。
    function maskToolResult(server, result) {
      if (!result || typeof result.output !== 'string' || result.output.length === 0) return Promise.resolve(result)
      var job = Promise.resolve([])
      if (server && server.id) {
        job = credentials.resolve(refFor(server.id)).then(function (rc) {
          return rc && typeof rc.value === 'string' && rc.value.length >= 3 ? [rc.value] : []
        }, function () { return [] })
      }
      return job.then(function (vals) {
        result.output = maskSecretsText(result.output, vals)
        return result
      })
    }

    function toolRunExecute(args, exec) {
      var serverId = args && args.server
      var cmd = args && args.command
      var timeoutMs = args && typeof args.timeoutMs === 'number' ? args.timeoutMs : 30000
      if (!serverId) return Promise.reject(new Error('не указан параметр server'))
      if (!cmd || typeof cmd !== 'string') return Promise.reject(new Error('не указан параметр command'))
      if (/[\r\n]/.test(cmd)) return Promise.resolve({
        ok: false, blocked: false, action: 'error', command: cmd, output: '',
        error: 'общий терминал принимает только однострочные команды; сохраните многострочный скрипт в файл и запустите его.'
      })
      return resolveServer(serverId).then(function (server) {
        if (!server) return Promise.reject(new Error('профиль сервера не найден: ' + serverId))
        // 硬拒绝命令无需建立 SSH,避免连上服务器后才发现命令本来就不允许。
        var initial = evaluateFor(server, cmd)
        if (initial.action === 'deny') {
          var initialRule = initial.rule && (initial.rule.note || initial.rule.pattern)
          return {
            ok: false, blocked: true, action: 'deny', rule: initialRule || 'встроенное правило', output: '', command: cmd
          }
        }
        // 会话级门禁:用户在终端面板左侧禁用了该服务器 → 直接拒绝,不弹卡、不建 SSH。
        // 这里在 ensureModelSession 之前拦截,避免复用已有交互会话或启动半连接。
        var sessionId = modelAgentId(exec && exec.agent)
        if (sessionId != null && gateState(sessionId, server.id) === 'deny') {
          return sessionGateBlockedResult(server, cmd)
        }
        return ensureModelSession(server, cmd, exec).then(function (connection) {
          if (!connection.approved) return connection.result
          var disp = connection.session
          if (disp.agentBusy || disp.aiCommandActive) {
            return { ok: false, blocked: false, action: 'busy', error: 'в этом терминале уже выполняется операция ИИ, повторите позже.', output: '', command: cmd }
          }
          disp.agentBusy = true
          var toolBody = function () {
          return waitLive(disp, 20000, exec && exec.signal).then(function (ready) {
            if (!ready) {
               // 连接等待超时或被取消时,销毁尚未就绪的会话,但保留会话级门禁状态;
               // 下一次模型调用可以自动重连,不复用这条半连接状态。
               if (disp.status === 'connecting') {
                 disp.hint = 'ожидание подключения истекло или отменено'
                 return terminateHandle(disp).catch(function () {}).then(function () {
                   onExit(disp, { exitCode: null, signal: 'timeout' })
                   return { ok: false, blocked: false, error: 'сессия не готова или уже закрыта: ' + (disp.closedReason || disp.hint || 'unknown'), output: '' }
                 })
               }
               return { ok: false, blocked: false, error: 'сессия не готова или уже закрыта: ' + (disp.closedReason || disp.hint || 'unknown'), output: '' }
             }
            var v = evaluateFor(server, cmd)
            var ruleNote = v.rule && (v.rule.note || v.rule.pattern)
            if (v.action === 'deny') {
              pushEvent(disp, { type: 'deny', command: cmd, rule: ruleNote || 'встроенное правило' })
              return Promise.resolve({ ok: false, blocked: true, action: 'deny', rule: ruleNote || 'встроенное правило', output: '', command: cmd })
            }
            if (v.action === 'ask') {
              var askRule = ruleNote || 'вне белого списка режима locked'
              pushEvent(disp, { type: 'ask', command: cmd, rule: askRule })
              // 授权统一入口:kind 为 'allow' | 'always'。授权只能来自真实的人工裁决
              // (确认卡答案 / 面板点击);模型的 choice 参数不再作为授权依据。
              var confirmedRun = function (kind) {
                var run = function () {
                  pushEvent(disp, { type: 'ask-allow', command: cmd })
                  return runOnSession(disp, cmd, timeoutMs, exec && exec.signal)
                }
                if (kind === 'always') return addServerAllowRule(server, cmd).then(run)
                return run()
              }
              var deniedResult = function (reason) {
                pushEvent(disp, { type: 'deny', command: cmd, rule: reason })
                return { ok: false, blocked: true, action: 'deny', rule: reason, output: '', command: cmd }
              }
              // 路径一:模型携 confirmToken 重跑(面板回退路径的兑现)。裁决只认面板记账,
              // 令牌一次性、限于该服务器+该命令、TOOL_ASK_TTL 内有效;未裁决不消耗令牌。
              var confirmToken = args && args.confirmToken
              if (confirmToken !== undefined) {
                var pend = askTokens.get(confirmToken)
                if (!pend || Date.now() - pend.at > TOOL_ASK_TTL) {
                  askTokens.delete(confirmToken)
                  return deniedResult('токен подтверждения недействителен или истёк')
                }
                if (pend.serverId !== server.id || pend.cmd !== cmd) {
                  askTokens.delete(confirmToken)
                  return deniedResult('токен подтверждения не соответствует команде')
                }
                if (!pend.decision) {
                  return {
                    ok: false, blocked: true, action: 'ask', needsConfirmation: true,
                    confirmToken: confirmToken, rule: askRule, command: cmd, output: '',
                    message: 'пользователь ещё не принял решение в панели «Терминал» (Выполнить один раз / Всегда разрешать эту команду / Отклонить), confirmToken всё ещё действителен. Попросите пользователя завершить решение и повторите запуск.'
                  }
                }
                askTokens.delete(confirmToken)
                if (pend.decision === 'deny') return deniedResult(askRule)
                return confirmedRun(pend.decision)
              }
              // 路径二:面板已裁决但模型漏带令牌重跑 —— (服务器, 命令) 精确匹配直接兑现。
              var decided = findDecided(server.id, cmd)
              if (decided) {
                askTokens.delete(decided.key)
                if (decided.entry.decision === 'deny') return deniedResult(askRule)
                return confirmedRun(decided.entry.decision)
              }
              // 同一会话同时只允许一条挂起,避免覆盖与双重确认。
              if (disp.pending) {
                return {
                  ok: false, blocked: true, action: 'ask', rule: askRule, command: cmd, output: '',
                  message: 'В этой сессии уже есть команда, ожидающая подтверждения (' + disp.pending.command + '); сначала попросите пользователя завершить решение в панели «Терминал».'
                }
              }
              // 路径三(首选):插件直调宿主 userQuestions.ask —— 确认卡原生弹在对话窗口,
              // 工具原地等待真人选择;答案由宿主服务返回,机制性绑定,模型无从代答。
              // 调用形态与内置 ask_user_question 一致:agent 原样透传 exec.agent(live 对象)。
              // userQuestions 由 base bundle 提供于根组合;兼容 agent 作用域挂载,用 exec.agent 桥接解析。
              var rq = resolveUserQuestions(exec && exec.agent)
              var uq = rq.uq
              if (uq && exec && exec.agent) {
                var guardAsk = function (withAgent) {
                  var req = {
                    questions: [{
                      id: 'netshell-guard',
                      header: 'Подтверждение опасной команды',
                      question: 'На «' + (server.name || server.host) + '» выполняется команда по опасному правилу. Разрешить?' + NL + '$ ' + cmd,
                      detail: 'Правило:' + askRule,
                      options: [
                        { label: 'Выполнить один раз', description: 'Разрешить в этот раз и выполнить сразу' },
                        { label: 'Всегда разрешать эту команду', description: 'Записать в правила этого сервера и выполнить' },
                        { label: 'Отклонить', description: 'Не выполнять' }
                      ]
                    }],
                    signal: exec.signal
                  }
                  if (withAgent) req.agent = exec.agent
                  return uq.ask(req)
                }
                var onGuardAns = function (ans) {
                  var sel = (ans && ans.answers && ans.answers[0] && ans.answers[0].selected) || []
                  var pick = sel.length > 0 ? sel[0] : ''
                  if (pick === 'Всегда разрешать эту команду') return confirmedRun('always')
                  if (pick === 'Выполнить один раз') return confirmedRun('allow')
                  // 拒绝 / 自定义文本 / 空答案 / 未知选项一律按拒绝(安全默认)。
                  return deniedResult(askRule)
                }
                return guardAsk(true).then(onGuardAns, function (e) {
                  if (e && e.code === 'ASK_ABORTED') {
                    pushEvent(disp, { type: 'deny', command: cmd, rule: 'прервано пользователем' })
                    return { ok: false, blocked: true, action: 'aborted', rule: askRule, output: '', command: cmd }
                  }
                  var code1 = (e && e.code) || '?'
                  // 带 agent 的作用域瀑布无回答者(NO_PROVIDER)时,退一次全局瀑布(不带 agent):
                  // 回答者可能只注册在服务自身作用域;真人点卡的机制性授权不变。
                  if (code1 === 'NO_PROVIDER') {
                    return guardAsk(false).then(onGuardAns, function (e2) {
                      var code2 = (e2 && e2.code) || '?'
                      if (e2 && e2.code === 'ASK_ABORTED') {
                        pushEvent(disp, { type: 'deny', command: cmd, rule: 'прервано пользователем' })
                        return { ok: false, blocked: true, action: 'aborted', rule: askRule, output: '', command: cmd }
                      }
                      return panelAskFallback(disp, server, cmd, askRule, 'ask не удался ' + code1 + '+глобально' + code2 + ': ' + String((e2 && e2.message) || e2).slice(0, 140) + ' | ' + rq.diag)
                    })
                  }
                  // 无 answerer / 子代理上下文(DELEGATED_CALLER)等 → 面板回退。
                  return panelAskFallback(disp, server, cmd, askRule, 'ask не удался ' + code1 + ': ' + String((e && e.message) || e).slice(0, 180) + ' | ' + rq.diag)
                })
              }
              // 路径四:取不到 userQuestions 服务 → 面板挂起回退(带诊断)。
              return panelAskFallback(disp, server, cmd, askRule, 'uq не разрешён ' + rq.diag)
            }
            return runOnSession(disp, cmd, timeoutMs, exec && exec.signal)
          })
        }
        return toolBody().then(function (v) {
          disp.agentBusy = !!disp.aiCommandActive
          return maskToolResult(server, v)
        }, function (e) { disp.agentBusy = !!disp.aiCommandActive; throw e })
      })
      })
    }

    harness.handle('netshell.connect', function (args) {
      var serverId = args && args.serverId
      return resolveServer(serverId).then(function (server) {
        if (!server) return Promise.reject(new Error('профиль сервера не найден: ' + serverId))
        return spawnSession(server).then(function (s) { return { id: s.id, pid: s.handle.pid } })
      })
    })

    harness.handle('netshell.sessions.list', function (args) {
      var sessionId = args && args.sessionId != null ? String(args.sessionId) : ''
      var activeSessionId = args && args.activeSessionId != null ? String(args.activeSessionId) : ''
      if (sessionId) {
        var activeSession = activeSessionId ? sessions.get(activeSessionId) : null
        if (activeSession && activeSession.handle && activeSession.status !== 'closed') activeSessionByAgent.set(sessionId, activeSession.id)
        else activeSessionByAgent.delete(sessionId)
      }
      var gates = []
      if (sessionId) {
        var owned = sessionGates.get(sessionId)
        if (owned) owned.forEach(function (state, serverId) { gates.push({ serverId: serverId, state: state }) })
      }
      var list = []
      sessions.forEach(function (s) {
        list.push({
          id: s.id,
          serverId: s.server && s.server.id != null ? String(s.server.id) : null,
          serverName: s.server ? s.server.name : 'unknown',
          status: s.status,
          pending: s.pending ? s.pending.id : null,
          agentBusy: !!s.agentBusy,
          aiCommandActive: !!s.aiCommandActive,
          closedReason: s.closedReason || null,
          hint: s.hint || null
        })
      })
      return Promise.resolve({ sessions: list, gates: gates })
    })

    // 会话级门禁手动开关:终端面板左侧的“启用/禁用”按钮。状态与模型连接确认卡的
    // 用户选择写同一张表(unset = 恢复“首次连接先询问”)。
    harness.handle('netshell.gates.set', function (args) {
      var sessionId = args && args.sessionId != null ? String(args.sessionId) : ''
      var serverId = args && args.serverId != null ? String(args.serverId) : ''
      var state = args && args.state
      if (!sessionId) return Promise.reject(new Error('не указан sessionId'))
      if (!serverId) return Promise.reject(new Error('не указан serverId'))
      if (state !== 'allow' && state !== 'deny' && state !== 'unset') {
        return Promise.reject(new Error('state должен быть allow / deny / unset'))
      }
      return resolveServer(serverId).then(function (server) {
        if (!server) return Promise.reject(new Error('профиль сервера не найден: ' + serverId))
        if (state === 'unset') clearGate(sessionId, serverId)
        else setGateState(sessionId, serverId, state)
        return { ok: true, sessionId: sessionId, serverId: serverId, state: state }
      })
    })

harness.handle('netshell.input', function (args) {
      var s = sessions.get(args && args.id)
      if (!s) return Promise.reject(new Error('сессия не существует'))
      var data = args && args.data
      if (s.aiCommandActive) {
        if (data === '\u0003') {
          s.aiInterrupted = true
          s.lastHumanInputAt = Date.now()
          onInput(s, data)
          return waitWrites(s).then(function () { return { ok: true } })
        }
        return Promise.reject(new Error('ИИ выполняет команду в текущем терминале; дождитесь завершения или нажмите Ctrl+C.'))
      }
      if (typeof data === 'string' && data.length > 0) s.lastHumanInputAt = Date.now()
      if (typeof data === 'string' && data.length > 0 && data.length <= 4096) {
        // 单键 / ESC 序列保持原路径;内嵌 \r 或 \n 的多字符一律拆段过 Guard。
        if (data.length === 1 || (data.indexOf('\r') === -1 && data.indexOf('\n') === -1)) onInput(s, data)
        else feedMultiline(s, data)
      }
      return waitWrites(s).then(function () { return { ok: true } })
    })

    harness.handle('netshell.poll', function (args) {
      var s = sessions.get(args && args.id)
      // 会话已在宿主侧消失(断开/移除)时返回良性结果而不是 reject:
      // 客户端可能仍残留该 id 一轮轮询,reject 会被网关记成 handler 失败刷屏。
      if (!s) {
        return Promise.resolve({
          status: 'closed', output: '', lossy: false, dropped: 0, nextCursor: 0,
          events: [], pending: null, hint: null, closedReason: 'сессия не существует', gone: true,
          atPwPrompt: false, cols: COLS, rows: ROWS
        })
      }
      var output = s.outAll
      var events = s.events.slice(-300)
      return Promise.resolve({
        status: s.status, output: output, lossy: false, dropped: s.dropped,
        nextCursor: 0,
        events: events, pending: s.pending, hint: s.hint,
        closedReason: s.closedReason, atPwPrompt: s.atPwPrompt, cols: COLS, rows: ROWS
      })
    })

    harness.handle('netshell.decide', function (args) {
      var s = sessions.get(args && args.id)
      if (!s) return Promise.reject(new Error('сессия не существует'))
      return decide(s, args.pendingId, args.action)
    })

    harness.handle('netshell.disconnect', function (args) {
      var s = sessions.get(args && args.id)
      if (!s) return Promise.resolve({ ok: true })
      // 终止是异步的,尤其是 SSH-backed PTY;等待它完成后再移除会话,
      // 避免客户端看到已删除但远端进程仍存活。
      return terminateHandle(s).then(function () {
        // 退出即移除:之前只 terminate 不移除,会话残留在 sessions Map,
        // 客户端 discoverSessions 下一轮又会把它加回来,导致「点了删除却删不掉」。
        var serverId = s.server && s.server.id
        if (serverId) {
          // 只有用户主动断开才清除该服务器的会话级门禁;
          // 网络/SSH 退出走 onExit,不会触碰这张表。
          clearServerGates(serverId)
        }
        sessions.delete(args && args.id)
        return { ok: true }
      })
    })

    
    // ---- 动态模型工具 ----
    // DSH 0.2.3 使用 environment,0.3 起改为 host:声明工具与执行主机的关系。
    // 两种元数据同时给出,各版本的 defineTool 只保留自己识别的字段。
    //   netshell_servers 自行读取插件档案，不跟随会话执行环境 → independent
    //   netshell_run 由自身 server 参数指定目标服务器 → explicit
    var TOOL_ENVIRONMENT = { netshell_servers: 'independent', netshell_run: 'explicit' }

    var serversTool = harness.defineTool({
      name: 'netshell_servers',
description: 'Показывает все сохранённые профили серверов в терминале NetShell: id, имя, хост, порт, имя пользователя и уровень прав. Получите id через netshell_servers и передайте его в netshell_run.',
      environment: TOOL_ENVIRONMENT.netshell_servers,
      host: TOOL_ENVIRONMENT.netshell_servers,
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: function (args, value) {
          var text = value === undefined || value === null ? '' : JSON.stringify(value, null, 2)
          return [{ type: 'text', text: text }]
        }
      },
      execute: function (args) {
        return credentials.readRecord(PKEY).then(function (rec) {
          var payload = rec && rec.kind === 'grant' ? rec.payload : null
          var servers = payload && Array.isArray(payload.servers) ? payload.servers : []
          var list = servers.map(function (sv) {
            return {
              id: sv.id || '', name: sv.name || '', host: sv.host || '',
              port: typeof sv.port === 'number' ? sv.port : 22,
              user: sv.user || '', auth: sv.auth || 'password', level: sv.level || 'guarded'
            }
          })
          return { servers: list }
        })
      }
    })

    var runTool = harness.defineTool({
      name: 'netshell_run',
description: 'Используйте, только когда пользователь явно попросил выполнить команду на указанном удалённом сервере. Для локальных команд (на текущем устройстве) этот плагин не нужен: используйте встроенный инструмент локального терминала DSH; для постоянного терминала с сохранением состояния между вызовами используйте официальные инструменты terminal_* DSH. Локальные проблемы решайте локальными инструментами и не выбирайте удалённый сервер по расплывчатым формулировкам вроде «проблемы с сетью» или «сервис не работает». Выполняет одну shell-команду на указанном сервере (терминал NetShell) и возвращает вывод. По возможности переиспользует PTY терминала, выбранного в текущем чате, разделяя его аккаунт shell, рабочий каталог и переменные окружения; если сессия не открыта, создаёт терминал и выполняет команду. Во время выполнения можно прервать по Ctrl+C; многострочные команды сначала сохраняйте в файл. При первом использовании сервера в текущей сессии модели плагин сначала запросит подтверждение удалённого подключения и не установит SSH до подтверждения; пользователь может включать и отключать сервер для сессии в панели «Терминал» слева, и если сервер отключён, этот инструмент сразу откажет — не пытайтесь обойти это иначе. Поддерживается контроль прав: попадание под deny-правило (например, rm -rf /) блокируется сразу; при попадании под ask-правило (например, rm -rf *) инструмент сам показывает нативную карточку подтверждения в окне чата и ждёт выбора пользователя (Выполнить один раз / Всегда разрешать эту команду / Отклонить), вызывать ask_user_question не нужно; только если карточка недоступна (контекст субагента или отсутствие UI), подтверждение подключения и опасных команд безопасно отклоняется и соединение не устанавливается автоматически. Получите id сервера через netshell_servers и передайте в параметр server.',
      environment: TOOL_ENVIRONMENT.netshell_run,
      host: TOOL_ENVIRONMENT.netshell_run,
      parameters: {
        server: { type: 'string', description: 'id сервера из поля id, которое вернул netshell_servers', required: true },
        command: { type: 'string', description: 'shell-команда для выполнения на сервере', required: true },
        timeoutMs: { type: 'integer', description: 'таймаут ожидания вывода в миллисекундах, по умолчанию 30000' },
        confirmToken: { type: 'string', description: 'Только для запасного пути, когда карточка недоступна: после решения пользователя в панели «Терминал» повторно запустите с этим токеном; в обычном пути с карточкой передавать не нужно' },
        choice: { type: 'string', description: 'Устарело: авторизация определяется реальным решением в карточке/панели, этот параметр игнорируется' }
      },
      output: {
        schema: { type: 'json' },
        render: function (args, value) {
          var text = value === undefined || value === null ? '' : JSON.stringify(value, null, 2)
          return [{ type: 'text', text: text }]
        }
      },
      execute: function (args, exec) {
        return toolRunExecute(args, exec)
      }
    })


    ctx.effect(function () {
      var d1 = harness.registerTool(ctx, serversTool)
      var d2 = harness.registerTool(ctx, runTool)
      return function () { try { d1() } catch (e) {} try { d2() } catch (e) {} }
    })

ctx.effect(function () {
      return function () {
        askTokens.clear()
        modelConnectJobs.clear()
        sessionGates.clear()
        activeSessionByAgent.clear()
        var jobs = []
        sessions.forEach(function (s) {
          if (s.handle) jobs.push(terminateHandle(s).catch(function () {}))
        })
        return Promise.all(jobs)
      }
    })
  }
}

  })(harness)

  return plugin.apply(ctx)
}

export { apply, inject, name }
