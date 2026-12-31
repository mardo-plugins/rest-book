import {bookSteps, requestAt} from './lib/http.js'
import {parseSnippet, toCurl, toFetch, toHttp, markdownSteps, toPython, toGo, toHttpie} from './lib/export.js'
import {reportSteps} from './lib/checks.js'

const formats = {go: toGo, httpie: toHttpie, curl: toCurl, fetch: toFetch, python: toPython, http: toHttp}
const labels = {go: 'Go net/http', httpie: 'HTTPie', lint: 'Request validation', curl: 'cURL', fetch: 'JavaScript', python: 'Python', http: 'HTTP',
  table: 'API reference', check: 'Response checks'}

function escape(text) {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '�')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function panel(label, text, redact, copied) {
  const note = redact ? 'Sensitive fields masked · Review before sharing' : 'Full values · Review before sharing'
  const preview = text.length > 40000 ? text.slice(0, 40000) + '\n… Preview truncated. Copy for full text.' : text
  return `<section style="font:14px var(--mardo-font);color:var(--mardo-text);padding:18px;width:min(660px,78vw)">
    <button data-copy="yes" style="float:right;background:var(--mardo-accent);color:var(--mardo-background);border:0;border-radius:7px;padding:7px 14px">${copied ? 'Copied' : 'Copy'}</button>
    <div style="color:var(--mardo-muted);font-size:11px;letter-spacing:1.8px">REST BOOK  /  OFFLINE</div>
    <h2 style="margin:6px 0 14px">${label}</h2>
    <pre style="background:var(--mardo-panel);border:1px solid var(--mardo-border);padding:15px;border-radius:8px;max-height:52vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 var(--mardo-mono)">${escape(preview)}</pre>
    <small style="color:var(--mardo-muted)">${note}</small></section>`
}

function environment(text) {
  try {
    const values = JSON.parse(text || '{}')
    if (values && !Array.isArray(values) && typeof values === 'object' &&
        Object.values(values).every(v => ['string', 'number', 'boolean'].includes(typeof v))) return values
  } catch { /* Report without echoing the setting. */ }
  throw new Error('Variable overrides must be a JSON object with scalar values')
}

export function onLoad({mardo, doc, settings = {}}) {
  let scene = [], job, output, navigation, cache, serial = 0
  function reset() {
    scene = []
    job = output = navigation = null
    serial++
  }
  function error(win, text) {
    reset()
    scene = [{id: 'notice-' + serial, kind: 'text', at: {window: win, place: 'modal'}, text: 'REST Book · ' + text}]
  }
  function preview(copied) {
    const {win, label, text, redact} = output
    scene = [{id: 'preview-' + serial, kind: 'html', at: {window: win, place: 'modal'},
      html: panel(label, text, redact, copied)}]
  }
  function* convert(command, win, path) {
    const [a, b] = job.range
    const from = Math.min(a,b), to = Math.max(a,b)
    const selected = from !== to && command !== 'navigate'
    const redact = settings?.redact !== false
    const overrides = settings?.environment
    const issues = command === 'lint' ? [] : undefined
    const exportBook = !selected && command !== 'lint' && command !== 'check'
    // Reuse one whole-book export across caret moves. Diagnostics and fixture
    // checks need independent, unmasked inputs. A selection has its own scope.
    let requests, snippet = false
    if (exportBook && cache && cache.version === doc.version && cache.path === path &&
        cache.redact === redact && cache.overrides === overrides) {
      requests = cache.requests
    } else {
      const source = selected ? doc.readText({range: [from, to]}) : doc.readText({all: true})
      snippet = /^\s*(?:(?:\S*\/)?curl\s|const response\s*=|import requests\b)/.test(source)
      const markdown = selected || !path ? undefined : /\.(?:md|markdown)$/i.test(path)
      requests = snippet ? [parseSnippet(source)] : yield* bookSteps(source, environment(overrides),
        {markdown, issues, expandAliases:true, redact:redact && command !== 'check' && command !== 'lint'})
      if (exportBook && !snippet && source.length >= 32768 && Number.isInteger(doc.version))
        cache = {requests, version:doc.version, path, redact, overrides}
    }
    if (!requests.length && !issues?.length) throw new Error('Place the caret in an HTTP book or select a cURL command')
    if (command === 'navigate') {
      if (snippet) throw new Error('Navigation needs a request book')
      const choices = []
      for (let i=0; i<requests.length; i++) {
        if (i && i % 100 === 0) yield
        const r = requests[i]
        choices.push({title: r.method + '  ' + (r.name || r.title || 'Request ' + (i + 1)), data: {index: i}})
      }
      navigation = {requests, win, version: doc.version}
      scene = [{kind: 'picker', id: 'navigate-' + serial, at: {window: win}, mode: 'filter',
        placeholder: 'Find a request', choices}]
      return
    }
    let text
    if (command === 'lint') text = issues.length ? issues.join('\n') : requests.length + ' requests · no issues'
    else if (command === 'table') text = yield* markdownSteps(requests, {redact})
    else if (command === 'check') text = yield* reportSteps(requests, redact)
    else text = formats[command](requestAt(requests, selected ? 0 : from), {redact})
    output = {win, text, redact, label: labels[command], version:doc.version}
    preview(false)
  }
  function active(win, controlEditor) {
    const info = mardo.editorInfo({editor: doc.id})
    if (!info || info.capped || win !== info.window || (controlEditor && controlEditor !== doc.id)) return false
    if (info.focused !== false) return true
    // A click in the preview can give its web view keyboard focus. Only
    // accept a host-routed click for this editor in the still-key window.
    if (controlEditor !== doc.id) return false
    const window = mardo.windowInfo?.({window:win})
    return window?.focused === true && window.editors.includes(doc.id) &&
      !window.editors.some(editor => editor !== doc.id && mardo.editorInfo({editor})?.focused)
  }
  function advance() {
    const start = Date.now()
    const {steps, win, version} = job
    try {
      if (version !== doc.version || !active(win) || doc.selection().some((n,i)=>n !== job.range[i])) { reset(); return }
      let groups = 0
      do {
        if (steps.next().done) { job = null; return }
      } while (++groups < 16 && Date.now() - start < 3)
      scene = [{id: 'book-' + serial, kind: 'alarm', at: {scope: 'session'}, time: Date.now() + 1}]
    } catch (e) { error(win, e.message) }
  }
  return {
    on: {
      command({command, window, editor}) {
        if (editor && editor !== doc.id) return
        reset()
        const info = mardo.editorInfo({editor: doc.id})
        if (!info || info.capped || info.focused === false || window !== info.window) return
        job = {steps: convert(command, window, info.path || ''), win: window, version: doc.version, range:[...doc.selection()]}
        advance()
      },
      alarm({id}) { if (job && id === 'book-' + serial) advance() },
      pick({id, data, cancelled}) {
        if (!navigation || id !== 'navigate-' + serial) return
        const item = !cancelled && active(navigation.win) && navigation.version === doc.version && navigation.requests[data?.index]
        reset()
        if (item) doc.select({range: [item.start, item.start], align: 'center'})
      },
      async click({id, data, editor}) {
        if (!output || id !== 'preview-' + serial || data?.copy !== 'yes') return
        if (!active(output.win,editor)) return reset()
        if (doc.version !== output.version) return error(output.win,'Request changed. Preview it again before copying.')
        const current = output
        let success = false
        try { success = await mardo.clipboard({mode: 'write', text: current.text}) } catch { /* Host refusal. */ }
        if (current !== output) return
        if (!active(current.win,editor) || doc.version !== current.version) return reset()
        if (success) preview(true)
        else error(current.win, 'Clipboard unavailable or export exceeds 4 MiB')
      },
      change() { if (cache && doc.version !== cache.version) cache = null },
      settings() { cache = null; reset() },
      dismiss({id}) { if (scene[0] && id === scene[0].id) reset() }
    },
    onRender() { return scene },
    onUnload() { cache = null; reset() }
  }
}
