/**
 * 图片生成网关客户端：只对「通用接口规范」说话，不直连各厂商。
 *
 * 多渠道聚合（Gemini / OpenAI / 中转站…）由外部网关（如本机 Sub2API）完成，
 * 扩展侧通过 model + base_url + api_key 选择网关内的渠道分组。
 * 规范细节见 ./protocol.ts。
 */
import type { ImageGenConfig } from '@/shared/types/image-gen';
import {
  buildEditForm,
  buildGenerationBody,
  FLOW_BRIDGE_PATHS,
  FLOW_BRIDGE_TOKEN_HEADER,
  IMAGE_GEN_PATHS,
  parseImageResponse,
  sizeForAspect,
  type ImageGenOutput,
  type ImageGenReference,
  type ImageGenRequest,
} from './protocol';

export { sizeForAspect };
export type { ImageGenOutput, ImageGenReference, ImageGenRequest };

/** base64 → 字节数组 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 字节数组 → base64（分块，避免超长参数爆栈） */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 归一化网关地址（去掉尾部斜杠） */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** 网关常见错误 → 可操作的中文提示（否则页面上只有一串 HTTP 码） */
const FRIENDLY_GATEWAY_ERRORS: [RegExp, string][] = [
  [/No available compatible accounts/i, '网关暂无可用账号：上游账号可能已达额度上限，请稍后重试'],
  [/Image generation is not enabled/i, '网关未给当前 Key 所属分组开启「允许生图」权限'],
  [/invalid api key|unauthorized|401/i, '网关鉴权失败，请检查 API Key'],
  [/rate limit|quota|insufficient/i, '上游额度不足或被限流，请稍后重试'],
];

/** 从错误响应里抠出可用信息，避免只抛出 HTTP 状态码 */
async function describeFailure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  const body = text.replace(/\s+/g, ' ').slice(0, 300);
  const friendly = FRIENDLY_GATEWAY_ERRORS.find(([pattern]) => pattern.test(body))?.[1];
  if (friendly) return `HTTP ${res.status}：${friendly}`;
  return `HTTP ${res.status}${body ? `：${body}` : ''}`;
}

/** 统一鉴权头 */
function authHeaders(config: ImageGenConfig): Record<string, string> {
  const key = config.api_key.trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/**
 * 走 Google Flow 网页桥接出图（图生图）。
 * Flow 无公开 API，桥接服务借已登录浏览器会话驱动网页，单张耗时几分钟，
 * 因此这里用更宽松的超时（至少 300s）。
 */
async function generateViaFlowBridge(
  config: ImageGenConfig,
  request: ImageGenRequest,
): Promise<ImageGenOutput> {
  const token = config.api_key.trim();
  if (!token) throw new Error('未配置 Flow 桥接令牌（X-Flow-Token）');
  const base = normalizeBaseUrl(config.base_url);
  if (!base) throw new Error('未配置 Flow 桥接地址');
  if (!request.prompt.trim()) throw new Error('生成文案不能为空');
  const reference = request.references[0];
  if (!reference) throw new Error('Flow 通道需要原图作为参考图');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(config.timeout_ms || 0, 300_000));
  try {
    const res = await fetch(`${base}${FLOW_BRIDGE_PATHS.image}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [FLOW_BRIDGE_TOKEN_HEADER]: token },
      body: JSON.stringify({
        prompt: request.prompt,
        reference_base64: reference.base64,
        project_url: config.flow_project_url ?? '',
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Flow 桥接返回 ${await describeFailure(res)}`);
    const payload = (await res.json()) as {
      data?: { image_base64?: string; mime?: string };
      image_base64?: string;
      mime?: string;
    };
    const base64 = payload?.data?.image_base64 ?? payload?.image_base64;
    if (!base64) throw new Error('Flow 桥接未返回图片数据');
    return { mime: payload?.data?.mime || payload?.mime || 'image/png', base64 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用网关生成一张图片。
 * 有参考图优先走 /images/edits（图生图），网关不支持时回落到 /images/generations。
 * @param config 网关配置（地址 / Key / 模型）
 * @param request 规范化的生成请求
 */
export async function generateImage(
  config: ImageGenConfig,
  request: ImageGenRequest,
): Promise<ImageGenOutput> {
  if (config.api_mode === 'flow-web') return generateViaFlowBridge(config, request);
  if (!config.api_key.trim()) throw new Error('未配置图片生成 API Key');
  if (!request.prompt.trim()) throw new Error('生成文案不能为空');
  const base = normalizeBaseUrl(config.base_url);
  if (!base) throw new Error('未配置图片生成网关地址');
  const model = config.model.trim();
  if (!model) throw new Error('未配置图片生成模型');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeout_ms || 120_000);
  try {
    let res: Response;
    if (request.references.length) {
      const form = buildEditForm(model, request, (ref) => {
        const bytes = base64ToBytes(ref.base64);
        return new Blob([bytes.buffer as ArrayBuffer], { type: ref.mime });
      });
      res = await fetch(`${base}${IMAGE_GEN_PATHS.edits}`, {
        method: 'POST',
        headers: authHeaders(config),
        body: form,
        signal: controller.signal,
      });
      // 部分网关未实现 edits：按文生图重试一次，避免整条链路不可用
      if (res.status === 404 || res.status === 405) {
        res = await fetch(`${base}${IMAGE_GEN_PATHS.generations}`, {
          method: 'POST',
          headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
          body: JSON.stringify(buildGenerationBody(model, request)),
          signal: controller.signal,
        });
      }
    } else {
      res = await fetch(`${base}${IMAGE_GEN_PATHS.generations}`, {
        method: 'POST',
        headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
        body: JSON.stringify(buildGenerationBody(model, request)),
        signal: controller.signal,
      });
    }
    if (!res.ok) throw new Error(`图片网关返回 ${await describeFailure(res)}`);

    const parsed = parseImageResponse(await res.json());
    if (parsed.base64) return { mime: 'image/png', base64: parsed.base64 };
    if (parsed.url) {
      const img = await fetch(parsed.url);
      if (!img.ok) throw new Error(`下载生成图失败 HTTP ${img.status}`);
      const buf = new Uint8Array(await img.arrayBuffer());
      return { mime: img.headers.get('content-type') || 'image/png', base64: bytesToBase64(buf) };
    }
    throw new Error('图片网关未返回图片数据');
  } finally {
    clearTimeout(timer);
  }
}

/** 把任意格式图片 blob 统一转成 PNG 字节，保证参考图格式与落盘扩展名一致 */
async function blobToPng(blob: Blob): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建图片画布');
    ctx.drawImage(bitmap, 0, 0);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

/**
 * 把远端图片读成 base64（background 有 <all_urls> 权限，可绕开页面 CORS）
 * @param url 图片地址
 * @param maxBytes 体积上限
 */
export async function fetchImageReference(
  url: string,
  maxBytes = 8 * 1024 * 1024,
): Promise<ImageGenReference> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`读取原图失败 HTTP ${res.status}`);
  const blob = await res.blob();
  if (blob.size > maxBytes) throw new Error('原图超过 8MB，无法作为参考图');
  // 妙手图片格给的是 webp：若原样 base64 让服务端按 .png 落盘，扩展名与内容不符，
  // Flow 上传会识别失败，表现为「没按参考图生成」。这里统一转成 PNG。
  const png = await blobToPng(blob);
  return { mime: 'image/png', base64: bytesToBase64(png) };
}

/**
 * 连接测试：读网关的模型列表，并提示配置的模型是否在列表里
 * @param config 网关配置
 */
export async function testImageProvider(
  config: ImageGenConfig,
): Promise<{ connected: boolean; ms: number; error?: string; models?: string[] }> {
  const started = Date.now();
  try {
    if (!config.api_key.trim()) throw new Error('未配置 API Key');
    const base = normalizeBaseUrl(config.base_url);
    if (!base) throw new Error('未配置网关地址');
    if (config.api_mode === 'flow-web') {
      const res = await fetch(`${base}${FLOW_BRIDGE_PATHS.health}`, {
        headers: { [FLOW_BRIDGE_TOKEN_HEADER]: config.api_key.trim() },
      });
      if (!res.ok) throw new Error(await describeFailure(res));
      const health = (await res.json()) as { data?: { project_configured?: boolean } };
      if (!health?.data?.project_configured) {
        return {
          connected: true,
          ms: Date.now() - started,
          error: '桥接可用，但服务端未配置 Flow 项目地址（TK_DIFFERENTIATION_FLOW_PROJECT_URL）',
        };
      }
      return { connected: true, ms: Date.now() - started };
    }
    const res = await fetch(`${base}${IMAGE_GEN_PATHS.models}`, {
      headers: authHeaders(config),
    });
    if (!res.ok) throw new Error(await describeFailure(res));
    const data = (await res.json()) as { data?: { id?: string }[] };
    const models = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean);
    const wanted = config.model.trim();
    if (models.length && wanted && !models.includes(wanted)) {
      return {
        connected: false,
        ms: Date.now() - started,
        models,
        error: `网关模型列表里没有「${wanted}」`,
      };
    }
    return { connected: true, ms: Date.now() - started, models };
  } catch (e) {
    return { connected: false, ms: Date.now() - started, error: (e as Error).message };
  }
}
