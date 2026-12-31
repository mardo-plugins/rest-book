import {getHeader, makeRequest} from './http.js'

// Tokenize literal shell arguments only. No expansion, pipes, redirects or file reads.
export function shellWords(command) {
  const words = []
  let word = '', started = false, quote = ''
  function commit() {
    if (started) words.push(word)
    word = ''
    started = false
  }
  // Quoted payloads may contain literal CRLF, or end in an escaped space.
  const input = command.trimStart()
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote && ch === quote) { quote = ''; continue }
    if (quote !== "'" && ch === '\\') {
      if (++i === input.length) throw new Error('Unfinished shell escape')
      const next = input[i]
      if (next === '\r' && input[i + 1] === '\n') { i++; continue }
      if (next === '\n') continue
      if (quote === '"' && !/["\\$`]/.test(next)) word += '\\'
      word += next
    } else if (quote) {
      word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/[ \t]/.test(ch)) {
      commit()
      continue
    } else if (ch === '#' && !started) {
      break
    } else if ((ch === '\n' || ch === '\r') && !input.slice(i).trim()) {
      break
    } else if (/[;|&<>()`\r\n]/.test(ch)) {
      throw new Error('Use a single cURL command and quote shell metacharacters')
    } else word += ch
    started = true
  }
  if (quote) throw new Error('Unclosed shell quote')
  commit()
  return words
}

function basicAuth(user) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes = encodeURIComponent(user.includes(':') ? user : user + ':')
    .replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  let result = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const bits = bytes.charCodeAt(i) << 16 | bytes.charCodeAt(i + 1) << 8 | bytes.charCodeAt(i + 2)
    result += alphabet[bits >>> 18] + alphabet[bits >>> 12 & 63]
      + (i + 1 < bytes.length ? alphabet[bits >>> 6 & 63] : '=')
      + (i + 2 < bytes.length ? alphabet[bits & 63] : '=')
  }
  return 'Basic ' + result
}

function encodedData(data) {
  const equals = data.indexOf('=')
  if (data.startsWith('@') || (data.includes('@') && equals < 0)) throw new Error('File payloads are unsupported')
  const prefix = equals > 0 ? data.slice(0, equals + 1) : ''
  return prefix + encodeURIComponent(data.slice(equals + 1))
    .replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+')
}

export function parseCurl(command) {
  const args = shellWords(command)
  if (!/^(?:.*\/)?curl$/.test(args.shift() || '')) throw new Error('Expected curl')
  const headers = [], data = [], cookies = []
  let method, url, user, get = false, endFlags = false, suppressType = false
  function setURL(value) {
    if (url !== undefined) throw new Error('Select one cURL URL at a time')
    url = value
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (endFlags || !arg.startsWith('-')) { setURL(arg); continue }
    if (arg === '--') { endFlags = true; continue }
    if (/^-[sSLikvgf]+$/.test(arg) ||
        ['--silent', '--show-error', '--location', '--compressed', '--globoff', '--include',
          '--insecure', '--verbose', '--fail', '--basic'].includes(arg)) continue
    if (arg === '-G' || arg === '--get') { get = true; continue }
    if (arg === '-I' || arg === '--head') { method = 'HEAD'; continue }
    const pair = /^(--[\w-]+)=([\s\S]*)$/.exec(arg) || /^(-[XHdub])([\s\S]+)$/.exec(arg)
    const flag = pair ? pair[1] : arg
    const value = pair ? pair[2] : args[++i]
    if (value === undefined) throw new Error('Missing cURL argument for ' + flag)
    switch (flag) {
      case '--url': setURL(value); break
      case '-X': case '--request': method = value.toUpperCase(); break
      case '-H': case '--header': {
        if (/[\r\n\0]/.test(value)) throw new Error('Invalid header name or value')
        const colon = value.indexOf(':')
        if (colon < 0 && value.endsWith(';')) { headers.push([value.slice(0, -1), '']); break }
        if (/^content-type:\s*$/i.test(value)) { suppressType = true; break }
        if (colon < 1) throw new Error('Expected a Name: value header')
        headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).replace(/^[ \t]/, '')])
        break
      }
      case '-b': case '--cookie':
        if (!value.includes('=')) throw new Error('Use inline cookies, not cookie files')
        cookies.push(value)
        break
      case '-u': case '--user': user = value; break
      case '--data-urlencode': data.push(encodedData(value)); break
      case '--data-raw': data.push(value); break
      case '-d': case '--data': case '--data-binary': case '--json':
        if (value.startsWith('@')) throw new Error('Use inline data or --data-raw for a literal @')
        data.push(value)
        if (flag === '--json') {
          for (const key of ['Content-Type', 'Accept']) {
            if (getHeader({headers}, key) === undefined) headers.push([key, 'application/json'])
          }
        }
        break
      default: throw new Error('Unsupported cURL option ' + flag)
    }
  }
  if (!url) throw new Error('Missing cURL URL')
  if (user !== undefined && getHeader({headers}, 'authorization') === undefined) {
    headers.push(['Authorization', basicAuth(user)])
  }
  if (cookies.length) headers.push(['Cookie', cookies.join('; ')])
  const payload = data.join('&')
  if (get && payload) {
    const hash = url.indexOf('#')
    const base = hash < 0 ? url : url.slice(0, hash)
    url = base + (base.includes('?') ? '&' : '?') + payload + (hash < 0 ? '' : url.slice(hash))
  }
  if (!get && data.length && !suppressType && getHeader({headers}, 'content-type') === undefined) {
    headers.push(['Content-Type', 'application/x-www-form-urlencoded'])
  }
  return makeRequest({method: method || (data.length && !get ? 'POST' : 'GET'),
    url, headers, body: get ? '' : payload})
}
