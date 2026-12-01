/**
 * Offline harness for the client bundle.
 *
 * The browser module system loads one file per package and hands its factory a
 * `require` over the host module table, so the only way to exercise the pure
 * layers without a browser is to evaluate `client.js` against a small stub of
 * that contract. Everything below is deliberately dumb: no DOM, no React
 * rendering, no network — just enough surface for the module to evaluate and
 * expose its `__internals` test face.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

/** A localStorage stand-in with the same synchronous surface. */
function createStorage(initial) {
  const map = new Map(Object.entries(initial === undefined ? {} : initial))
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    clear() {
      map.clear()
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null
    },
    get length() {
      return map.size
    },
  }
}

/** The React surface the module touches at evaluation time. */
function createReact() {
  class Component {
    constructor(props) {
      this.props = props === undefined ? {} : props
    }
  }
  return {
    createElement(type, props, ...children) {
      return { type, props: props === undefined ? {} : props, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useCallback(callback) {
      return callback
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      return getSnapshot()
    },
    Component,
  }
}

/** `@deepseek-ai/cordis` only needs a Service base at evaluation time. */
function createCordis() {
  return {
    Service: class Service {
      constructor(ctx, name) {
        this.ctx = ctx
        this.name = name
      }
    },
  }
}

/**
 * Load the bundle.
 * @param options.storage - initial localStorage entries.
 * @param options.boot - `window.__DSH_BOOT__` value.
 * @param options.fetch - fetch implementation used by the holiday refresh.
 * @returns the plugin, its `__internals`, and the stubs used to build it.
 */
export function loadPlugin(options = {}) {
  const localStorage = createStorage(options.storage)
  const listeners = new Map()
  const documentStub = {
    visibilityState: options.visibilityState ?? 'visible',
    addEventListener(type, listener) {
      listeners.set('document:' + type, listener)
    },
    removeEventListener(type) {
      listeners.delete('document:' + type)
    },
  }
  let fetchImpl = options.fetch ?? (async () => ({ ok: false, json: async () => null }))
  let registration = null
  const windowStub = {
    localStorage,
    document: documentStub,
    addEventListener(type, listener) {
      listeners.set('window:' + type, listener)
    },
    removeEventListener(type) {
      listeners.delete('window:' + type)
    },
    __ModuleLoader__: {
      load(definition) {
        registration = definition
      },
    },
  }
  const sandbox = {
    window: windowStub,
    document: documentStub,
    __DSH_BOOT__: options.boot,
    console: { log() {}, debug() {}, warn() {}, error() {} },
    fetch: (...args) => fetchImpl(...args),
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  sandbox.globalThis = sandbox
  // Evaluate the bundle in this realm with the browser globals shadowed as
  // parameters: values the module produces are ordinary objects here, so
  // assertions and JSON comparisons need no cross-realm conversion.
  const evaluate = new Function(
    'window',
    'document',
    'fetch',
    'console',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'AbortController',
    'globalThis',
    SOURCE,
  )
  evaluate(
    windowStub,
    documentStub,
    (...args) => fetchImpl(...args),
    sandbox.console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    sandbox,
  )

  if (registration === null) throw new Error('client.js did not register a module')
  const require = (id) => {
    if (id === 'react') return createReact()
    if (id === '@deepseek-ai/cordis') return createCordis()
    throw new Error('unstubbed module request: ' + id)
  }
  const plugin = registration.factory(require)
  const internals = plugin.__internals
  if (internals === undefined) throw new Error('client.js did not expose __internals')

  return {
    id: registration.id,
    plugin,
    internals,
    window: windowStub,
    document: documentStub,
    localStorage,
    listeners,
    setFetch(next) {
      fetchImpl = next
    },
    readStorage(key) {
      const raw = localStorage.getItem(key)
      return raw === null ? null : JSON.parse(raw)
    },
  }
}