const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const isObject = v => v !== null && typeof v === 'object'

export function response(input) {
  const fixture = typeof input === 'string' ? JSON.parse(input) : input
  if (!fixture || !Number.isInteger(fixture.status) || fixture.status < 100 || fixture.status > 599) {
    throw new Error('Fixture requires an HTTP status from 100 to 599')
  }
  const headers = Object.create(null)
  const entries = Array.isArray(fixture.headers) ? fixture.headers : Object.entries(fixture.headers || {})
  for (const [key, value] of entries) headers[key.toLowerCase()] = String(value)
  let body = own(fixture, 'json') ? fixture.json : fixture.body
  if (typeof body === 'string' && !own(fixture, 'json')) {
    try { body = JSON.parse(body) } catch { /* Plain response text. */ }
  }
  return {status: fixture.status, headers, body}
}

export function lookup(fixture, path) {
  if (path === 'status') return fixture.status
  if (path === 'body') return fixture.body
  if (/^header\.[^\s]+$/i.test(path)) return fixture.headers[path.slice(7).toLowerCase()]
  if (!path.startsWith('json.$')) throw new Error('Expected status, header.name, body or json.$')
  let value = fixture.body
  const segment = /(?:\.([\w$-]+)|\[(\d+|"(?:[^"\\]|\\.)*")\])/y
  for (let pos = 6; pos < path.length;) {
    segment.lastIndex = pos
    const part = segment.exec(path)
    if (!part) throw new Error('Invalid JSON path')
    const key = part[1] || JSON.parse(part[2])
    value = isObject(value) && own(value, key) ? value[key] : undefined
    pos = segment.lastIndex
  }
  return value
}

function equal(a, b, depth = 0) {
  if (a === b) return true
  if (!isObject(a) || !isObject(b) || Array.isArray(a) !== Array.isArray(b)) return false
  if (depth > 80) throw new Error('Fixture nesting exceeds 80 levels')
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => own(b, k) && equal(a[k], b[k], depth + 1))
}

function test(actual, op, expected) {
  if (op === 'exists') return actual !== undefined
  if (op === 'missing') return actual === undefined
  if (actual === undefined) return false
  if (op === '==') return equal(actual, expected)
  if (op === '!=') return !equal(actual, expected)
  if (op === 'contains') {
    if (typeof actual === 'string') return actual.includes(String(expected))
    if (Array.isArray(actual)) return actual.some(value => equal(value, expected))
    return isObject(actual) && own(actual, expected)
  }
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false
  if (op === '>') return actual > expected
  if (op === '>=') return actual >= expected
  if (op === '<') return actual < expected
  return actual <= expected
}

function assertion(fixture, source) {
  // A quoted JSON path key may itself contain spaces and operators.
  const expr = /^((?:[^\s"]|"(?:[^"\\]|\\.)*")+)\s+(==|!=|>=|<=|>|<|contains|exists|missing)(?:\s+(\S.*))?$/.exec(source.trim())
  if (!expr) throw new Error('Invalid assertion')
  const [, path, op, rhs] = expr
  if ((op === 'exists' || op === 'missing') !== (rhs === undefined)) throw new Error('Unexpected assertion operand')
  const actual = lookup(fixture, path)
  let expected = rhs
  if (rhs !== undefined) {
    try { expected = JSON.parse(rhs) } catch {
      if (/^["[{]/.test(rhs)) throw new Error('Invalid JSON operand')
    }
  }
  return {path, op, expected, actual, pass: test(actual, op, expected)}
}

export function checkResponse(input, rules) {
  const fixture = response(input)
  const lines = typeof rules === 'string' ? rules.split(/\r?\n/).filter(line => line.trim()) : rules
  return lines.map(source => {
    try { return assertion(fixture, source) }
    catch (error) { return {pass: false, error: error.message} }
  })
}

export function diffResponses(expected, actual, limit = 200) {
  const differences = []
  function visit(a, b, path, depth) {
    if (a === b || differences.length >= limit) return
    if (depth > 80) throw new Error('Fixture nesting exceeds 80 levels')
    if (isObject(a) && isObject(b) && Array.isArray(a) === Array.isArray(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)])
      for (const key of keys) {
        if (differences.length >= limit) break
        const suffix = Array.isArray(a) ? '[' + key + ']' : /^[\w$-]+$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']'
        visit(own(a, key) ? a[key] : undefined, own(b, key) ? b[key] : undefined, path + suffix, depth + 1)
      }
    } else differences.push({path, expected: a, actual: b})
  }
  const a = response(expected), b = response(actual)
  for (const [name, path] of [['status', 'status'], ['headers', 'header'], ['body', 'json.$']]) {
    visit(a[name], b[name], path, 0)
  }
  return differences
}

export function report(requests, hideValues = true) {
  const steps = reportSteps(requests, hideValues)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export function* reportSteps(requests, hideValues = true) {
  const rows = []
  let passed = 0, total = 0, count = 0
  function show(value) {
    if (value === undefined) return '<missing>'
    return JSON.stringify(value).slice(0, 160)
  }
  function record(result) {
    total++
    if (result.pass) passed++
    let detail = result.error || result.path + ' ' + (result.op || 'diff')
    if (!result.pass && !hideValues && !result.error) {
      detail += ' · expected ' + show(result.expected) + ', got ' + show(result.actual)
    }
    rows.push((result.pass ? '  PASS  ' : '  FAIL  ') + detail)
  }
  for (const r of requests) {
    if (++count % 32 === 0) yield
    if (!r.fixture && !r.assertions.length && !r.expected) continue
    rows.push('', r.name || r.title || r.method)
    if (!r.fixture) { record({error: 'Missing fixture'}); continue }
    try {
      const fixture = response(r.fixture)
      for (let i = 0; i < r.assertions.length; i++) {
        if (i && i % 32 === 0) yield
        try { record(assertion(fixture, r.assertions[i])) }
        catch (error) { record({error: error.message}) }
      }
      if (r.expected) {
        const diffs = diffResponses(r.expected, r.fixture)
        record({path: 'Response snapshot', pass: diffs.length === 0, op: 'match'})
        for (const d of diffs) rows.push('        ' + d.path + (hideValues ? '' : ' · ' + show(d.expected) + ' → ' + show(d.actual)))
        if (diffs.length === 200) rows.push('        Showing the first 200 changes')
      } else if (!r.assertions.length) record({error: 'Add # @assert or an expected snapshot'})
    } catch { record({error: 'Invalid response or expected fixture'}) }
  }
  if (!total) throw new Error('Add # @fixture and # @assert annotations above a request')
  return [passed + '/' + total + ' checks passed', ...rows].join('\n')
}
