/**
 * 图片生成的「通用接口规范」。
 *
 * 定位：扩展只认一种协议，多渠道聚合（Gemini / OpenAI / 中转站 / 自建算力…）
 * 全部交给外部网关（如本机 Sub2API）完成，扩展不直连各厂商。
 *
 * 规范（OpenAI Images 兼容，Sub2API 等网关普遍实现）：
 * - 文生图：`POST {base_url}/images/generations`
 *   { model, prompt, n, size, response_format: 'b64_json' }
 * - 图生图：`POST {base_url}/images/edits`（multipart：model / prompt / n / size / image[]）
 * - 连通性：`GET {base_url}/models`
 * - 响应：`{ data: [{ b64_json } | { url }] }`
 *   （同时容忍 `{ images: [...] }`、`{ output: [...] }` 等中转站常见变体）
 *
 * 换渠道只需在网关里配模型分组，扩展侧只改 model / base_url / api_key。
 */

/** 统一协议标识（目前只有一种；后续要接别家规范时在此扩展） */
export const IMAGE_GEN_PROTOCOL = 'openai-images' as const;

/** 统一协议路径 */
export const IMAGE_GEN_PATHS = {
  generations: '/images/generations',
  edits: '/images/edits',
  models: '/models',
} as const;

/**
 * Flow 网页桥接协议（Google Flow 无公开 API，只能借已登录浏览器会话驱动网页）：
 * - 请求：`POST {base_url}/flow/image`，Header `X-Flow-Token: {api_key}`
 *   { prompt, reference_base64, project_url? }
 * - 响应：`{ data: { image_base64, mime } }`
 */
export const FLOW_BRIDGE_PATHS = { image: '/flow/image', health: '/flow/health' } as const;

/** Flow 桥接鉴权头 */
export const FLOW_BRIDGE_TOKEN_HEADER = 'X-Flow-Token';

/** 参考图（base64，不含 data: 前缀） */
export interface ImageGenReference {
  mime: string;
  base64: string;
}


/** 一次生成请求（与厂商无关的规范入参） */
export interface ImageGenRequest {
  prompt: string;
  aspectRatio: string;
  references: ImageGenReference[];
}

/** 一次生成结果 */
export interface ImageGenOutput {
  mime: string;
  base64: string;
}

/**
 * 画面比例 → 统一协议的 size 字段。
 * 只使用各渠道都支持的三档，避免网关侧报 unsupported size。
 */
export function sizeForAspect(aspectRatio: string): string {
  switch (aspectRatio) {
    case '3:4':
    case '9:16':
      return '1024x1536';
    case '4:3':
    case '16:9':
      return '1536x1024';
    default:
      return '1024x1024';
  }
}

/** 组装文生图请求体 */
export function buildGenerationBody(
  model: string,
  request: ImageGenRequest,
): Record<string, unknown> {
  return {
    model,
    prompt: request.prompt,
    n: 1,
    size: sizeForAspect(request.aspectRatio),
    response_format: 'b64_json',
  };
}

/** 组装图生图 multipart 表单 */
export function buildEditForm(
  model: string,
  request: ImageGenRequest,
  toBlob: (ref: ImageGenReference) => Blob,
): FormData {
  const form = new FormData();
  form.append('model', model);
  form.append('prompt', request.prompt);
  form.append('n', '1');
  form.append('size', sizeForAspect(request.aspectRatio));
  form.append('response_format', 'b64_json');
  // 统一按 image 字段传参考图；多数网关支持单张，多余的忽略
  request.references.slice(0, 1).forEach((ref, index) => {
    form.append('image', toBlob(ref), `reference-${index}.png`);
  });
  return form;
}

/** 统一响应里可能出现的单张图片字段 */
interface RawImageItem {
  b64_json?: string;
  base64?: string;
  url?: string;
  image_url?: string;
}

/**
 * 解析统一响应，抽出 base64 或 url。
 * 兼容中转站常见包装：data / images / output(字符串数组或对象数组)。
 */
export function parseImageResponse(payload: unknown): { base64?: string; url?: string } {
  const body = payload as {
    data?: unknown;
    images?: unknown;
    output?: unknown;
  };
  const buckets = [body?.data, body?.images, body?.output];
  for (const bucket of buckets) {
    const list = Array.isArray(bucket) ? bucket : bucket ? [bucket] : [];
    for (const item of list) {
      if (typeof item === 'string') {
        if (item.startsWith('http')) return { url: item };
        if (item.length > 64) return { base64: item };
        continue;
      }
      const raw = item as RawImageItem;
      const b64 = raw?.b64_json ?? raw?.base64;
      if (b64) return { base64: b64 };
      const url = raw?.url ?? raw?.image_url;
      if (url) return { url };
    }
  }
  return {};
}
