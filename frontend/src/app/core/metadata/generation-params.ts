/**
 * Pulls the generation settings out of an image's embedded metadata.
 *
 * Two formats are understood:
 *
 *  - Automatic1111 (and Forge, SD.Next, ...): one flat text block in the PNG tEXt chunk
 *    "parameters", or the JPEG EXIF UserComment. Labelled fields, easy to read.
 *  - ComfyUI: the PNG tEXt chunk "prompt" holds the executed node graph as JSON. Nothing
 *    is labelled; positive and negative are only told apart by which sampler input they
 *    are wired into, so the graph has to be walked.
 *
 * Kept free of Angular so it can be tested on its own.
 */

export type MetadataSource = 'a1111' | 'comfyui';

export interface GenerationParams {
  source: MetadataSource;
  positivePrompt: string;
  negativePrompt: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  /** A string on purpose: ComfyUI seeds go up to 2^64, past what a JS number holds exactly. */
  seed?: string;
  modelName?: string;
}

/** Returns null when the image carries no settings this module recognises. */
export function extractGenerationParams(
  metadata: Record<string, unknown> | null | undefined
): GenerationParams | null {
  if (!metadata) return null;

  // A file can carry both when a ComfyUI workflow also saves A1111-style metadata; the
  // flat block is the more reliable of the two, so it wins.
  const flat = metadata['parameters'] ?? metadata['UserComment'];
  if (typeof flat === 'string' && flat.trim()) return parseA1111Parameters(flat);

  const graph = metadata['prompt'];
  if (graph !== undefined && graph !== null) return parseComfyUiPrompt(graph);

  return null;
}

// ---------------------------------------------------------------------------------------
// Automatic1111
// ---------------------------------------------------------------------------------------

/**
 * Layout written by A1111:
 *
 *     <positive prompt, may span lines>
 *     Negative prompt: <negative prompt, may span lines>
 *     Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 7, Seed: 123, ...
 */
export function parseA1111Parameters(text: string): GenerationParams {
  const normalised = text.replace(/\r\n?/g, '\n').trim();

  // The settings are the last line that starts with "Steps:". Searching for "Steps:"
  // anywhere would cut the prompt short if the prompt itself contained that word.
  const lastLine = normalised.lastIndexOf('\nSteps:');
  const settingsStart =
    lastLine >= 0 ? lastLine + 1 : normalised.startsWith('Steps:') ? 0 : normalised.indexOf('Steps:'); // single-line variants some tools write; -1 if absent

  const promptPart = settingsStart >= 0 ? normalised.slice(0, settingsStart) : normalised;
  const settings = settingsStart >= 0 ? normalised.slice(settingsStart) : '';

  const negative = /(^|\n)Negative prompt:/.exec(promptPart);
  const positivePrompt = (negative ? promptPart.slice(0, negative.index) : promptPart).trim();
  const negativePrompt = negative ? promptPart.slice(negative.index + negative[0].length).trim() : '';

  const sampler = readA1111Field(settings, 'Sampler');
  const schedule = readA1111Field(settings, 'Schedule type');

  return {
    source: 'a1111',
    positivePrompt,
    negativePrompt,
    steps: toInteger(readA1111Field(settings, 'Steps')),
    cfgScale: toNumber(readA1111Field(settings, 'CFG scale')),
    sampler: joinSampler(sampler, schedule === 'Automatic' ? undefined : schedule),
    seed: readA1111Field(settings, 'Seed'),
    modelName: readA1111Field(settings, 'Model'),
  };
}

/**
 * Anchored to the start of the line or a preceding comma, so "Seed" does not match inside
 * "Variation seed" and "Steps" does not match inside "Hires steps". Unanchored, it only
 * worked because A1111 happens to write the main keys first.
 */
function readA1111Field(settings: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|,\\s*)${escaped}:\\s*([^,\\n]+)`, 'i').exec(settings);
  const value = match?.[1].trim();
  return value ? value : undefined;
}

// ---------------------------------------------------------------------------------------
// ComfyUI
// ---------------------------------------------------------------------------------------

type Link = [string | number, number];
interface GraphNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
}
type Graph = Record<string, GraphNode>;

const MAX_DEPTH = 16;

/** Inputs that carry models, encoders or conditioning — never part of the latent path. */
const NON_LATENT_INPUTS = new Set(['model', 'clip', 'vae', 'positive', 'negative', 'conditioning', 'guider']);

/** Where sampler settings live when they are not on the sampler itself (SamplerCustom*). */
const SETTING_SOURCES = ['noise', 'sampler', 'sigmas', 'guider'];

/** Text fields of the encoders in common use: SD1/2, SDXL (text_g/text_l), Flux (clip_l/t5xxl). */
const TEXT_KEYS = ['text', 'text_g', 'text_l', 'clip_l', 't5xxl'];

export function parseComfyUiPrompt(raw: unknown): GenerationParams | null {
  const graph = toGraph(raw);
  if (!graph) return null;

  const sampler = pickPrimarySampler(graph);
  if (!sampler) return null;

  const { positive, negative } = resolvePrompts(graph, sampler);
  const samplerName = asString(findSetting(graph, sampler, 'sampler_name'));
  const scheduler = asString(findSetting(graph, sampler, 'scheduler'));

  return {
    source: 'comfyui',
    positivePrompt: positive ?? '',
    negativePrompt: negative ?? '',
    steps: toInteger(findSetting(graph, sampler, 'steps')),
    cfgScale: toNumber(findSetting(graph, sampler, 'cfg')),
    sampler: joinSampler(samplerName, scheduler === 'normal' ? undefined : scheduler),
    seed: asString(findSetting(graph, sampler, 'seed') ?? findSetting(graph, sampler, 'noise_seed')),
    modelName: resolveModelName(graph, sampler),
  };
}

function toGraph(raw: unknown): Graph | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = parseJsonKeepingBigIntegers(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const graph = value as Graph;
  const looksLikeGraph = Object.values(graph).some(
    node => node && typeof node === 'object' && 'class_type' in node
  );
  return looksLikeGraph ? graph : null;
}

/**
 * JSON.parse turns 18446744073709551615 into 18446744073709552000. For a seed that means a
 * different image, so integers of 16+ digits are quoted before parsing. If that rewrite
 * happens to land inside a string literal and breaks the JSON, fall back to a plain parse.
 */
export function parseJsonKeepingBigIntegers(text: string): unknown {
  const quoted = text.replace(/([:[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"');
  try {
    return JSON.parse(quoted);
  } catch {
    return JSON.parse(text);
  }
}

function isLink(value: unknown): value is Link {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === 'string' || typeof value[0] === 'number') &&
    typeof value[1] === 'number'
  );
}

function nodeAt(graph: Graph, link: Link): GraphNode | undefined {
  return graph[String(link[0])];
}

/** Every real sampler — KSampler, KSamplerAdvanced, SamplerCustom(Advanced) — takes a latent_image. */
function isSampler(node: GraphNode | undefined): boolean {
  return isLink(node?.inputs?.['latent_image']);
}

/**
 * The first pass decides the picture; hires fix and refiner passes only touch it up. A
 * sampler is a later pass if its latent input leads back to another sampler, which is a
 * structural test rather than a guess from denoise values or node ids.
 */
function pickPrimarySampler(graph: Graph): GraphNode | null {
  const samplers = Object.entries(graph)
    .filter(([, node]) => isSampler(node))
    .sort(([a], [b]) => compareIds(a, b));

  if (samplers.length === 0) return null;

  const firstPass = samplers.find(
    ([, node]) => !latentComesFromSampler(graph, node.inputs!['latent_image'] as Link)
  );
  return (firstPass ?? samplers[0])[1];
}

function latentComesFromSampler(graph: Graph, link: Link, depth = 0, seen = new Set<string>()): boolean {
  const id = String(link[0]);
  if (depth > MAX_DEPTH || seen.has(id)) return false;
  seen.add(id);

  const node = graph[id];
  if (!node) return false;
  if (isSampler(node)) return true;

  return Object.entries(node.inputs ?? {}).some(
    ([key, value]) =>
      !NON_LATENT_INPUTS.has(key) && isLink(value) && latentComesFromSampler(graph, value, depth + 1, seen)
  );
}

function compareIds(a: string, b: string): number {
  const [na, nb] = [Number(a), Number(b)];
  return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
}

function resolvePrompts(
  graph: Graph,
  sampler: GraphNode
): { positive: string | null; negative: string | null } {
  const inputs = sampler.inputs ?? {};
  if (isLink(inputs['positive'])) {
    return {
      positive: resolveConditioning(graph, inputs['positive']),
      negative: isLink(inputs['negative']) ? resolveConditioning(graph, inputs['negative']) : null,
    };
  }

  // SamplerCustomAdvanced takes a guider instead: CFGGuider has positive/negative,
  // BasicGuider (the Flux default) has a single conditioning and no negative at all.
  const guider = isLink(inputs['guider']) ? nodeAt(graph, inputs['guider']) : undefined;
  const guiderInputs = guider?.inputs ?? {};
  if (isLink(guiderInputs['positive'])) {
    return {
      positive: resolveConditioning(graph, guiderInputs['positive']),
      negative: isLink(guiderInputs['negative'])
        ? resolveConditioning(graph, guiderInputs['negative'])
        : null,
    };
  }
  if (isLink(guiderInputs['conditioning'])) {
    return { positive: resolveConditioning(graph, guiderInputs['conditioning']), negative: null };
  }
  return { positive: null, negative: null };
}

function resolveConditioning(graph: Graph, link: Link, depth = 0, seen = new Set<string>()): string | null {
  const id = String(link[0]);
  if (depth > MAX_DEPTH || seen.has(id)) return null;
  seen.add(id);

  const node = graph[id];
  const inputs = node?.inputs;
  if (!inputs) return null;

  // An encoder: the text is right here (or one hop away, from a text/primitive node).
  const texts = TEXT_KEYS.flatMap(key => {
    const value = inputs[key];
    if (typeof value === 'string') return [value];
    if (isLink(value)) return [resolveText(graph, value, depth + 1)].filter((t): t is string => t !== null);
    return [];
  });
  if (texts.length > 0) return unique(texts).join('\n');

  // Nodes like ControlNetApplyAdvanced pass both through: output 0 is the positive, 1 the negative.
  if (isLink(inputs['positive']) && isLink(inputs['negative'])) {
    return resolveConditioning(
      graph,
      link[1] === 1 ? inputs['negative'] : inputs['positive'],
      depth + 1,
      seen
    );
  }

  // Combine / concat / set-area / FluxGuidance: follow every conditioning input.
  const parts = Object.entries(inputs)
    .filter(([key, value]) => key.startsWith('conditioning') && isLink(value))
    .map(([, value]) => resolveConditioning(graph, value as Link, depth + 1, seen))
    .filter((t): t is string => t !== null && t.length > 0);

  return parts.length > 0 ? unique(parts).join('\n') : null;
}

/** A prompt string fed in from another node: a primitive, a "String Literal", and so on. */
function resolveText(graph: Graph, link: Link, depth: number): string | null {
  if (depth > MAX_DEPTH) return null;
  const inputs = nodeAt(graph, link)?.inputs ?? {};
  for (const key of ['text', 'string', 'value', 'prompt']) {
    const value = inputs[key];
    if (typeof value === 'string') return value;
    if (isLink(value)) return resolveText(graph, value, depth + 1);
  }
  return null;
}

/** Reads a setting from the sampler, or from the node that supplies it (SamplerCustom*). */
function findSetting(graph: Graph, node: GraphNode, key: string, depth = 2): unknown {
  const value = node.inputs?.[key];
  if (value !== undefined) return resolveScalar(graph, value, key);
  if (depth === 0) return undefined;

  for (const source of SETTING_SOURCES) {
    const link = node.inputs?.[source];
    const next = isLink(link) ? nodeAt(graph, link) : undefined;
    if (!next) continue;
    const found = findSetting(graph, next, key, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A seed or step count may be wired in from a primitive or seed node rather than typed in. */
function resolveScalar(graph: Graph, value: unknown, key: string, depth = 0): unknown {
  if (!isLink(value)) return value;
  if (depth > MAX_DEPTH) return undefined;

  const inputs = nodeAt(graph, value)?.inputs ?? {};
  for (const candidate of [key, 'value', 'seed', 'noise_seed', 'int', 'float', 'number']) {
    if (candidate in inputs) return resolveScalar(graph, inputs[candidate], candidate, depth + 1);
  }
  return undefined;
}

/** Follows the model wire back through LoRAs and patches to the file that was loaded. */
function resolveModelName(graph: Graph, sampler: GraphNode): string | undefined {
  let link = sampler.inputs?.['model'];
  if (!isLink(link)) {
    const guider = isLink(sampler.inputs?.['guider'])
      ? nodeAt(graph, sampler.inputs!['guider'] as Link)
      : undefined;
    link = guider?.inputs?.['model'];
  }

  const seen = new Set<string>();
  for (let depth = 0; isLink(link) && depth <= MAX_DEPTH; depth++) {
    const id = String(link[0]);
    if (seen.has(id)) return undefined;
    seen.add(id);

    const inputs = graph[id]?.inputs ?? {};
    const file = inputs['ckpt_name'] ?? inputs['unet_name'];
    if (typeof file === 'string') return cleanModelName(file);
    link = inputs['model'];
  }
  return undefined;
}

/**
 * "SDXL\\juggernaut_v9.safetensors" becomes "juggernaut_v9", which is how A1111 reports the
 * same model. Matching names keep the model filter working across both tools.
 */
export function cleanModelName(file: string): string {
  const base = file.split(/[\\/]/).pop() ?? file;
  return base.replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|sft)$/i, '');
}

// ---------------------------------------------------------------------------------------

function joinSampler(sampler: string | undefined, schedule: string | undefined): string | undefined {
  if (!sampler) return undefined;
  return schedule ? `${sampler} ${schedule}` : sampler;
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function toNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : undefined;
}

function toInteger(value: unknown): number | undefined {
  const n = toNumber(value);
  return n === undefined ? undefined : Math.trunc(n);
}

function unique(values: string[]): string[] {
  return [...new Set(values.map(v => v.trim()).filter(v => v.length > 0))];
}
