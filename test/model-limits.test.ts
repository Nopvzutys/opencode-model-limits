import { test } from "node:test"
import assert from "node:assert/strict"
import {
  extractDiscovered,
  extractLimits,
  parseModelsResponse,
  applyDiscovered,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
} from "../src/index.ts"

test("context: loaded instance beats the training maximum", () => {
  const found = extractDiscovered({
    id: "m",
    context_length: 131072,
    loaded_instances: [{ config: { context_length: 32768 } }],
    max_model_len: 131072,
  })
  assert.equal(found.context, 32768)
})

test("context: falls back through common field spellings", () => {
  assert.equal(extractDiscovered({ id: "m", max_model_len: 4096 }).context, 4096)
  assert.equal(extractDiscovered({ id: "m", top_provider: { context_length: 8192 } }).context, 8192)
  assert.equal(extractDiscovered({ id: "m", meta: { n_ctx: 2048 } }).context, 2048)
})

test("context: falls back to input when no context field exists", () => {
  assert.equal(extractDiscovered({ id: "m", max_input_tokens: 16384 }).context, 16384)
  assert.deepEqual(extractLimits({ id: "m", max_input_tokens: 16384 }), {
    context: 16384,
    input: 16384,
    output: undefined,
  })
})

test("input/output: explicit fields and top_provider completion tokens", () => {
  const found = extractDiscovered({
    id: "m",
    max_input_tokens: 1000,
    top_provider: { max_completion_tokens: 2000 },
  })
  assert.equal(found.input, 1000)
  assert.equal(found.output, 2000)
})

test("numbers: non-positive and non-numeric values are ignored", () => {
  assert.equal(extractDiscovered({ id: "m", context_length: -1 }).context, undefined)
  assert.equal(extractDiscovered({ id: "m", context_length: "abc" }).context, undefined)
  assert.equal(extractDiscovered({ id: "m", context_length: "65536" }).context, 65536)
})

test("name: used only when it differs from the model id", () => {
  assert.equal(extractDiscovered({ id: "m", display_name: "Nice Name" }).name, "Nice Name")
  assert.equal(extractDiscovered({ id: "m", name: "m" }).name, undefined)
  assert.equal(extractDiscovered({ id: "m" }).name, undefined)
})

test("tools: explicit flags and supported_parameters", () => {
  assert.equal(extractDiscovered({ id: "m", supports_tools: false }).tools, false)
  assert.equal(extractDiscovered({ id: "m", supported_parameters: ["tools", "temperature"] }).tools, true)
  assert.equal(extractDiscovered({ id: "m", supported_parameters: ["temperature"] }).tools, false)
  assert.equal(extractDiscovered({ id: "m", capabilities: ["tool_use"] }).tools, true)
  // Absence is unknown, not "unsupported".
  assert.equal(extractDiscovered({ id: "m", capabilities: ["vision"] }).tools, undefined)
})

test("modalities: architecture lists, vlm, and vision flags", () => {
  const found = extractDiscovered({
    id: "m",
    architecture: {
      input_modalities: ["text", "image", "application/pdf"],
      output_modalities: ["text"],
    },
  })
  assert.deepEqual(found.inputModalities, ["text", "image", "pdf"])
  assert.deepEqual(found.outputModalities, ["text"])
  assert.deepEqual(extractDiscovered({ id: "m", model_type: "vlm" }).inputModalities, ["text", "image"])
  assert.deepEqual(
    extractDiscovered({ id: "m", model_info: { supports_vision: true } }).inputModalities,
    ["text", "image"],
  )
})

test("cost: OpenRouter per-token pricing becomes per-million, with cache rates", () => {
  const found = extractDiscovered({
    id: "m",
    pricing: { prompt: "0.00003", completion: "0.00012", input_cache_read: "0.000003" },
  })
  assert.deepEqual(found.cost, { input: 30, output: 120, cacheRead: 3, cacheWrite: 0 })
})

test("cost: missing either side or a -1 sentinel means unknown", () => {
  assert.equal(extractDiscovered({ id: "m", pricing: { prompt: "0.00003" } }).cost, undefined)
  assert.equal(extractDiscovered({ id: "m", pricing: { prompt: -1, completion: "0.1" } }).cost, undefined)
  assert.equal(extractDiscovered({ id: "m", pricing: { prompt: 0, completion: 0 } }).cost?.input, 0)
})

test("parseModelsResponse: array and {data} shapes, skipping empty entries", () => {
  const fromArray = parseModelsResponse([
    { id: "a", context_length: 111 },
    { id: "b" },
    { id: 42, context_length: 222 },
    null,
  ])
  assert.deepEqual([...fromArray.keys()], ["a"])
  assert.equal(fromArray.get("a")?.context, 111)

  const fromData = parseModelsResponse({ data: [{ id: "x", max_model_len: 333 }] })
  assert.equal(fromData.get("x")?.context, 333)
  assert.equal(parseModelsResponse({}).size, 0)
})

function makeEditor(models: any[]) {
  return {
    list: () => models,
    get: (providerID: string, modelID: string) =>
      models.find((model) => model.providerID === providerID && model.id === modelID),
    update: (_providerID: string, _modelID: string, fn: (entry: any) => void) => {
      const entry = models.find(
        (model) => model.providerID === _providerID && model.id === _modelID,
      )
      if (entry) fn(entry)
    },
  }
}

function defaultModel(overrides: Record<string, unknown> = {}): any {
  return {
    providerID: "p",
    id: "m",
    limit: { context: DEFAULT_CONTEXT, output: DEFAULT_OUTPUT },
    name: "m",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    ...overrides,
  }
}

test("applyDiscovered: fills defaults and leaves explicit values alone", () => {
  const models = [
    defaultModel(),
    defaultModel({
      id: "explicit",
      limit: { context: 123456, output: 999 },
      name: "My Explicit",
      capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
      cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
    }),
  ]
  const discovered = new Map([
    ["p/m", { context: 8192, output: 1024, name: "Pretty", tools: false, inputModalities: ["text", "image"], cost: { input: 5, output: 10, cacheRead: 1, cacheWrite: 2 } }],
    ["p/explicit", { context: 8192, output: 1024, name: "Pretty", tools: true, inputModalities: ["text", "image"], cost: { input: 5, output: 10, cacheRead: 1, cacheWrite: 2 } }],
  ])
  assert.equal(applyDiscovered(makeEditor(models), discovered), 1)

  const [filled, explicit] = models
  assert.equal(filled.limit.context, 8192)
  assert.equal(filled.limit.output, 1024)
  assert.equal(filled.name, "Pretty")
  assert.equal(filled.capabilities.tools, false)
  assert.deepEqual(filled.capabilities.input, ["text", "image"])
  assert.deepEqual(filled.cost, [{ input: 5, output: 10, cache: { read: 1, write: 2 } }])

  assert.equal(explicit.limit.context, 123456)
  assert.equal(explicit.limit.output, 999)
  assert.equal(explicit.name, "My Explicit")
  assert.equal(explicit.capabilities.tools, false)
  assert.deepEqual(explicit.capabilities.input, ["text", "image"])
  assert.equal(explicit.cost.length, 1)
  assert.equal(explicit.cost[0].input, 1)
})
