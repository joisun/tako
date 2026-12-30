import { runtimeError } from './runtime-errors.mjs'

const SAFE_RUNTIME_ID = /^[a-z][a-z0-9-]*$/
const DEFAULT_TTL_MS = 300_000

// A closed shared connection prevents execution. A catalog-only failure
// can still leave the client's native default usable.
export function catalogState(catalog) {
  return catalog.error_code === 'RUNTIME_PROTOCOL_CLOSED' ? 'unavailable' : 'ready'
}

export function createRuntimeAgentRegistry({
  definitions = [],
  resolver,
  clock = Date.now,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  if (!resolver || typeof resolver.resolve !== 'function') {
    throw new TypeError('createRuntimeAgentRegistry requires a resolver')
  }

  const orderedDefinitions = definitions.map(copyAndFreezeDefinition)
  const definitionsById = new Map()
  for (const definition of orderedDefinitions) {
    if (!SAFE_RUNTIME_ID.test(definition.id)) {
      throw new TypeError(`Unsafe runtime ID: ${definition.id}`)
    }
    if (definitionsById.has(definition.id)) {
      throw new TypeError(`Duplicate runtime ID: ${definition.id}`)
    }
    definitionsById.set(definition.id, definition)
  }

  const resolutionCache = new Map()
  const catalogs = new Map()

  function catalogFor(definition, launch) {
    const id = definition.id
    const cached = catalogs.get(id)
    if (cached?.launch === launch) return cached.promise
    const promise = discoverModels(definition, launch).then(result => {
      if (result.source !== 'live' && catalogs.get(id)?.promise === promise) catalogs.delete(id)
      return { ...result, models: result.source === 'live' ? result.models.filter(model => model.id !== 'default') : [] }
    })
    catalogs.set(id, { launch, promise })
    return promise
  }

  function get(id) {
    const definition = definitionsById.get(id)
    if (!definition) {
      throw runtimeError('RUNTIME_NOT_FOUND', `Unknown runtime: ${id}`, {
        runtime_id: id,
      })
    }
    return definition
  }

  async function resolve(id, { refresh = false } = {}) {
    const definition = get(id)
    if (refresh) resolutionCache.delete(id)

    const now = readClock(clock)
    const cached = resolutionCache.get(id)
    if (cached && cached.expiresAt > now) return cached.promise

    catalogs.delete(id)
    const promise = Promise.resolve()
      .then(() => resolver.resolve(definition))
      .catch((error) => {
        if (resolutionCache.get(id)?.promise === promise) resolutionCache.delete(id)
        throw error
      })
    resolutionCache.set(id, { promise, expiresAt: now + ttlMs })
    return promise
  }

  async function statusFor(definition, includeModels) {
    try {
      const launch = await resolve(definition.id)
      const catalog = await catalogFor(definition, launch)
      return runtimeStatus(definition, {
        state: catalogState(catalog),
        launch,
        modelsSource: catalog.source,
        errorCode: catalog.error_code ?? null,
        installation: 'installed',
        models: includeModels ? catalog.models : undefined,
      })
    } catch (error) {
      return runtimeStatus(definition, {
        state: 'unavailable',
        installation: error.details?.installation ?? 'unavailable',
        models: includeModels ? [] : undefined,
        launch: null,
        modelsSource: modelCapabilitySource(definition),
        errorCode: error?.code ?? 'RUNTIME_PROBE_FAILED',
      })
    }
  }

  async function list({ all = false } = {}) {
    const visible = orderedDefinitions.filter(item => all || item.capabilities?.scheduledExecution !== false)
    return Promise.all(visible.map(item => statusFor(item, all)))
  }

  async function models(id, { refresh = false } = {}) {
    const definition = get(id)
    try {
      const launch = await resolve(id, { refresh })
      return catalogFor(definition, launch)
    } catch (error) {
      return {
        source: modelCapabilitySource(definition),
        models: [],
        error_code: error?.code ?? 'MODEL_PROBE_FAILED',
      }
    }
  }

  function refresh(id = undefined) {
    if (id === undefined) {
      catalogs.clear()
      resolutionCache.clear()
      return
    }
    get(id)
    catalogs.delete(id)
    resolutionCache.delete(id)
  }

  function supporting(capability) {
    return orderedDefinitions.filter(item => item.capabilities?.[capability]).map(item => item.id)
  }

  return Object.freeze({ list, get, resolve, models, refresh, supporting })
}

async function discoverModels(definition, launch) {
  if (typeof definition.fetchModels !== 'function') {
    return {
      source: modelCapabilitySource(definition),
      models: definition.fallbackModels ?? [],
    }
  }

  try {
    const discovered = await definition.fetchModels({ launch })
    if (Array.isArray(discovered)) return { source: 'live', models: discovered }
    if (discovered && typeof discovered === 'object' && Array.isArray(discovered.models)) {
      return discovered
    }
    throw runtimeError('MODEL_PROBE_FAILED', 'Runtime returned an invalid model catalog')
  } catch (error) {
    return {
      source: modelCapabilitySource(definition),
      models: definition.fallbackModels ?? [],
      error_code: error?.code ?? 'MODEL_PROBE_FAILED',
    }
  }
}

function modelCapabilitySource(definition) {
  if (definition.fallbackModels?.length) return 'fallback'
  if (definition.capabilities?.modelSelection === false
    || definition.capabilities?.models === false) return 'not_supported'
  return 'unavailable'
}

function runtimeStatus(definition, { state, launch, modelsSource, errorCode, installation, models }) {
  return Object.freeze({
    id: definition.id,
    display_name: definition.displayName,
    state,
    launch,
    capabilities: definition.capabilities ?? Object.freeze({}),
    installation, models,
    models_source: modelsSource,
    error_code: errorCode,
  })
}

function readClock(clock) {
  if (typeof clock === 'function') return clock()
  if (typeof clock?.now === 'function') return clock.now()
  throw new TypeError('clock must be a function or expose now()')
}

function copyAndFreezeDefinition(value) {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Runtime definition must be an object')
  }
  return deepFreeze(copyValue(value))
}

function copyValue(value) {
  if (Array.isArray(value)) return value.map(copyValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [key, copyValue(nested)]),
  )
}

function deepFreeze(value) {
  Object.freeze(value)
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object' && !Object.isFrozen(nested)) {
      deepFreeze(nested)
    }
  }
  return value
}
