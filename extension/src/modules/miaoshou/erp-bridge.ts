/**
 * 妙手同源请求桥：background 通过 `scripting.executeScript` 在妙手 ERP 页面内发起 fetch
 *
 * 为什么不用 content script 消息通道：同一标签页已有多个妙手 content script 监听器，
 * 都会对未知消息返回 UNKNOWN_MESSAGE，`tabs.sendMessage` 存在抢答风险；
 * 按需注入则不受监听器与扩展重载影响。
 *
 * 注意：`fetchInErpPage` 会被序列化后注入页面执行，函数内不能引用任何外部变量。
 */
import type { FetchLike, FetchResponseLike } from './opportunity-api';

/** 注入页面的请求（字段必须可结构化克隆） */
export interface ErpBridgeRequest {
  /** 页面同源相对路径，必须以 `/api/` 开头 */
  path: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

/** 注入页面的返回 */
export interface ErpBridgeResult {
  status: number;
  ok: boolean;
  text: string;
  /** 最终 URL（用于识别登录重定向） */
  url: string;
}

/**
 * 校验妙手接口路径：仅允许页面同源的 `/api/` 相对路径，避免变成任意 URL 代理
 * @param path 请求路径
 */
export function assertErpPath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/api/')) {
    throw new Error(`非法妙手接口路径：${path}`);
  }
  // 协议相对地址 / 换行注入
  if (path.startsWith('//') || /[\r\n]/.test(path)) {
    throw new Error(`非法妙手接口路径：${path}`);
  }
}

/**
 * 在妙手页面内执行请求（由 background 注入，必须自包含）
 * @param req 请求参数
 */
export async function fetchInErpPage(req: ErpBridgeRequest): Promise<ErpBridgeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  try {
    const res = await fetch(req.path, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, url: res.url };
  } finally {
    clearTimeout(timer);
  }
}

/** 是否为登录失效（401/403 或被重定向到登录页） */
export function isErpLoginRedirect(result: ErpBridgeResult): boolean {
  if (result.status === 401 || result.status === 403) return true;
  return /\/login\b|\/signin\b|\/passport\b/i.test(result.url);
}

/**
 * 把注入结果转换为 `miaoshouApi` 期望的 Response 形状
 * - 登录失效时合成妙手信封 `code=50001`，交给 `miaoshouApi` 统一抛 AUTH_EXPIRED
 * - 其余返回原文，JSON 解析失败由 `miaoshouApi` 归为 BAD_JSON
 * @param result 注入返回
 */
export function toFetchResponse(result: ErpBridgeResult): FetchResponseLike {
  if (isErpLoginRedirect(result)) {
    return {
      ok: false,
      status: result.status || 401,
      json: async () => ({
        result: 'fail',
        code: '50001',
        reason: '妙手登录已失效，请重新登录后继续',
      }),
    };
  }
  return {
    ok: result.ok,
    status: result.status,
    json: async () => JSON.parse(result.text) as unknown,
  };
}

/** 归一化请求头（调用方只传普通对象，这里兼容 Headers / 元组） */
function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  if (typeof (headers as Headers).forEach === 'function') {
    const out: Record<string, string> = {};
    (headers as Headers).forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  return headers as Record<string, string>;
}

/**
 * 构造可注入 `miaoshouApi` 的 FetchLike
 * @param send 把请求投递到妙手页面执行的函数
 */
export function createErpFetch(
  send: (req: ErpBridgeRequest) => Promise<ErpBridgeResult>,
): FetchLike {
  return async (url, init) => {
    assertErpPath(url);
    const result = await send({
      path: url,
      method: (init?.method as 'GET' | 'POST') ?? 'GET',
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      timeoutMs: 20_000,
    });
    return toFetchResponse(result);
  };
}
