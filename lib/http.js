import {lookup, response} from './checks.js'
// Book positions are UTF-16 offsets in the original document, including CRLFs.
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const methods = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|GRAPHQL)$/i
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const variable = /^@([A-Za-z_][\w.-]*)\s*=\s*(\S.*|)$/

export function interpolate(value, env = {}) {
  return String(value).replace(/\{\{\s*([\w.$-]+)\s*\}\}/g,
    (whole, key) => own(env, key) ? String(env[key]) : whole)
}

export function getHeader(request, key) {
  const match = request.headers.find(([name]) => name.toLowerCase() === key.toLowerCase())
  return match && match[1]
}

export function makeRequest({method = 'GET', url, headers = [], body = '', ...meta}) {
  method = method.toUpperCase()
  if (!methods.test(method)) throw new Error('Unsupported HTTP method')
  if (typeof url !== 'string' || !url.trim() || /[\r\n\0]/.test(url) ||
      typeof body !== 'string' || body.includes('\0')) throw new Error('Invalid URL or body')
  if (!Array.isArray(headers)) throw new Error('Expected a list of headers')
  for (const [name, value] of headers) {
    if (typeof name !== 'string' || !headerName.test(name) ||
        typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('Invalid header name or value')
  }
  const request = {name: '', title: '', assertions: [], ...meta, method, url, headers, body}
  const type = (getHeader(request, 'content-type') || '').toLowerCase()
  if (method === 'GRAPHQL') {
    request.method = 'POST'
    if (!type) headers.push(['Content-Type', 'application/graphql'])
  }
  const graphql = method === 'GRAPHQL' || type.includes('graphql') ||
    /^graphql$/i.test(getHeader(request, 'x-request-type') || '') || /^\s*(query|mutation|subscription)(?=\s|[{(])/.test(body)
  request.bodyType = !body ? 'none'
    : type.includes('x-www-form-urlencoded') ? 'form'
    : graphql ? 'graphql'
    : type.includes('json') || (!type && /^\s*[[{]/.test(body)) ? 'json' : 'raw'
  return request
}

function* parseSection(section) {
  const {lines, start, end, title} = section
  const assertions = []
  const fixtures = {}
  const headers = []
  let name = '', method, url = '', body = '', version = ''
  function stripVersion(text) {
    if (/^HTTP\/\d+(?:\.\d+)?$/i.test(text)) throw new Error('Expected a URL before the HTTP version')
    if (/\sHTTP\/\S*$/i.test(text) && !/\sHTTP\/\d+(?:\.\d+)?$/i.test(text)) throw new Error('Invalid HTTP version')
    return text.replace(/\sHTTP\/(\d+(?:\.\d+)?)$/i, (_, v) => { version = v; return '' }).trimEnd()
  }
  for (let i = 0; i < lines.length; i++) {
    if (i && i % 128 === 0) yield
    const line = lines[i].trim()
    if (!line) {
      if (method) {
        let stop = lines.length
        while (stop > i + 1 && !lines[stop - 1]) stop--
        body = lines.slice(i + 1, stop).join('\n')
        break
      }
      continue
    }
    if (/^(#|\/\/)/.test(line)) {
      const tag = /^(?:#|\/\/)\s*@(name|assert|fixture|expected|set)\s+(\S.*)$/i.exec(line)
      if (!tag) continue
      const key = tag[1].toLowerCase()
      if (key === 'name') name = tag[2].trim()
      else if (key === 'assert') assertions.push(tag[2])
      else if (key === 'set') {
        const capture = /^([A-Za-z_][\w.-]*)\s*=\s*response\.(body(?:\..+)?|headers\.[\w-]+|status)$/.exec(tag[2])
        if (!capture) throw new Error('Expected @set variable = response.body.$.field or response.headers.name')
        if (!fixtures.captures) fixtures.captures = []
        fixtures.captures.push([capture[1],capture[2]])
      } else fixtures[key] = tag[2]
      continue
    }
    if (!method) {
      const first = /^(\S+)\s+(\S.*)$/.exec(line)
      if (first && methods.test(first[1])) {
        method = first[1].toUpperCase()
        url = stripVersion(first[2])
      } else if (/^(?:https?:\/\/|\{\{|\/)/i.test(line)) {
        method = 'GET'
        url = line
      } else throw new Error('Expected an HTTP method and URL')
      continue
    }
    if (!headers.length && (/^[?&]/.test(line) || (/[?&]$/.test(url) && /^[^\s:=]+=/.test(line)))) {
      url += stripVersion(line)
      continue
    }
    const split = line.indexOf(':')
    if (split < 1) throw new Error('Expected a header or a blank line before the body')
    headers.push([line.slice(0, split).trim(), line.slice(split + 1).trim()])
  }
  if (!method) return null
  url = stripVersion(url)
  return {start, end, title, name, method, version, url, headers, body, assertions, ...fixtures}
}

function* attach(requests, blocks, issues, names) {
  let last = -1
  let count = 0
  for (const block of blocks) {
    if (++count % 32 === 0) yield
    while (last + 1 < requests.length && requests[last + 1].start < block.start) {
      if (++last % 128 === 0) yield
    }
    const target = block.name ? names.get(block.name) : requests[last]
    if (!target) {
      const message = 'Response block needs a preceding or named request'
      if (!issues) throw new Error(message)
      issues.push('Block (offset ' + block.start + ') · ' + message)
      continue
    }
    if (block.kind === 'assert') {
      for (const line of block.lines) {
        if (++count % 128 === 0) yield
        if (line.trim()) target.assertions.push(line)
      }
    }
    else target[block.kind] = block.lines.join('\n').trim()
  }
}

// Yield between groups so the editor can continue large books on later alarm turns.
export function* bookSteps(text, environment = {}, options = {}) {
  const markdown = options.markdown ?? /^(?:\uFEFF)? {0,3}(?:`{3,}|~{3,})[ \t]*(http|rest)\b/im.test(text)
  const vars = Object.create(null)
  const sections = [], blocks = []
  let current, fence, block, inRequest = false
  function finish(end) {
    if (current && current.lines.length) sections.push({...current, end})
    current = null
    inRequest = false
  }
  let count = 0, frontmatter = false
  for (let offset = 0; offset < text.length;) {
    if (++count % 128 === 0) yield
    const start = offset
    const newline = text.indexOf('\n', offset)
    offset = newline < 0 ? text.length : newline + 1
    let line = text.slice(start, newline < 0 ? offset : newline).replace(/\r$/, '')
    if (!start) line = line.replace(/^\uFEFF/, '')
    if (markdown) {
      if (!start && /^---[ \t]*$/.test(line)) { frontmatter = true; continue }
      if (frontmatter) {
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) frontmatter = false
        continue
      }
      if (!fence) {
        const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
        if (!open || (open[1][0] === '`' && open[2].includes('`'))) continue
        const info = open[2].trim()
        const lang = /^\S*/.exec(info)[0]
        fence = {marker: open[1], lang: lang.toLowerCase(), start}
        const kind = fence.lang === 'response' ? 'fixture' : fence.lang
        if (['assert', 'fixture', 'expected'].includes(kind)) {
          block = {start, kind, name: info.slice(lang.length).trim(), lines: []}
          blocks.push(block)
        }
        continue
      }
      if (/^ {0,3}(?:`+|~+)[ \t]*$/.test(line) && line.trimStart().startsWith(fence.marker)) {
        finish(start)
        fence = block = null
        continue
      }
      if (block) { block.lines.push(line); continue }
      if (fence.lang !== 'http' && fence.lang !== 'rest') continue
    }
    const separator = /^[ \t]*#{3,}(.*)$/.exec(line)
    if (separator) {
      finish(start)
      current = {start, title: (separator[1] || '').trim(), lines: []}
      continue
    }
    const definition = !inRequest && variable.exec(line.trim())
    if (definition) { vars[definition[1]] = definition[2]; continue }
    if (!current && !line.trim()) continue
    if (!current) current = {start, title: '', lines: []}
    if (!inRequest && !/^\s*(?:#|\/\/|$)/.test(line)) inRequest = true
    current.lines.push(line)
  }
  finish(text.length)
  if (block || fence?.lang === 'http' || fence?.lang === 'rest')
    options.issues?.push('Block (offset ' + fence.start + ') · Unclosed request or response fence')
  const env = Object.assign(vars, environment)
  const requests = [], names = new Map(), recordings = new Map()
  for (let i = 0; i < sections.length; i++) {
    if (i % 16 === 0) yield
    try {
      const request = yield* parseSection(sections[i])
      if (!request) continue
      request.number = i + 1
      requests.push(request)
      if (request.name) {
        if (recordings.has(request.name)) recordings.set(request.name, null)
        else recordings.set(request.name, undefined)
      }
      if (blocks.length && (request.name || request.title)) names.set(request.name || request.title, request)
    } catch (error) {
      const diagnostic = 'Request ' + (i + 1) + ' (offset ' + sections[i].start + ') · ' + error.message
      if (!options.issues) throw new Error(diagnostic)
      options.issues.push(diagnostic)
    }
  }
  if (blocks.length) yield* attach(requests, blocks, options.issues, names)
  const parsed = [], captured = new Map()
  for (let i=0; i<requests.length; i++) {
    if (i % 16 === 0) yield
    const r = requests[i]
    try {
      const item = resolveSection(r,env,recordings,captured,options,environment)
      parsed.push(item)
      if (r.name && recordings.get(r.name) !== null) recordings.set(r.name, item)
      for (const [key,field] of r.captures || []) {
        if (!own(environment,key)) captured.set(key,{item,field})
      }
    } catch (error) {
      const diagnostic = 'Request ' + r.number + ' (offset ' + r.start + ') · ' + error.message
      if (!options.issues) throw new Error(diagnostic)
      options.issues.push(diagnostic)
    }
  }
  return parsed
}

export function parseBook(text, environment, options) {
  const steps = bookSteps(text, environment, options)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export function requestAt(requests, caret) {
  let low = 0, high = requests.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (requests[mid].start <= caret) low = mid + 1
    else high = mid
  }
  return requests[Math.max(0,low-1)]
}

// Read only preceding named recordings. Never execute a request or a response script.
const reference = /^([\w.-]+)\.response\.(body(?:\..+)?|headers\.[\w-]+|status)$/
const secretPath = /(?:token|secret|password|api[-_]?key|cookie|authorization|signature)/i

// Count the bytes on the wire without constructing a percent-encoded copy.
function utf8Length(text) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i)
    bytes += c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4
    if (c >= 65536) i++
  }
  return bytes
}

function resolveSection(r,env,recordings,captured,options,environment) {
  const {number,...raw} = r
  const problems = options.issues
  function warn(reason) { problems?.push('Request ' + number + ' (offset ' + r.start + ') · ' + reason) }
  if (r.name && recordings.get(r.name) === null) warn('Duplicate request name')
  function chain(previous,field,whole) {
    if (!previous?.fixture) { warn('Missing, duplicate or forward response reference'); return whole }
    let value
    try {
      if (!previous.recorded) Object.defineProperty(previous,'recorded',{value:response(previous.fixture)})
      const key = field.startsWith('body.$') ? 'json.'+field.slice(5)
        : field.startsWith('body.') ? 'json.$.'+field.slice(5) : field.replace(/^headers\./,'header.')
      value = lookup(previous.recorded,key)
    } catch { warn('Invalid response reference or recording'); return whole }
    if (value === undefined) { warn('Missing response field'); return whole }
    if (options.redact && (secretPath.test(field) || typeof value === 'object' && value !== null || field === 'body')) return '[REDACTED]'
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  // Cache only inside one request. A later @set can change the same alias.
  // Environment and recording values are literal, never interpreted as templates.
  const visiting = new Set(), resolved = new Map()
  let inserted = 0
  function resolve(key, whole) {
    if (captured.has(key)) {
      const {item,field} = captured.get(key)
      return options.redact && secretPath.test(key) ? '[REDACTED]' : chain(item,field,whole)
    }
    if (own(env,key)) {
      if (options.redact && secretPath.test(key)) return '[REDACTED]'
      const value = String(env[key])
      if (!value.includes('{{')) return value
      if (options.expandAliases) {
        if (own(environment,key)) return value
        if (resolved.has(key)) return resolved.get(key)
        if (visiting.has(key)) { warn('Cyclic variable reference'); return whole }
        if (visiting.size >= 64) throw new Error('Variable chain exceeds 64 levels')
        visiting.add(key)
        const expanded = expand(value)
        visiting.delete(key)
        resolved.set(key,expanded)
        return expanded
      }
      const alias = /^\{\{([^{}\r\n]+)\}\}$/.exec(value)
      const match = alias && reference.exec(alias[1].trim())
      return match ? chain(recordings.get(match[1]),match[2],whole) : value
    }
    const match = reference.exec(key)
    if (match) return chain(recordings.get(match[1]),match[2],whole)
    warn('Unresolved variable')
    return whole
  }
  function expand(text) {
    if (!text.includes('{{')) return text
    return text.replace(/\{\{([^{}\r\n]+)\}\}/g,(whole,key)=>{
      const value = resolve(key.trim(),whole)
      inserted += value.length
      if (inserted > 4194304) throw new Error('Variable expansion exceeds 4 Mi UTF-16 units')
      return value
    })
  }
  const item = makeRequest({...raw,url:expand(r.url),headers:r.headers.map(pair=>pair.map(expand)),
    body:expand(r.body),assertions:r.assertions.map(expand)})
  if (item.bodyType === 'form') item.body = item.body.replace(/\n[ \t]*&/g,'&')
  if (item.bodyType === 'graphql' && !/^\s*\{\s*"/.test(item.body)) {
    const split = /\n[ \t]*\n(?=[ \t]*\{)/.exec(item.body)
    if (split) {
      try {
        const variables = JSON.parse(item.body.slice(split.index))
        if (!variables || Array.isArray(variables) || typeof variables !== 'object') throw new Error()
        item.body = JSON.stringify({query:item.body.slice(0,split.index),variables})
        item.headers = item.headers.filter(([name])=>!/^content-type$/i.test(name))
        item.headers.push(['Content-Type','application/json'])
      } catch { throw new Error('Invalid GraphQL variables object') }
    }
  }
  if (problems) {
    if (/[\u0000-\u0020\u007f]/.test(item.url) || !/^(?:https?:\/\/[^/?#]+|\/|\{\{|\*$)/i.test(item.url))
      warn('Invalid HTTP URL or unescaped whitespace')
    if (item.version && !/^(?:1\.[01]|[23](?:\.0)?)$/.test(item.version)) warn('Unrecognized HTTP version')
    if (/^(GET|HEAD)$/.test(item.method) && item.body) warn('Fetch disallows bodies on GET and HEAD')
    if (item.bodyType === 'json' || item.bodyType === 'graphql' && /^\s*\{\s*"/.test(item.body)) {
      try { JSON.parse(item.body) } catch { warn('Invalid JSON body') }
    }
    const seen = new Set()
    let bodyBytes
    for (const [name,value] of item.headers) {
      const key = name.toLowerCase()
      if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) warn('Invalid control character in header')
      if (seen.has(key) && /^(?:host|content-type|content-length|authorization)$/.test(key)) warn('Duplicate singleton header')
      seen.add(key)
      if (key === 'content-length') {
        if (bodyBytes === undefined) bodyBytes = utf8Length(item.body)
        if (!/^\d+$/.test(value) || +value !== bodyBytes) warn('Content-Length disagrees with body bytes')
      }
    }
    if (seen.has('content-length') && seen.has('transfer-encoding')) warn('Conflicting HTTP framing headers')
  }
  return item
}
