/**
 * 商机中心 CDP 客户端（紫鸟浏览器远程调试端口）
 *
 * 服务端不接触 CDP；扩展装在普通 Chrome，直连紫鸟的调试端口读取商机中心页签：
 * 1. /json/version、/json/list 找到商机中心页面
 * 2. 页面自己发一次 lead/list 请求（带 X-Bogus 等签名），扩展捕获签名 URL 与请求头
 * 3. 在页面上下文复用签名 URL，只改 page_number 翻页，避免自行拼签名
 */
import {
  MARKET_PAGE_SIZE,
  MARKET_REQUEST_BODIES,
  extractLeadPage,
  keywordKey,
  normalizeMarketRow,
  type MarketHighPotentialRow,
  type MarketHotProductRow,
  type MarketKeywordRow,
  type MarketTab,
} from '@/modules/market/opportunity';
import type { MarketCdpTestResult } from '@/shared/types/messages';

/** 商机中心接口路径片段（捕获签名请求时匹配） */
const LEAD_LIST_PATH = '/seller_product_opportunity/seller/lead/list';
/** 页签识别：紫鸟里商机中心所在域名/路径 */
const MARKET_URL_HINTS = [
  'tiktokshopglobalselling',
  'seller_product_opportunity',
  'product-opportunity',
  'product_opportunity',
];

export interface MarketCdpTarget {
  id: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
}

export interface MarketCdpProbe {
  browser: string;
  targets: MarketCdpTarget[];
  target: MarketCdpTarget | null;
}

/** 是否为商机中心页面 */
export function isMarketCenterUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return MARKET_URL_HINTS.some((hint) => lower.includes(hint));
}

/**
 * 选择商机中心页签：优先 /product/opportunity 页面，避免命中同为
 * TikTok Shop 域名但不发 lead/list 请求的页面（如首页）。
 */
function pickMarketTarget(pages: MarketCdpTarget[]): MarketCdpTarget | null {
  const matched = pages.filter((page) => isMarketCenterUrl(page.url));
  return matched.find((page) => /\/product\/opportunity/i.test(page.url)) ?? matched[0] ?? null;
}

/** 去掉末尾斜杠 */
function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '');
}

async function fetchJson<T>(endpoint: string, path: string, timeoutMs = 8_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${normalizeEndpoint(endpoint)}${path}`, {
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测调试端口并定位商机中心页签
 * @param endpoint 调试地址，如 http://127.0.0.1:9222
 */
export async function probeMarketEndpoint(endpoint: string): Promise<MarketCdpProbe> {
  let version: { Browser?: string };
  try {
    version = await fetchJson<{ Browser?: string }>(endpoint, '/json/version');
  } catch (e) {
    throw new Error(
      `无法连接紫鸟调试端口（${normalizeEndpoint(endpoint)}）：${
        e instanceof Error ? e.message : String(e)
      }。请确认紫鸟以 --remote-debugging-port 启动`,
    );
  }
  const targets = await fetchJson<
    { id: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string }[]
  >(endpoint, '/json/list');
  const pages = targets
    .filter((target) => target.type === 'page' && target.webSocketDebuggerUrl)
    .map((target) => ({
      id: target.id,
      url: target.url,
      title: target.title,
      webSocketDebuggerUrl: target.webSocketDebuggerUrl!,
    }));
  const target = pickMarketTarget(pages);
  return { browser: version.Browser ?? '', targets: pages, target };
}

/** fetch 不允许设置的请求头（保留会让页面请求抛错） */
const BLOCKED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'origin',
  'referer',
  'cookie',
  'accept-encoding',
]);

/**
 * 过滤捕获到的请求头：去掉伪头与 fetch 禁止设置的头
 * @param headers CDP 捕获的请求头
 */
export function sanitizeCapturedHeaders(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers ?? {})) {
    const key = rawKey.toLowerCase();
    if (key.startsWith(':') || BLOCKED_HEADERS.has(key)) continue;
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}

/** 单条 CDP 命令默认超时 */
const CDP_COMMAND_TIMEOUT_MS = 30_000;

/** 最小 CDP 会话：命令应答 + 事件订阅 */
export class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (event) => {
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown };
      try {
        message = JSON.parse(String(event.data)) as typeof message;
      } catch {
        return;
      }
      if (message.method) {
        const set = this.listeners.get(message.method);
        if (set) for (const listener of set) listener(message.params);
        return;
      }
      if (message.id == null) return;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message ?? 'CDP 命令失败'));
      else entry.resolve(message.result);
    };
    ws.onclose = () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP 连接已断开'));
      }
      this.pending.clear();
    };
  }

  /** 建立 WebSocket 连接 */
  static connect(url: string, timeoutMs = 10_000): Promise<CdpSession> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('CDP WebSocket 连接超时，请确认紫鸟以 --remote-allow-origins=* 启动'));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new CdpSession(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接被拒绝，请确认紫鸟以 --remote-allow-origins=* 启动'));
      };
    });
  }

  /** 发送命令并等待应答 */
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('CDP 连接已断开'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, CDP_COMMAND_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 订阅事件，返回取消订阅函数 */
  on(method: string, listener: (params: unknown) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
    };
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    this.closed = true;
  }
}

/**
 * 让页面重新加载并捕获一次 lead/list 的签名请求
 * 只监听网络事件，不注入任何脚本到紫鸟内部。
 * 等到该请求加载完成后才返回，确保页面已初始化再复用签名 URL 翻页。
 */
export async function captureLeadListRequest(
  session: CdpSession,
  timeoutMs = 90_000,
): Promise<{ url: string; headers: Record<string, string> }> {
  const unsubscribers: (() => void)[] = [];
  const cleanup = (): void => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
  const found = new Promise<{ url: string; headers: Record<string, string> }>((resolve, reject) => {
    let captured: { url: string; headers: Record<string, string> } | null = null;
    let requestId: string | null = null;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('页面未发出商机中心接口请求，请确认商机中心已打开并完成登录'));
    }, timeoutMs);
    unsubscribers.push(
      session.on('Network.requestWillBeSent', (params) => {
        const payload = params as {
          requestId?: string;
          request?: { url?: string; method?: string; headers?: Record<string, unknown> };
        };
        const request = payload?.request;
        const url = String(request?.url ?? '');
        if (!url.includes(LEAD_LIST_PATH)) return;
        if (String(request?.method ?? '').toUpperCase() !== 'POST') return;
        requestId ??= payload.requestId ?? null;
        captured = { url, headers: sanitizeCapturedHeaders(request?.headers ?? {}) };
      }),
    );
    unsubscribers.push(
      session.on('Network.loadingFinished', (params) => {
        const payload = params as { requestId?: string };
        if (!captured || !requestId || payload?.requestId !== requestId) return;
        clearTimeout(timer);
        cleanup();
        resolve(captured);
      }),
    );
  });
  await session.send('Network.enable', {});
  await session.send('Page.enable', {});
  await session.send('Page.reload', { ignoreCache: false });
  return found;
}

/** 修改签名 URL 的页码参数（不存在时原样返回） */
export function withPageNumber(url: string, pageNumber: number): string {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has('page_number')) {
      parsed.searchParams.set('page_number', String(pageNumber));
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export interface LeadFetchResult {
  items: Record<string, unknown>[];
  total: number | null;
  status: number;
}

/**
 * 在页面上下文复用签名 URL 请求一页数据
 * @param session CDP 会话
 * @param signedUrl 页面自己发出的签名 URL
 * @param headers 捕获的请求头（含站点区域等）
 * @param body 请求体（页签参数）
 * @param pageNumber 页码
 */
export async function fetchLeadPage(
  session: CdpSession,
  signedUrl: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  pageNumber: number,
): Promise<LeadFetchResult> {
  const url = withPageNumber(signedUrl, pageNumber);
  const requestBody = { ...body, page_number: pageNumber, page_size: MARKET_PAGE_SIZE };
  const expression = `(async () => {
    try {
      const resp = await fetch(${JSON.stringify(url)}, {
        method: 'POST',
        credentials: 'include',
        headers: ${JSON.stringify(headers)},
        body: ${JSON.stringify(JSON.stringify(requestBody))}
      });
      return { status: resp.status, text: await resp.text() };
    } catch (e) {
      return { status: 0, text: String((e && e.message) || e) };
    }
  })()`;
  const evaluated = await session.send<{
    result?: { value?: { status?: number; text?: string } };
    exceptionDetails?: { text?: string };
  }>('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (evaluated.exceptionDetails) {
    throw new Error(`页面请求执行失败：${evaluated.exceptionDetails.text ?? '未知异常'}`);
  }
  const value = evaluated.result?.value;
  const status = Number(value?.status ?? 0);
  const raw = String(value?.text ?? '');
  if (status !== 200) {
    throw new Error(`商机中心接口返回 ${status || '网络错误'}${raw ? `：${raw.slice(0, 120)}` : ''}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('商机中心接口返回非 JSON 数据');
  }
  const page = extractLeadPage(parsed);
  if (page.code != null && page.code !== 0 && page.code !== 200 && !page.items.length) {
    throw new Error(`商机中心接口业务失败（code=${page.code}${page.message ? `：${page.message}` : ''}）`);
  }
  return { items: page.items, total: page.total, status };
}

/** 连接测试结果 */
export async function testMarketCdp(endpoint: string): Promise<MarketCdpTestResult> {
  const normalized = normalizeEndpoint(endpoint);
  try {
    const probe = await probeMarketEndpoint(normalized);
    if (!probe.target) {
      return {
        ok: false,
        browser: probe.browser,
        target_url: '',
        logged_in: null,
        endpoint: normalized,
        reason: '未找到商机中心页签，请先在紫鸟中打开商机中心页面',
      };
    }
    const session = await CdpSession.connect(probe.target.webSocketDebuggerUrl);
    try {
      const evaluated = await session.send<{
        result?: { value?: { title?: string; url?: string; text?: string } };
      }>('Runtime.evaluate', {
        expression:
          "(() => ({ title: document.title, url: location.href, text: (document.body && document.body.innerText || '').slice(0, 600) }))()",
        returnByValue: true,
      });
      const value = evaluated.result?.value;
      const url = String(value?.url ?? probe.target.url);
      const pageText = String(value?.text ?? '');
      const loginWall = /login|signin|passport/i.test(url) || /扫码登录|登录后查看|请先登录|Log in to continue/i.test(pageText);
      return {
        ok: true,
        browser: probe.browser,
        target_url: url,
        logged_in: loginWall ? false : true,
        endpoint: normalized,
      };
    } finally {
      session.close();
    }
  } catch (e) {
    return {
      ok: false,
      browser: '',
      target_url: '',
      logged_in: null,
      endpoint: normalized,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 一次商机中心同步的归一化结果 */
export interface MarketCollection {
  keywords: MarketKeywordRow[];
  high_potential: MarketHighPotentialRow[];
  hot_products: MarketHotProductRow[];
  warnings: string[];
  is_complete: boolean;
  source_url: string;
  captured_at: string;
}

export interface MarketCollectOptions {
  /** 站点，仅写入快照；请求站点由页面自身请求头决定 */
  region: string;
  /** 每类页签最多翻页数（默认 12） */
  maxPages?: number;
  /** 热销卡片少于该数量时额外抓取全部 202（默认 20，0 表示不补抓） */
  hotProductMin?: number;
}

/** 关键词页签最多翻页数：实测单页约 90 条 */
const KEYWORD_MAX_PAGES = 3;

/**
 * 连接紫鸟并抓取热词 + 高潜力商品 + 热销商品
 * 单个页签失败只记录警告，不中断其它页签。
 */
export async function collectMarketFromCdp(
  endpoint: string,
  options: MarketCollectOptions,
): Promise<MarketCollection> {
  const probe = await probeMarketEndpoint(endpoint);
  if (!probe.target) {
    throw new Error('未找到商机中心页签，请先在紫鸟中打开商机中心页面');
  }
  const session = await CdpSession.connect(probe.target.webSocketDebuggerUrl);
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 12, 40));
  const warnings: string[] = [];
  const keywords = new Map<string, MarketKeywordRow>();
  const highPotential = new Map<string, MarketHighPotentialRow>();
  const hotProducts = new Map<string, MarketHotProductRow>();

  const addKeyword = (row: MarketKeywordRow): void => {
    const key = keywordKey(row.keyword);
    if (!key) return;
    const previous = keywords.get(key);
    // 同一关键词同时出现在热门与未发掘页签时保留热门
    if (!previous || (previous.list_kind === 'undiscovered' && row.list_kind === 'hot')) {
      keywords.set(key, row);
    }
  };

  try {
    const signed = await captureLeadListRequest(session);

    const collectTab = async (tab: MarketTab, pageLimit: number): Promise<number> => {
      let fetched = 0;
      for (let page = 1; page <= pageLimit; page++) {
        const result = await fetchLeadPage(
          session,
          signed.url,
          signed.headers,
          MARKET_REQUEST_BODIES[tab],
          page,
        );
        const offset = (page - 1) * MARKET_PAGE_SIZE;
        for (let index = 0; index < result.items.length; index++) {
          const normalized = normalizeMarketRow(tab, result.items[index]!, offset + index + 1);
          if (!normalized) continue;
          if (normalized.kind === 'keyword') addKeyword(normalized.row);
          else if (normalized.kind === 'high_potential') highPotential.set(normalized.row.lead_id, normalized.row);
          else hotProducts.set(normalized.row.lead_id, normalized.row);
        }
        fetched += result.items.length;
        if (result.items.length < MARKET_PAGE_SIZE) break;
        if (result.total != null && page * MARKET_PAGE_SIZE >= result.total) break;
      }
      return fetched;
    };

    // 高潜力商品
    try {
      const fetched = await collectTab('high_potential', maxPages);
      if (!fetched) warnings.push('高潜力商品为空，请确认商机中心已登录且站点正确');
    } catch (e) {
      warnings.push(`高潜力商品同步失败：${e instanceof Error ? e.message : String(e)}`);
    }

    // 热门搜索关键词（同页混有 201/202）
    try {
      const fetched = await collectTab('hot_keywords', Math.min(maxPages, KEYWORD_MAX_PAGES));
      if (!fetched) warnings.push('热门搜索关键词为空');
    } catch (e) {
      warnings.push(`热门搜索关键词同步失败：${e instanceof Error ? e.message : String(e)}`);
    }

    // 未发掘关键词
    try {
      await collectTab('undiscovered_keywords', Math.min(maxPages, KEYWORD_MAX_PAGES));
    } catch (e) {
      warnings.push(`未发掘关键词同步失败：${e instanceof Error ? e.message : String(e)}`);
    }

    // 热销卡片不足时补抓全部 202
    const hotProductMin = options.hotProductMin ?? 20;
    if (hotProducts.size < hotProductMin) {
      try {
        await collectTab('all_hot_products', maxPages);
      } catch (e) {
        warnings.push(`热销商品同步失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally {
    session.close();
  }

  return {
    keywords: [...keywords.values()],
    high_potential: [...highPotential.values()],
    hot_products: [...hotProducts.values()],
    warnings,
    is_complete: warnings.length === 0,
    source_url: probe.target.url,
    captured_at: new Date().toISOString(),
  };
}
