/**
 * 妙手 Web 客户端传输层
 *
 * 三个实现共用同一个请求/响应契约：只负责把请求送到妙手同源页面并取回原文，
 * 不做信封解析、不加业务 header（header 由 HeaderPolicy 统一注入）。
 */
import { encodeForm } from '../opportunity-api';
import {
  assertErpPath,
  type ErpBridgeRequest,
  type ErpBridgeResult,
} from '../erp-bridge';
import { WebError } from './errors';

/** 只允许这两种方法（妙手内部接口不使用 PUT/DELETE） */
export type WebMethod = 'GET' | 'POST';

/** 传输层请求 */
export interface TransportRequest {
  /** 仅允许 `/api/` 开头的同源相对路径（EgoPageTransport 自行补全 origin） */
  path: string;
  method: WebMethod;
  query?: Record<string, string | number>;
  /** JSON 体（与 form 二选一） */
  json?: unknown;
  /** form-urlencoded 体；数组按 `key[0]` 展开 */
  form?: Record<string, string | number | Array<string | number>>;
  /** 由 HeaderPolicy 注入；传输层不再追加业务头 */
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** 传输层响应 */
export interface TransportResponse {
  status: number;
  ok: boolean;
  text: string;
  /** 最终 URL（用于识别登录重定向） */
  url: string;
}

/** 传输层契约 */
export interface WebTransport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

/** 默认单请求超时 */
export const DEFAULT_WEB_TIMEOUT_MS = 20_000;

/**
 * 校验妙手接口路径：仅允许页面同源的 `/api/` 相对路径
 * @param path 请求路径
 */
export function assertWebPath(path: string): void {
  assertErpPath(path);
}

/**
 * 拼接查询串
 * @param query 查询参数
 */
export function buildQueryString(query?: Record<string, string | number>): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return params.toString();
}

/** 带查询串的路径 */
function withQuery(path: string, query?: Record<string, string | number>): string {
  const qs = buildQueryString(query);
  return qs ? `${path}?${qs}` : path;
}

/** 请求体与内容类型 */
function buildBody(req: TransportRequest): { body?: string; contentType?: string } {
  if (req.json !== undefined && req.form !== undefined) {
    throw new WebError('HTTP_ERROR', `请求体同时提供了 json 与 form：${req.path}`);
  }
  if (req.json !== undefined) {
    return { body: JSON.stringify(req.json), contentType: 'application/json' };
  }
  if (req.form !== undefined) {
    return {
      body: encodeForm(req.form as Record<string, unknown>),
      contentType: 'application/x-www-form-urlencoded',
    };
  }
  return {};
}

/** 合并内容类型与业务头（业务头优先） */
function buildHeaders(
  contentType: string | undefined,
  extra: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  if (contentType) headers['content-type'] = contentType;
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value) headers[key] = value;
  }
  return Object.keys(headers).length ? headers : undefined;
}

/** 网络异常归一化（区分超时与其它失败） */
function toTransportError(error: unknown, path: string): WebError {
  const name = (error as { name?: string })?.name ?? '';
  if (name === 'AbortError' || /abort/i.test((error as Error)?.message ?? '')) {
    return new WebError('TIMEOUT', `请求超时：${path}`, { cause: error });
  }
  return new WebError('NETWORK', `请求失败：${(error as Error)?.message || path}`, {
    cause: error,
  });
}

/** 页面 fetch 的最小结构（便于单测注入） */
export interface PageFetchResponseLike {
  status: number;
  ok: boolean;
  text(): Promise<string>;
  url?: string;
}

/** 页面 fetch 签名 */
export type PageFetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<PageFetchResponseLike>;

/**
 * 页面内传输：在妙手页面（content script）里用页面 fetch 发起同源请求
 */
export class ContentScriptTransport implements WebTransport {
  constructor(
    private readonly fetchImpl: PageFetchLike = (url, init) =>
      fetch(url, init) as unknown as Promise<PageFetchResponseLike>,
    private readonly defaultTimeoutMs = DEFAULT_WEB_TIMEOUT_MS,
  ) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    assertWebPath(req.path);
    const url = withQuery(req.path, req.query);
    const { body, contentType } = buildBody(req);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      req.timeoutMs ?? this.defaultTimeoutMs,
    );
    try {
      const res = await this.fetchImpl(url, {
        method: req.method,
        headers: buildHeaders(contentType, req.headers),
        body,
        credentials: 'include',
        redirect: 'follow',
        signal: controller.signal,
      });
      return {
        status: res.status,
        ok: res.ok,
        text: await res.text(),
        url: res.url ?? url,
      };
    } catch (e) {
      throw toTransportError(e, req.path);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 页面桥发送函数（background 的 `erpFetchViaTab`） */
export type ErpBridgeSend = (req: ErpBridgeRequest) => Promise<ErpBridgeResult>;

/**
 * 后台传输：管理台 / 后台任务通过 background 注入妙手页面完成同源请求
 */
export class BackgroundBridgeTransport implements WebTransport {
  constructor(
    private readonly send: ErpBridgeSend,
    private readonly defaultTimeoutMs = DEFAULT_WEB_TIMEOUT_MS,
  ) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    assertWebPath(req.path);
    const { body, contentType } = buildBody(req);
    try {
      const result = await this.send({
        path: withQuery(req.path, req.query),
        method: req.method,
        headers: buildHeaders(contentType, req.headers),
        body,
        timeoutMs: req.timeoutMs ?? this.defaultTimeoutMs,
      });
      return { status: result.status, ok: result.ok, text: result.text, url: result.url };
    } catch (e) {
      throw toTransportError(e, req.path);
    }
  }
}

/** ego 页面对象（仅用到 fetch） */
export interface EgoPageLike {
  fetch(url: string, init?: RequestInit): Promise<PageFetchResponseLike>;
}

/**
 * ego 页面传输：在 ego 打开的妙手页面里运行同一客户端时使用
 */
export class EgoPageTransport implements WebTransport {
  constructor(
    private readonly page: EgoPageLike,
    private readonly origin = 'https://erp.91miaoshou.com',
    private readonly defaultTimeoutMs = DEFAULT_WEB_TIMEOUT_MS,
  ) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    assertWebPath(req.path);
    const url = new URL(withQuery(req.path, req.query), this.origin).toString();
    const { body, contentType } = buildBody(req);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      req.timeoutMs ?? this.defaultTimeoutMs,
    );
    try {
      const res = await this.page.fetch(url, {
        method: req.method,
        headers: buildHeaders(contentType, req.headers),
        body,
        signal: controller.signal,
      });
      return {
        status: res.status,
        ok: res.ok,
        text: await res.text(),
        url: res.url ?? url,
      };
    } catch (e) {
      throw toTransportError(e, req.path);
    } finally {
      clearTimeout(timer);
    }
  }
}
