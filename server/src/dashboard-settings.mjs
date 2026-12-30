import { verifiedSelection } from './runtime/model-selection.mjs'
import { constants } from 'node:fs'
import { access, chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

import { TAKOError } from '../../mcp/src/errors.mjs'
import { isCodexModelSlug, isCodexReasoningLevel } from './scheduler/codex-model-selection.mjs'
import { DEFAULT_RESUME_TERMINAL } from './terminal-launcher.mjs'

function settingsError(code, message, details) {
  return new TAKOError(code, message, details)
}

async function readConfig(configPath, readFileImpl) {
  try {
    const config = JSON.parse(await readFileImpl(configPath, 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('object required')
    return config
  } catch (error) {
    throw settingsError('CONFIG_INVALID', `Unable to read TAKO settings at ${configPath}.`, {
      cause: error.message,
    })
  }
}

export function createDashboardSettings({
  configPath,
  terminalLauncher,
  registry,
  initialDefaults = {},
  relocateDefinitionsDirectory = null,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  renameImpl = rename,
  chmodImpl = chmod,
  rmImpl = rm,
  lstatImpl = lstat,
  realpathImpl = realpath,
  accessImpl = access,
} = {}) {
  if (typeof configPath !== 'string' || configPath.trim() === '') {
    throw new TypeError('configPath is required')
  }
  if (!terminalLauncher?.options) throw new TypeError('terminalLauncher.options is required')
  let defaults = initialDefaults
  let updateQueue = Promise.resolve()

  function configuredDefinitionsDirectory(config) {
    const value = config.schedule_definitions_dir ?? 'schedules'
    return isAbsolute(value) ? resolve(value) : resolve(dirname(configPath), value)
  }

  async function present(config, { relocation = null } = {}) {
    const terminalOptions = await terminalLauncher.options()
    const configured = typeof config.resume_terminal === 'string'
      ? config.resume_terminal
      : DEFAULT_RESUME_TERMINAL
    const selected = terminalOptions.some(({ id }) => id === configured)
      ? configured
      : DEFAULT_RESUME_TERMINAL
    return {
      settings: {
        resume_terminal: selected,
        ...(config.agent_defaults && { agent_defaults: config.agent_defaults }),
        ...(config.summary_model ? { summary_model: config.summary_model, summary_effort: config.summary_effort ?? null } : {}),
        schedule_definitions_dir: configuredDefinitionsDirectory(config),
      },
      terminal_options: terminalOptions,
      local_actions_supported: terminalLauncher.supported !== false,
      restart_required: false,
      ...(relocation ? { relocation } : {}),
    }
  }

  async function get() {
    return present(await readConfig(configPath, readFileImpl))
  }

  async function persist(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw settingsError('SETTINGS_INVALID', 'Settings payload must be an object.')
    }
    const allowed = new Set(['resume_terminal', 'schedule_definitions_dir', 'summary_model', 'summary_effort', 'agent_default'])
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) throw settingsError('SETTINGS_INVALID', `Unsupported settings field: ${key}.`)
    }
    if (Object.keys(input).length === 0) throw settingsError('SETTINGS_INVALID', 'Settings payload must not be empty.')
    const config = await readConfig(configPath, readFileImpl)
    const terminalOptions = await terminalLauncher.options()
    let terminal = config.resume_terminal ?? DEFAULT_RESUME_TERMINAL
    if (Object.hasOwn(input, 'resume_terminal')) {
      terminal = input.resume_terminal
      if (typeof terminal !== 'string' || terminal.trim() === '') {
        throw settingsError('TERMINAL_INVALID', 'resume_terminal must be a supported terminal ID.')
      }
      const option = terminalOptions.find(({ id }) => id === terminal)
      if (!option) throw settingsError('TERMINAL_INVALID', 'Selected terminal is not supported.', { terminal })
      if (!option.available) {
        throw settingsError('TERMINAL_UNAVAILABLE', `${option.label} is not installed or available.`, { terminal })
      }
    }
    let definitionsDir = configuredDefinitionsDirectory(config)
    if (Object.hasOwn(input, 'schedule_definitions_dir')) {
      const candidate = input.schedule_definitions_dir
      if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        throw settingsError('SCHEDULE_DEFINITIONS_DIR_INVALID', 'Definitions directory must be a safe local path.')
      }
      definitionsDir = isAbsolute(candidate) ? resolve(candidate) : resolve(dirname(configPath), candidate)
      if (dirname(definitionsDir) === definitionsDir) throw settingsError('SCHEDULE_DEFINITIONS_DIR_INVALID', 'Definitions directory must not be a filesystem root.')
      let metadata
      try {
        metadata = await lstatImpl(definitionsDir)
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new TypeError('directory required')
        definitionsDir = await realpathImpl(definitionsDir)
        await accessImpl(definitionsDir, constants.R_OK | constants.W_OK)
      } catch (error) {
        throw settingsError('SCHEDULE_DEFINITIONS_DIR_UNAVAILABLE', 'Definitions directory must exist and be readable and writable.', { cause: error.message })
      }
    }

    const changes = {}
    if ('agent_default' in input) {
      const { id, model, effort } = input.agent_default ?? {}
      if (typeof id !== 'string' || !registry.get(id).capabilities.modelSelection) {
        throw settingsError('SETTINGS_INVALID', '此客户端不支持设置模型。')
      }
      const next = { ...config.agent_defaults }
      if (model === null && effort === null) delete next[id]
      else {
        if (!verifiedSelection(await registry.models(id), model, effort)) {
          throw settingsError('SETTINGS_INVALID', '请选择当前客户端支持的模型和推理强度。')
        }
        next[id] = { model, effort }
      }
      changes.agent_defaults = next
    }
    if ('summary_model' in input || 'summary_effort' in input) {
      if (!isCodexModelSlug(input.summary_model)
        || (input.summary_effort !== null && !isCodexReasoningLevel(input.summary_effort))) {
        throw settingsError('SETTINGS_INVALID', '请选择有效的摘要模型和推理强度。')
      }
      if (input.summary_model === 'default' ? input.summary_effort !== null
        : !verifiedSelection(await registry.models('codex'), input.summary_model, input.summary_effort)) {
        throw settingsError('SETTINGS_INVALID', '请选择可用的 Codex 模型和推理强度。')
      }
      changes.summary_model = input.summary_model
      changes.summary_effort = input.summary_effort
    }
    const changedTerminal = config.resume_terminal !== terminal
    const changedDefinitions = configuredDefinitionsDirectory(config) !== definitionsDir
    const nextConfig = {
      ...config,
      ...changes,
      resume_terminal: terminal,
      ...(changedDefinitions ? { schedule_definitions_dir: definitionsDir } : {}),
    }
    async function persistConfig() {
      const temporaryPath = `${configPath}.${process.pid}.tmp`
      try {
        await writeFileImpl(temporaryPath, `${JSON.stringify(nextConfig, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await chmodImpl(temporaryPath, 0o600)
        await renameImpl(temporaryPath, configPath)
        if (changes.agent_defaults) defaults = changes.agent_defaults
      } catch (error) {
        await rmImpl(temporaryPath, { force: true }).catch(() => undefined)
        throw settingsError('SETTINGS_WRITE_FAILED', 'Unable to save TAKO settings.', {
          cause: error.message,
        })
      }
    }
    let relocation = null
    if (changedDefinitions) {
      if (typeof relocateDefinitionsDirectory !== 'function') {
        throw settingsError('SCHEDULE_RELOCATION_UNAVAILABLE', 'The running Scheduler cannot relocate its definitions directory.')
      }
      relocation = await relocateDefinitionsDirectory({ directory: definitionsDir, persist: persistConfig })
    } else if (changedTerminal || Object.keys(changes).length) {
      await persistConfig()
    }
    return present(nextConfig, { relocation })
  }

  function update(input) {
    const operation = updateQueue.then(() => persist(input))
    updateQueue = operation.catch(() => undefined)
    return operation
  }

  return { get, update, defaultFor: id => defaults[id] }
}
