import {getHeader, makeRequest} from './http.js'
import {parseCurl} from './curl.js'

const sensitive = /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|api[-_]?key|x-auth-token|access[-_]?token|refresh[-_]?token|token|password|secret|client[-_]?secret|signature)$/i
const hidden = '[REDACTED]'
const credential = /(?:^|[\s,])(?:bearer|basic)\s+\S/i

function fields(text, form = false) {
  // Fragments and nested query strings can carry tokens too. In form data,
  // '#' and '?' are literal parts of a value, not URL delimiters.
  return text.replace(form ? /[^&]+/g : /[^&#]+/g, field => {
    const keys = form ? /^([^=]+)=/g : /(?:^|\?)([^?=]+)=/g
    let match
    while ((match = keys.exec(field))) {
      let key = match[1]
      try { key = decodeURIComponent(key) } catch { /* Keep a malformed key literal. */ }
      if (sensitive.test(key)) return field.slice(0, keys.lastIndex) + hidden
    }
    return field
  })
}

export function redact(request) {
  const headers = request.headers.map(([key, value]) =>
    [key, sensitive.test(key) || credential.test(value) ? hidden : value])
  const url = fields(request.url.replace(/^((?:https?:)?\/\/)[^/?#]*@/i, '$1' + hidden + '@'))
  let body = request.body
  // A pasted --data-raw JSON payload can carry cURL's default form type.
  if (request.bodyType === 'json' || /^\s*[\[{]/.test(body)) {
    try {
      let changed = false
      const value = JSON.parse(body, (key, v) => {
        if (!sensitive.test(key) && !(typeof v === 'string' && credential.test(v))) return v
        changed = true
        return hidden
      })
      if (changed) body = JSON.stringify(value, null, 2)
    } catch {
      // A bare GraphQL selection set is not a JSON envelope.
      if (request.bodyType !== 'graphql' || /^\s*(?:\[\s*|\{\s*")/.test(body)) body = hidden
    }
  } else if (request.bodyType === 'form' || (request.bodyType === 'raw' && /^[^&=\s]+=/.test(body))) {
    body = fields(body, true)
  }
  return {...request, headers, url, body}
}

function exported(request, options) {
  return options && options.redact ? redact(request) : request
}

export function shellQuote(value) {
  if (value.includes('\0')) throw new Error('Shell strings cannot contain NUL')
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

export function toCurl(request, options) {
  const r = exported(request, options)
  const lines = ['curl --globoff -X ' + shellQuote(r.method) + ' --url ' + shellQuote(r.url)]
  for (const [name, value] of r.headers) lines.push('-H ' + shellQuote(name + (value ? ': ' + value : ';')))
  if (r.body) {
    if (getHeader(r, 'Content-Type') === undefined) lines.push("-H 'Content-Type:'")
    lines.push('--data-raw ' + shellQuote(r.body))
  }
  return lines.join(' \\\n  ')
}

export function toHttp(request, options) {
  const r = exported(request, options)
  const lines = []
  if (r.title) lines.push('### ' + r.title)
  if (r.name) lines.push('# @name ' + r.name)
  lines.push(r.method + ' ' + r.url + (r.version ? ' HTTP/' + r.version : ''))
  for (const [key, value] of r.headers) lines.push(key + ': ' + value)
  if (r.body) lines.push('', r.body)
  return lines.join('\n')
}

function literal(value, space) {
  return JSON.stringify(value, null, space).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

export function toFetch(request, options) {
  const r = exported(request, options)
  if (r.body && /^(GET|HEAD)$/.test(r.method)) throw new Error('Fetch disallows a body on GET and HEAD')
  const config = {method: r.method, headers: r.headers}
  if (r.body) config.body = r.body
  return 'const response = await ' + 'fetch' + '(' + literal(r.url) + ', ' + literal(config, 2) + ');'
}

function combined(headers) {
  const result = Object.create(null)
  const keys = new Map()
  for (const [name, value] of headers) {
    const key = name.toLowerCase()
    if (keys.has(key)) result[keys.get(key)] += (key === 'cookie' ? '; ' : ', ') + value
    else {
      keys.set(key, name)
      result[name] = value
    }
  }
  return result
}

export function toPython(request, options) {
  const r = exported(request, options)
  return 'import requests\n\nresponse = requests.request(\n    ' + literal(r.method) + ', ' + literal(r.url)
    + ',\n    headers=' + literal(combined(r.headers))
    + (r.body ? ',\n    data=' + literal(r.body) + '.encode("utf-8")' : '') + '\n)'
}

// Reverse only the literal formats we emit. JSON.parse never interprets source code.
function parseFetch(text) {
  const prefix = 'const response = await ' + 'fetch' + '('
  if (!text.startsWith(prefix) || !text.endsWith(');')) throw new Error('Expected REST Book JavaScript')
  const [url, config] = JSON.parse('[' + text.slice(prefix.length, -2) + ']')
  return makeRequest({method: config.method, headers: config.headers, body: config.body, url})
}

function parsePython(text) {
  const lines = text.split('\n')
  if (lines[0] !== 'import requests' || lines[2] !== 'response = requests.request(' ||
      lines[lines.length - 1] !== ')' || ![6, 7].includes(lines.length)) throw new Error('Expected REST Book Python')
  const [method, url] = JSON.parse('[' + lines[3].trim().replace(/,$/, '') + ']')
  const headers = Object.entries(JSON.parse(lines[4].trim().replace(/^headers=/, '').replace(/,$/, '')))
  const body = lines.length === 6 ? '' : JSON.parse(lines[5].trim().replace(/^data=/, '').replace(/\.encode\("utf-8"\)$/, ''))
  return makeRequest({url, method, headers, body})
}

export function parseSnippet(value) {
  const text = value.trim()
  if (text.startsWith('const response')) return parseFetch(text)
  if (text.startsWith('import requests')) return parsePython(text.replace(/\r\n/g, '\n'))
  return parseCurl(value)
}

export function markdownCell(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\').replace(/[|`*_[\]~]/g, c => '\\' + c).replace(/\r?\n/g, '<br>')
}

export function toMarkdown(requests, options) {
  const steps = markdownSteps(requests, options)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export function* markdownSteps(requests, options) {
  const rows = ['| Request | Method | URL | Headers | Body |', '| --- | --- | --- | --- | --- |']
  let count = 0
  for (const request of requests) {
    if (++count % 32 === 0) yield
    // A reference row needs the body type only. Skip parsing the full payload.
    const r = options?.redact ? redact({...request,body:'',bodyType:'none'}) : request
    const cells = [r.name || r.title || '—', r.method, r.url,
      r.headers.map(([k, v]) => k + ': ' + v).join('\n') || '—', request.bodyType]
    rows.push('| ' + cells.map(markdownCell).join(' | ') + ' |')
  }
  return rows.join('\n')
}

export function toHttpie(request, options) {
  const r = exported(request, options)
  const args = ['http', '--ignore-stdin']
  if (r.body) args.push('--raw=' + shellQuote(r.body))
  args.push('--', shellQuote(r.method), shellQuote(r.url))
  for (const [name,value] of r.headers) args.push(shellQuote(name + (value ? ':'+value : ';')))
  return args.join(' ')
}

export function toGo(request, options) {
  const r = exported(request, options)
  const lines = ['package main', '', 'import (', '\t"fmt"', '\t"net/http"']
  if (r.body) lines.push('\t"strings"')
  const body = r.body ? 'strings.NewReader(' + literal(r.body) + ')' : 'nil'
  lines.push(')', '', 'func main() {',
    '\treq, err := http.NewRequest(' + literal(r.method) + ', ' + literal(r.url) + ', ' + body + ')',
    '\tif err != nil { panic(err) }')
  for (const [name,value] of r.headers) {
    lines.push(name.toLowerCase() === 'host' ? '\treq.Host = '+literal(value)
      : '\treq.Header.Add('+literal(name)+', '+literal(value)+')')
  }
  lines.push('\tresp, err := http.DefaultClient.Do(req)', '\tif err != nil { panic(err) }',
    '\tdefer resp.Body.Close()', '\tfmt.Println(resp.Status)', '}')
  return lines.join('\n')
}
