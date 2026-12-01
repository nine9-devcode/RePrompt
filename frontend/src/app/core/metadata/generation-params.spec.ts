import {
  cleanModelName,
  extractGenerationParams,
  parseA1111Parameters,
  parseComfyUiPrompt,
} from './generation-params';

// ComfyUI writes its graph in "API format": node id -> { class_type, inputs }, where an
// input wired to another node is [sourceNodeId, outputIndex].

/** The stock SD1.5 text-to-image workflow, as in ComfyUI's own API example. */
function stockWorkflow(): Record<string, unknown> {
  return {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: 156680208700286,
        steps: 20,
        cfg: 8,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: 'masterpiece best quality girl', clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: 'bad hands', clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI', images: ['8', 0] } },
  };
}

function inputsOf(graph: Record<string, unknown>, id: string): Record<string, unknown> {
  return (graph[id] as { inputs: Record<string, unknown> }).inputs;
}

describe('parseComfyUiPrompt', () => {
  it('reads the stock workflow', () => {
    expect(parseComfyUiPrompt(stockWorkflow())).toEqual({
      source: 'comfyui',
      positivePrompt: 'masterpiece best quality girl',
      negativePrompt: 'bad hands',
      steps: 20,
      cfgScale: 8,
      sampler: 'euler',
      seed: '156680208700286',
      modelName: 'v1-5-pruned-emaonly',
    });
  });

  it('accepts the graph as the JSON string the PNG chunk actually holds', () => {
    const result = parseComfyUiPrompt(JSON.stringify(stockWorkflow()));
    expect(result?.positivePrompt).toBe('masterpiece best quality girl');
    expect(result?.seed).toBe('156680208700286');
  });

  it('tells positive from negative only by which sampler input they are wired to', () => {
    const graph = stockWorkflow();
    // Swap the wiring, keep the node ids: the texts must swap with it.
    inputsOf(graph, '3')['positive'] = ['7', 0];
    inputsOf(graph, '3')['negative'] = ['6', 0];

    const result = parseComfyUiPrompt(graph);
    expect(result?.positivePrompt).toBe('bad hands');
    expect(result?.negativePrompt).toBe('masterpiece best quality girl');
  });

  it('keeps the scheduler when it is not the default', () => {
    const graph = stockWorkflow();
    inputsOf(graph, '3')['sampler_name'] = 'dpmpp_2m';
    inputsOf(graph, '3')['scheduler'] = 'karras';

    expect(parseComfyUiPrompt(graph)?.sampler).toBe('dpmpp_2m karras');
  });

  it('follows the model wire through a LoRA back to the checkpoint', () => {
    const graph = stockWorkflow();
    graph['10'] = {
      class_type: 'LoraLoader',
      inputs: {
        lora_name: 'detail.safetensors',
        strength_model: 0.8,
        strength_clip: 0.8,
        model: ['4', 0],
        clip: ['4', 1],
      },
    };
    inputsOf(graph, '3')['model'] = ['10', 0];

    expect(parseComfyUiPrompt(graph)?.modelName).toBe('v1-5-pruned-emaonly');
  });

  it('takes the first pass of a hires-fix workflow, even when the upscale pass has the lower id', () => {
    const graph = stockWorkflow();
    graph['11'] = {
      class_type: 'LatentUpscale',
      inputs: {
        upscale_method: 'nearest-exact',
        width: 1024,
        height: 1024,
        crop: 'disabled',
        samples: ['3', 0],
      },
    };
    graph['2'] = {
      class_type: 'KSampler',
      inputs: {
        seed: 999,
        steps: 12,
        cfg: 5,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise: 0.5,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['11', 0],
      },
    };

    const result = parseComfyUiPrompt(graph);
    expect(result?.seed).toBe('156680208700286');
    expect(result?.steps).toBe(20);
    expect(result?.sampler).toBe('euler');
  });

  it('reads SDXL base + refiner: base pass, noise_seed, and both text_g and text_l', () => {
    const graph = {
      '10': {
        class_type: 'KSamplerAdvanced',
        inputs: {
          add_noise: 'enable',
          noise_seed: 721897303308196,
          steps: 25,
          cfg: 8,
          sampler_name: 'euler',
          scheduler: 'normal',
          start_at_step: 0,
          end_at_step: 20,
          return_with_leftover_noise: 'enable',
          model: ['4', 0],
          positive: ['6', 0],
          negative: ['7', 0],
          latent_image: ['5', 0],
        },
      },
      '11': {
        class_type: 'KSamplerAdvanced',
        inputs: {
          add_noise: 'disable',
          noise_seed: 0,
          steps: 25,
          cfg: 8,
          sampler_name: 'euler',
          scheduler: 'normal',
          start_at_step: 20,
          end_at_step: 10000,
          return_with_leftover_noise: 'disable',
          model: ['12', 0],
          positive: ['15', 0],
          negative: ['16', 0],
          latent_image: ['10', 0],
        },
      },
      '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
      '12': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_refiner_1.0.safetensors' } },
      '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      '6': {
        class_type: 'CLIPTextEncodeSDXL',
        inputs: { text_g: 'a lighthouse at dusk', text_l: 'a lighthouse at dusk', clip: ['4', 1] },
      },
      '7': {
        class_type: 'CLIPTextEncodeSDXL',
        inputs: { text_g: 'blurry', text_l: 'blurry, lowres', clip: ['4', 1] },
      },
      '15': {
        class_type: 'CLIPTextEncodeSDXLRefiner',
        inputs: { ascore: 6, text: 'a lighthouse at dusk', clip: ['12', 1] },
      },
      '16': {
        class_type: 'CLIPTextEncodeSDXLRefiner',
        inputs: { ascore: 2.5, text: 'blurry', clip: ['12', 1] },
      },
    };

    const result = parseComfyUiPrompt(graph);
    expect(result?.positivePrompt).toBe('a lighthouse at dusk');
    expect(result?.negativePrompt).toBe('blurry\nblurry, lowres');
    expect(result?.seed).toBe('721897303308196');
    expect(result?.modelName).toBe('sd_xl_base_1.0');
  });

  it('reads the Flux default workflow, where every setting sits on a separate node', () => {
    const graph = {
      '13': {
        class_type: 'SamplerCustomAdvanced',
        inputs: {
          noise: ['25', 0],
          guider: ['22', 0],
          sampler: ['16', 0],
          sigmas: ['17', 0],
          latent_image: ['27', 0],
        },
      },
      '25': { class_type: 'RandomNoise', inputs: { noise_seed: 219670278747233 } },
      '22': { class_type: 'BasicGuider', inputs: { model: ['30', 0], conditioning: ['26', 0] } },
      '26': { class_type: 'FluxGuidance', inputs: { guidance: 3.5, conditioning: ['6', 0] } },
      '6': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'a cat holding a sign that says hello', clip: ['11', 0] },
      },
      '11': {
        class_type: 'DualCLIPLoader',
        inputs: { clip_name1: 't5xxl_fp16.safetensors', clip_name2: 'clip_l.safetensors', type: 'flux' },
      },
      '16': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
      '17': {
        class_type: 'BasicScheduler',
        inputs: { scheduler: 'simple', steps: 20, denoise: 1, model: ['30', 0] },
      },
      '30': {
        class_type: 'ModelSamplingFlux',
        inputs: { max_shift: 1.15, base_shift: 0.5, width: 1024, height: 1024, model: ['12', 0] },
      },
      '12': {
        class_type: 'UNETLoader',
        inputs: { unet_name: 'flux1-dev.safetensors', weight_dtype: 'default' },
      },
      '27': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    };

    expect(parseComfyUiPrompt(graph)).toEqual({
      source: 'comfyui',
      positivePrompt: 'a cat holding a sign that says hello',
      negativePrompt: '',
      steps: 20,
      cfgScale: undefined, // Flux uses distilled guidance, which is not CFG; leave it for the user
      sampler: 'euler simple',
      seed: '219670278747233',
      modelName: 'flux1-dev',
    });
  });

  it('follows ControlNetApplyAdvanced: output 0 carries the positive, output 1 the negative', () => {
    const graph = stockWorkflow();
    graph['20'] = {
      class_type: 'ControlNetApplyAdvanced',
      inputs: {
        strength: 1,
        start_percent: 0,
        end_percent: 1,
        positive: ['6', 0],
        negative: ['7', 0],
        control_net: ['21', 0],
        image: ['22', 0],
      },
    };
    inputsOf(graph, '3')['positive'] = ['20', 0];
    inputsOf(graph, '3')['negative'] = ['20', 1];

    const result = parseComfyUiPrompt(graph);
    expect(result?.positivePrompt).toBe('masterpiece best quality girl');
    expect(result?.negativePrompt).toBe('bad hands');
  });

  it('joins the texts of a ConditioningCombine', () => {
    const graph = stockWorkflow();
    graph['8b'] = { class_type: 'CLIPTextEncode', inputs: { text: 'golden hour', clip: ['4', 1] } };
    graph['20'] = {
      class_type: 'ConditioningCombine',
      inputs: { conditioning_1: ['6', 0], conditioning_2: ['8b', 0] },
    };
    inputsOf(graph, '3')['positive'] = ['20', 0];

    expect(parseComfyUiPrompt(graph)?.positivePrompt).toBe('masterpiece best quality girl\ngolden hour');
  });

  it('resolves values wired in from other nodes', () => {
    const graph = stockWorkflow();
    graph['30'] = { class_type: 'String Literal', inputs: { string: 'text from a string node' } };
    graph['31'] = { class_type: 'Seed (rgthree)', inputs: { seed: 42 } };
    graph['32'] = { class_type: 'PrimitiveInt', inputs: { value: 30 } };
    inputsOf(graph, '6')['text'] = ['30', 0];
    inputsOf(graph, '3')['seed'] = ['31', 0];
    inputsOf(graph, '3')['steps'] = ['32', 0];

    const result = parseComfyUiPrompt(graph);
    expect(result?.positivePrompt).toBe('text from a string node');
    expect(result?.seed).toBe('42');
    expect(result?.steps).toBe(30);
  });

  describe('seeds above 2^53', () => {
    const json = JSON.stringify(stockWorkflow()).replace('156680208700286', '18446744073709551615');

    it('keeps every digit — a rounded seed would reproduce a different image', () => {
      expect(parseComfyUiPrompt(json)?.seed).toBe('18446744073709551615');
    });

    it('is a real problem: a plain JSON.parse would have lost the last digits', () => {
      const naive = String(
        (JSON.parse(json) as Record<string, { inputs: { seed: number } }>)['3'].inputs.seed
      );
      expect(naive).not.toBe('18446744073709551615');
    });

    it('still parses when a long number sits inside the prompt text itself', () => {
      const graph = stockWorkflow();
      inputsOf(graph, '6')['text'] = 'shot on film, 1234567890123456, grain';

      expect(parseComfyUiPrompt(JSON.stringify(graph))?.positivePrompt).toBe(
        'shot on film, 1234567890123456, grain'
      );
    });
  });

  describe('input it should refuse quietly', () => {
    it('returns null for text that is not JSON', () => {
      expect(parseComfyUiPrompt('not json at all')).toBeNull();
    });

    it('returns null for JSON that is not a node graph', () => {
      expect(parseComfyUiPrompt('{"a": 1}')).toBeNull();
      expect(parseComfyUiPrompt([1, 2, 3])).toBeNull();
    });

    it('returns null when the graph has no sampler', () => {
      const graph = stockWorkflow();
      delete graph['3'];
      expect(parseComfyUiPrompt(graph)).toBeNull();
    });

    it('does not loop forever on a cyclic graph', () => {
      const graph = {
        '1': {
          class_type: 'KSampler',
          inputs: {
            seed: 1,
            steps: 1,
            cfg: 1,
            positive: ['2', 0],
            negative: ['2', 0],
            latent_image: ['3', 0],
            model: ['4', 0],
          },
        },
        '2': {
          class_type: 'ConditioningCombine',
          inputs: { conditioning_1: ['2', 0], conditioning_2: ['2', 0] },
        },
        '3': { class_type: 'KSampler', inputs: { latent_image: ['1', 0], positive: ['2', 0] } },
        '4': { class_type: 'LoraLoader', inputs: { model: ['4', 0] } },
      };

      const result = parseComfyUiPrompt(graph);
      expect(result).not.toBeNull();
      expect(result?.positivePrompt).toBe('');
      expect(result?.modelName).toBeUndefined();
    });
  });
});

describe('parseA1111Parameters', () => {
  const current =
    'masterpiece, neon city street at night\n' +
    'Negative prompt: blurry, lowres\n' +
    'Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 7.5, Seed: 3942611316, ' +
    'Size: 512x768, Model hash: 31e35c80fc, Model: sd_xl_base_1.0, Version: v1.7.0';

  it('reads the current A1111 format, folding Schedule type into the sampler', () => {
    expect(parseA1111Parameters(current)).toEqual({
      source: 'a1111',
      positivePrompt: 'masterpiece, neon city street at night',
      negativePrompt: 'blurry, lowres',
      steps: 28,
      cfgScale: 7.5,
      sampler: 'DPM++ 2M Karras',
      seed: '3942611316',
      modelName: 'sd_xl_base_1.0',
    });
  });

  it('reads the older format where the schedule is part of the sampler name', () => {
    const older =
      'a cat\nNegative prompt: dog\nSteps: 20, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 1, Model: m';
    expect(parseA1111Parameters(older).sampler).toBe('DPM++ 2M Karras');
  });

  it('drops a Schedule type of Automatic, which says nothing', () => {
    const text = 'a cat\nSteps: 20, Sampler: Euler a, Schedule type: Automatic, CFG scale: 7, Seed: 1';
    expect(parseA1111Parameters(text).sampler).toBe('Euler a');
  });

  it('does not mistake Variation seed, Hires steps or Hires sampler for the main values', () => {
    // Hires/variation keys placed first: an unanchored lookup would pick them up instead.
    const text =
      'a cat\nSteps: 20, Hires steps: 10, Variation seed: 222, Seed: 111, ' +
      'Hires sampler: DPM++ SDE, Sampler: Euler a, Hires CFG Scale: 4, CFG scale: 7';

    const result = parseA1111Parameters(text);
    expect(result.seed).toBe('111');
    expect(result.steps).toBe(20);
    expect(result.sampler).toBe('Euler a');
    expect(result.cfgScale).toBe(7);
  });

  it('keeps a prompt that itself contains "Steps:" intact', () => {
    const text =
      'a poster that reads "Steps: 1, 2, 3"\nNegative prompt: text\nSteps: 30, Sampler: Euler, Seed: 5';

    const result = parseA1111Parameters(text);
    expect(result.positivePrompt).toBe('a poster that reads "Steps: 1, 2, 3"');
    expect(result.steps).toBe(30);
  });

  it('keeps a multi-line positive prompt', () => {
    const text = 'line one\nline two\nNegative prompt: bad\nSteps: 10, Sampler: Euler, Seed: 5';
    expect(parseA1111Parameters(text).positivePrompt).toBe('line one\nline two');
  });

  it('handles a missing negative prompt', () => {
    const result = parseA1111Parameters('a cat\nSteps: 20, Sampler: Euler, Seed: 5');
    expect(result.positivePrompt).toBe('a cat');
    expect(result.negativePrompt).toBe('');
  });

  it('handles text with no settings line at all', () => {
    const result = parseA1111Parameters('just a prompt');
    expect(result.positivePrompt).toBe('just a prompt');
    expect(result.steps).toBeUndefined();
    expect(result.seed).toBeUndefined();
  });

  it('accepts Windows line endings', () => {
    const result = parseA1111Parameters('a cat\r\nNegative prompt: dog\r\nSteps: 20, Seed: 5');
    expect(result.positivePrompt).toBe('a cat');
    expect(result.negativePrompt).toBe('dog');
    expect(result.seed).toBe('5');
  });
});

describe('extractGenerationParams', () => {
  const a1111 = 'a cat\nNegative prompt: dog\nSteps: 20, Sampler: Euler, Seed: 5';

  it('returns null when there is nothing to read', () => {
    expect(extractGenerationParams(null)).toBeNull();
    expect(extractGenerationParams(undefined)).toBeNull();
    expect(extractGenerationParams({})).toBeNull();
    expect(extractGenerationParams({ Software: 'Photoshop' })).toBeNull();
  });

  it('reads A1111 from the PNG parameters chunk or the JPEG UserComment', () => {
    expect(extractGenerationParams({ parameters: a1111 })?.source).toBe('a1111');
    expect(extractGenerationParams({ UserComment: a1111 })?.source).toBe('a1111');
  });

  it('reads ComfyUI from the prompt chunk', () => {
    const result = extractGenerationParams({ prompt: JSON.stringify(stockWorkflow()), workflow: '{}' });
    expect(result?.source).toBe('comfyui');
    expect(result?.positivePrompt).toBe('masterpiece best quality girl');
  });

  it('prefers the flat A1111 block when a file carries both', () => {
    const result = extractGenerationParams({ parameters: a1111, prompt: JSON.stringify(stockWorkflow()) });
    expect(result?.source).toBe('a1111');
    expect(result?.positivePrompt).toBe('a cat');
  });
});

describe('cleanModelName', () => {
  it('drops the folder and the weights extension so A1111 and ComfyUI names match', () => {
    expect(cleanModelName('SDXL\\juggernaut_v9.safetensors')).toBe('juggernaut_v9');
    expect(cleanModelName('sub/dir/model.ckpt')).toBe('model');
    expect(cleanModelName('flux1-dev-Q8_0.gguf')).toBe('flux1-dev-Q8_0');
    expect(cleanModelName('already_clean')).toBe('already_clean');
  });
});
