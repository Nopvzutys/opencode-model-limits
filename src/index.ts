// Discover model metadata from each provider's own GET {baseURL}/models
// and fill in the fields OpenCode's `discovery: { format: "openai" }`
// leaves at their defaults (it only reads model IDs).
//
// Filled fields: limit.context / limit.input / limit.output (vLLM
// `max_model_len`, `context_length`, `max_input_tokens`,
// `top_provider.max_completion_tokens`, ...), display name,
// capabilities (tools, input/output modalities), and cost (OpenRouter
// `pricing`, USD per token -> USD per million). Only explicit server
// values are used: a missing field is treated as "unknown", never as
// "unsupported".
//
// A value is only replaced when it is still the OpenCode default
// (200000 / 32000, name == id, default capabilities, empty cost), so a
// value set explicitly in opencode.json(c) or from the models.dev
// catalog always wins. A failed or slow fetch leaves defaults in
// place; nothing here blocks startup for long.

import { Plugin } from "@opencode/plugin"

const DEFAULT_CONTEXT = 200000
const DEFAULT_OUTPUT = 32000
const FETCH_TIMEOUT_MS = 5000
const REFRESH_INTERVAL_MS = 10 * 60 * 1000

interface DiscoveredCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

interface Discovered {
  context?: number
  input?: number
  output?: number
  name?: string
  tools?: boolean
  inputModalities?: string[]
  outputModalities?: string[]
  cost?: DiscoveredCost
}

interface Endpoint {
  baseURL: string
  apiKey?: string
  modelIDs: string[]
}

function asPositiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return parsed > 0 ? parsed : undefined
  }
  return undefined
}

// Non-negative money amount (0 = free). Strings may be decimal ("0.00003"
// from OpenRouter pricing); -1 is a sentinel for "no fixed price" and is
// rejected, as are negatives.
function asNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  if (typeof value === "string" && /^\d*\.?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asPositiveNumber(value)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function nested(entry: any, ...path: string[]): any {
  let current = entry
  for (const key of path) {
    if (!current || typeof current !== "object") return undefined
    current = current[key]
  }
  return current
}

function contextFrom(entry: any): number | undefined {
  // A loaded instance's context beats the model's training maximum:
  // the loaded window is what the server will actually serve.
  const loadedInstance = Array.isArray(entry?.loaded_instances)
    ? entry.loaded_instances.find((instance: any) => asPositiveNumber(instance?.config?.context_length) !== undefined)
    : undefined
  return firstNumber(
    entry?.loaded_context_length,
    loadedInstance?.config?.context_length,
    entry?.context_length,
    entry?.contextLength,
    entry?.context_window,
    entry?.contextWindow,
    nested(entry, "top_provider", "context_length"),
    entry?.max_model_len,
    entry?.maxModelLen,
    entry?.max_context_length,
    entry?.maxContextLength,
    nested(entry, "meta", "n_ctx"),
    nested(entry, "meta", "n_ctx_train"),
    nested(entry, "metadata", "context_length"),
    nested(entry, "metadata", "context_window"),
    nested(entry, "metadata", "max_model_len"),
    nested(entry, "metadata", "max_context_length"),
  )
}

function inputFrom(entry: any): number | undefined {
  return firstNumber(
    entry?.max_input_tokens,
    entry?.maxInputTokens,
    nested(entry, "model_info", "max_input_tokens"),
    nested(entry, "metadata", "max_input_tokens"),
    entry?.input_context_window,
    nested(entry, "metadata", "input_context_window"),
  )
}

function outputFrom(entry: any): number | undefined {
  return firstNumber(
    entry?.max_output_tokens,
    entry?.maxOutputTokens,
    entry?.max_output,
    entry?.maxOutput,
    nested(entry, "top_provider", "max_completion_tokens"),
    entry?.max_completion_tokens,
    entry?.maxCompletionTokens,
    entry?.max_tokens,
    entry?.maxTokens,
    nested(entry, "metadata", "max_output_tokens"),
    nested(entry, "metadata", "max_completion_tokens"),
    nested(entry, "metadata", "max_output"),
    nested(entry, "model_info", "max_output_tokens"),
  )
}

function nameFrom(entry: any): string | undefined {
  for (const value of [entry?.name, entry?.display_name, entry?.displayName]) {
    if (typeof value === "string" && value.trim() && value.trim() !== entry?.id) return value.trim()
  }
  return undefined
}

function booleanFrom(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value
  }
  return undefined
}

// capabilities may be an object ({vision, trained_for_tool_use, ...})
// or an array of capability tokens (["tool_use", "vision"]).
function capabilityBoolean(entry: any, key: string): boolean | undefined {
  const capabilities = entry?.capabilities
  if (Array.isArray(capabilities)) return capabilities.includes(key) ? true : undefined
  if (capabilities && typeof capabilities === "object") return booleanFrom(capabilities[key])
  return undefined
}

function toolsFrom(entry: any): boolean | undefined {
  const explicit = booleanFrom(
    entry?.supports_tools,
    nested(entry, "model_info", "supports_function_calling"),
    capabilityBoolean(entry, "trained_for_tool_use"),
    capabilityBoolean(entry, "tool_use"),
    capabilityBoolean(entry, "tools"),
    entry?.tool_call,
    entry?.tool_calling,
  )
  if (explicit !== undefined) return explicit
  // An explicit supported_parameters list (OpenRouter) states what the
  // API accepts; tools/tool_choice in it means tool calling works.
  if (Array.isArray(entry?.supported_parameters)) {
    return entry.supported_parameters.includes("tools") || entry.supported_parameters.includes("tool_choice")
  }
  return undefined
}

function modality(value: string): string {
  const trimmed = value.trim().toLowerCase()
  if (trimmed === "application/pdf") return "pdf"
  const kind = trimmed.split("/")[0]
  return kind === "text" || kind === "image" || kind === "audio" || kind === "video" ? kind : trimmed
}

function modalitiesFrom(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue
    seen.add(modality(value))
  }
  return seen.size > 0 ? [...seen] : undefined
}

function inputModalitiesFrom(entry: any): string[] | undefined {
  const listed = modalitiesFrom(
    nested(entry, "architecture", "input_modalities") ?? entry?.input_modalities ?? nested(entry, "modalities", "input") ?? nested(entry, "metadata", "input_modalities"),
  )
  if (listed) return listed
  // Explicit vision flags imply image input alongside the default text.
  if (entry?.model_type === "vlm" || entry?.type === "vlm") {
    return ["text", "image"]
  }
  if (capabilityBoolean(entry, "vision") === true || nested(entry, "model_info", "supports_vision") === true) {
    return ["text", "image"]
  }
  return undefined
}

function outputModalitiesFrom(entry: any): string[] | undefined {
  return modalitiesFrom(
    nested(entry, "architecture", "output_modalities") ?? entry?.output_modalities ?? nested(entry, "modalities", "output") ?? nested(entry, "metadata", "output_modalities"),
  )
}

function costFrom(entry: any): DiscoveredCost | undefined {
  const pricing = entry?.pricing
  if (!pricing || typeof pricing !== "object") return undefined
  const input = asNonNegativeNumber(pricing.prompt ?? pricing.input)
  const output = asNonNegativeNumber(pricing.completion ?? pricing.output)
  if (input === undefined || output === undefined) return undefined
  // pricing is USD per token; OpenCode cost is USD per million tokens.
  return {
    input: input * 1_000_000,
    output: output * 1_000_000,
    cacheRead: (asNonNegativeNumber(pricing.input_cache_read ?? pricing.cache_read ?? pricing.cacheRead) ?? 0) * 1_000_000,
    cacheWrite: (asNonNegativeNumber(pricing.input_cache_write ?? pricing.cache_write ?? pricing.cacheWrite) ?? 0) * 1_000_000,
  }
}

export function extractDiscovered(entry: any): Discovered {
  if (!entry || typeof entry !== "object") return {}
  const input = inputFrom(entry)
  const context = contextFrom(entry) ?? input
  return {
    context,
    input,
    output: outputFrom(entry),
    name: nameFrom(entry),
    tools: toolsFrom(entry),
    inputModalities: inputModalitiesFrom(entry),
    outputModalities: outputModalitiesFrom(entry),
    cost: costFrom(entry),
  }
}

export function extractLimits(entry: any): Pick<Discovered, "context" | "input" | "output"> {
  const found = extractDiscovered(entry)
  return { context: found.context, input: found.input, output: found.output }
}

export function parseModelsResponse(body: any): Map<string, Discovered> {
  const found = new Map<string, Discovered>()
  const list = Array.isArray(body) ? body : body?.data
  if (!Array.isArray(list)) return found
  for (const entry of list) {
    if (!entry || typeof entry.id !== "string") continue
    const discovered = extractDiscovered(entry)
    if (Object.values(discovered).some((value) => value !== undefined)) found.set(entry.id, discovered)
  }
  return found
}

function modelsUrl(baseURL: string): string {
  return `${baseURL.replace(/\/+$/, "")}/models`
}

async function fetchEndpoint(endpoint: Pick<Endpoint, "baseURL" | "apiKey">): Promise<Map<string, Discovered>> {
  const headers: Record<string, string> = {}
  if (endpoint.apiKey && !endpoint.apiKey.startsWith("{")) headers.Authorization = `Bearer ${endpoint.apiKey}`
  const response = await fetch(modelsUrl(endpoint.baseURL), {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`${endpoint.baseURL}: HTTP ${response.status}`)
  return parseModelsResponse(await response.json())
}

function addEndpoint(endpoints: Map<string, Endpoint>, providerID: string, modelID: string, baseURL: unknown, apiKey: unknown) {
  if (typeof baseURL !== "string" || !baseURL) return
  const key = `${providerID}\0${baseURL}`
  let endpoint = endpoints.get(key)
  if (!endpoint) {
    endpoint = { baseURL, apiKey: typeof apiKey === "string" ? apiKey : undefined, modelIDs: [] }
    endpoints.set(key, endpoint)
  }
  if (!endpoint.modelIDs.includes(modelID)) endpoint.modelIDs.push(modelID)
  if (!endpoint.apiKey && typeof apiKey === "string") endpoint.apiKey = apiKey
}

// Collect {providerID, modelID, baseURL, apiKey} for openai-compatible
// providers from the provider and model registries (either may work at
// setup time; both are consulted and de-duplicated).
async function collectEndpoints(ctx: any): Promise<Array<Endpoint & { providerID: string }>> {
  const endpoints = new Map<string, Endpoint>()
  const note = (providerID: string, modelID: string, settings: any) => {
    if (!providerID || !modelID || providerID === "opencode") return
    const pkg: string | undefined = settings?.package ?? settings?.npm
    if (pkg && !pkg.includes("openai-compatible")) return
    addEndpoint(endpoints, providerID, modelID, settings?.baseURL, settings?.apiKey)
  }
  try {
    const providers = await ctx.provider.list()
    const records = Array.isArray(providers) ? providers : (providers?.data ?? [])
    for (const record of records) {
      const info = record?.provider ?? record
      const models = record?.models
      const modelList: Array<{ id: string; settings?: any }> = models instanceof Map
        ? [...models.values()]
        : Array.isArray(models) ? models : []
      for (const model of modelList) {
        note(info?.id, model.id, { ...(info?.settings ?? {}), ...(model.settings ?? {}) })
      }
    }
  } catch {
    // Provider registry unavailable at setup; fall back to the model list.
  }
  try {
    const models = await ctx.model.list()
    const list = Array.isArray(models) ? models : (models?.data ?? [])
    for (const model of list) {
      note(model.providerID, model.id, model.settings)
    }
  } catch {
    // No model list yet; there is nothing to discover metadata for.
  }
  return [...endpoints.entries()].map(([key, endpoint]) => ({ ...endpoint, providerID: key.split("\0")[0] }))
}

async function discover(ctx: any): Promise<Map<string, Discovered>> {
  const found = new Map<string, Discovered>()
  const endpoints = await collectEndpoints(ctx)
  await Promise.allSettled(
    endpoints.map(async ({ providerID, modelIDs, ...endpoint }) => {
      try {
        for (const [modelID, discovered] of await fetchEndpoint(endpoint)) {
          // Only trust entries for models this provider actually lists.
          if (modelIDs.length && !modelIDs.includes(modelID)) continue
          found.set(`${providerID}/${modelID}`, discovered)
        }
      } catch (error) {
        console.warn(`[model-limits] ${endpoint.baseURL}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }),
  )
  return found
}

function isDefault(value: number | undefined, fallback: number): boolean {
  return value === undefined || value === fallback
}

function isDefaultModalities(values: unknown, fallback: string[]): boolean {
  return Array.isArray(values) && values.length === fallback.length && values.every((value, index) => value === fallback[index])
}

export function applyDiscovered(editor: any, discovered: Map<string, Discovered>): number {
  let applied = 0
  for (const model of editor.list()) {
    const found = discovered.get(`${model.providerID}/${model.id}`)
    if (!found) continue
    const before = JSON.stringify({
      limit: model.limit,
      name: model.name,
      capabilities: model.capabilities,
      cost: model.cost,
    })
    editor.update(model.providerID, model.id, (entry: any) => {
      const limit = { ...(entry.limit ?? {}) }
      if (found.context !== undefined && isDefault(limit.context, DEFAULT_CONTEXT)) limit.context = found.context
      if (found.input !== undefined && limit.input === undefined) limit.input = found.input
      if (found.output !== undefined && isDefault(limit.output, DEFAULT_OUTPUT)) limit.output = found.output
      entry.limit = limit
      if (found.name !== undefined && entry.name === entry.id) entry.name = found.name
      if (entry.capabilities && typeof entry.capabilities === "object") {
        const capabilities = { ...entry.capabilities }
        // Only ever clear tools, and only from the default true: an
        // explicit false (config or catalog) is left alone.
        if (found.tools === false && capabilities.tools !== false) capabilities.tools = false
        if (found.inputModalities && isDefaultModalities(capabilities.input, ["text"])) capabilities.input = found.inputModalities
        if (found.outputModalities && isDefaultModalities(capabilities.output, ["text"])) capabilities.output = found.outputModalities
        entry.capabilities = capabilities
      }
      if (found.cost && (!Array.isArray(entry.cost) || entry.cost.length === 0)) {
        entry.cost = [
          {
            input: found.cost.input,
            output: found.cost.output,
            cache: { read: found.cost.cacheRead, write: found.cost.cacheWrite },
          },
        ]
      }
    })
    const afterEntry = editor.get(model.providerID, model.id)
    const after = afterEntry
      ? JSON.stringify({
          limit: afterEntry.limit,
          name: afterEntry.name,
          capabilities: afterEntry.capabilities,
          cost: afterEntry.cost,
        })
      : undefined
    if (after !== before) applied++
  }
  return applied
}

const plugin = Plugin.define({
  id: "model-limits",
  async setup(ctx: any) {
    // Register the transform first, then discover in the background:
    // plugins are set up before the provider/model catalog is loaded, so
    // ctx.model.list() is empty at setup time. Once metadata is found,
    // ctx.model.reload() re-runs the transforms with it populated.
    let discovered = new Map<string, Discovered>()
    await ctx.model.transform((editor: any) => applyDiscovered(editor, discovered))
    const initialDiscover = async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const found = await discover(ctx)
        if (found.size > 0) {
          discovered = found
          console.log(`[model-limits] discovered metadata for ${found.size} model(s)`)
          await ctx.model.reload()
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    }
    void initialDiscover().catch(() => undefined)

    const refresh = async () => {
      const next = await discover(ctx)
      if (next.size === 0) return
      discovered = next
      await ctx.model.reload()
    }
    const timer = setInterval(() => void refresh().catch(() => undefined), REFRESH_INTERVAL_MS)
    if (typeof (timer as any)?.unref === "function") (timer as any).unref()
    const refreshCleanup = () => clearInterval(timer)

    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "model-limits",
        description: "Re-read model metadata (limits, name, capabilities, cost) from each provider's /models and report it",
        execute: async () => {
          const previous = discovered
          discovered = await discover(ctx)
          await ctx.model.reload()
          const rows = [...discovered.entries()].map(([key, found]) => {
            const parts = [
              `context ${found.context ?? "?"}`,
              `input ${found.input ?? "?"}`,
              `output ${found.output ?? "?"}`,
            ]
            if (found.name !== undefined) parts.push(`name "${found.name}"`)
            if (found.tools !== undefined) parts.push(`tools ${found.tools}`)
            if (found.inputModalities) parts.push(`in ${found.inputModalities.join("+")}`)
            if (found.outputModalities) parts.push(`out ${found.outputModalities.join("+")}`)
            if (found.cost) parts.push(`$${found.cost.input}/${found.cost.output} per M`)
            return `${key} -> ${parts.join(" / ")}`
          })
          throw new Error(
            [
              `Discovered metadata for ${discovered.size} model(s) (${previous.size} before).`,
              rows.join("\n") || "No advertised metadata found.",
            ].join("\n"),
          )
        },
      })
    })

    return refreshCleanup
  },
})

export { DEFAULT_CONTEXT, DEFAULT_OUTPUT }
export default plugin
