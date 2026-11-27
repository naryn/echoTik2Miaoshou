/**
 * FastMoss 页面 content script（ISOLATED world）
 *
 * 为 background 提供三个能力：
 * - 读取页面捕获到的榜单接口调用（供适配器回放模板）
 * - 在页面上下文回放请求（经 MAIN world 桥，携带登录态）
 * - 读取页面 URL 中的筛选条件、探测登录状态
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { wrapHandler } from '@/shared/messaging';
import { dlog } from '@/modules/debug/log';
import { detectChallenge } from '@/modules/challenge/detector';
import { isImageSearchResultsReady, isImageSearchResultsUrl } from '@/modules/fastmoss/image-search';
import {
  FAST_MOSS_BRIDGE,
  type FastMossBridgeRequest,
  type FastMossBridgeResponse,
  type FastMossCapturedCall,
} from '@/shared/types/messages';
import type { RankingQuery } from '@/shared/types';

/** 从页面顶部国家选择器的可见文案解析站点，避免使用面板手工值。 */
function detectTopRegion(): string | undefined {
  // 单独检查顶部控制项，避免国家下拉菜单及页面正文的其它国家名称污染结果。
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(
    'button, [role="button"], [aria-label*="country" i], [aria-label*="region" i], [title*="country" i], [title*="region" i]',
  ))
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < 220 && rect.width < 420 && rect.height < 120;
    })
  const regions: Array<[string, RegExp]> = [
    ['US', /united states|美国/], ['MX', /mexico|墨西哥/], ['GB', /united kingdom|英国/],
    ['ID', /indonesia|印度尼西亚/], ['VN', /vietnam|越南/], ['TH', /thailand|泰国/],
    ['MY', /malaysia|马来西亚/], ['PH', /philippines|菲律宾/], ['SG', /singapore|新加坡/],
    ['BR', /brazil|巴西/], ['JP', /japan|日本/], ['KR', /south korea|韩国/],
    ['ALL', /global|全球/],
  ];
  for (const el of candidates) {
    const text = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
      .filter(Boolean).join(' ').toLowerCase();
    const region = regions.find(([, pattern]) => pattern.test(text))?.[0];
    if (region) return region;
  }
  return undefined;
}

export default defineContentScript({
  matches: ['https://www.fastmoss.com/*', 'https://*.fastmoss.com/*'],
  runAt: 'document_idle',
  main() {
    void browser.runtime
      .sendMessage({ type: 'cs.contentReady', payload: { site: 'fastmoss', url: location.href } })
      .catch(() => undefined);

    browser.runtime.onMessage.addListener((msg: { type?: string; payload?: unknown }, _sender, sendResponse) => {
      void route(msg).then(sendResponse);
      return true;
    });

    /**
     * 路由 background 下发消息
     * @param msg 消息信封
     */
    async function route(msg: { type?: string; payload?: unknown }): Promise<unknown> {
      switch (msg.type) {
        case 'fastmoss.readCapturedCalls':
          return wrapHandler<'fastmoss.readCapturedCalls'>(async () => {
            const calls = await bridge<FastMossCapturedCall[]>({ type: FAST_MOSS_BRIDGE.LIST });
            return { calls };
          })(undefined, null);
        case 'fastmoss.fetchApi':
          return wrapHandler<'fastmoss.fetchApi'>(async (payload) => {
            // MAIN world 回放后直接回传解析后的 JSON（不额外包一层 data）
            return bridge<unknown>({
              type: FAST_MOSS_BRIDGE.FETCH,
              method: payload.method ?? 'GET',
              url: payload.path,
              body: payload.body,
              headers: payload.headers,
            });
          })(msg.payload as { path: string; params?: Record<string, string | number>; method?: 'GET' | 'POST'; body?: unknown; headers?: Record<string, string> }, null);
        case 'fastmoss.readPageSelection':
          return wrapHandler<'fastmoss.readPageSelection'>(async () => readPageSelection())(undefined, null);
        case 'fastmoss.setShopSellerType':
          return wrapHandler<'fastmoss.setShopSellerType'>(async (payload) =>
            setShopSellerType(payload.label),
          )(msg.payload as { label: '跨境店' | '本土店' | '不限' }, null);
        case 'fastmoss.checkLogin':
          return wrapHandler<'fastmoss.checkLogin'>(async () => checkLogin())(undefined, null);
        case 'fastmoss.checkChallenge':
          return wrapHandler<'fastmoss.checkChallenge'>(async () => checkChallenge())(undefined, null);
        case 'fastmoss.runImageSearch':
          return wrapHandler<'fastmoss.runImageSearch'>(async (payload) => {
            try {
              return await runImageSearch(payload);
            } catch (e) {
              void dlog('fastmoss', '角标图搜失败', {
                url: location.href.slice(0, 160),
                error: e instanceof Error ? e.message : String(e),
              });
              showErrorToast(e instanceof Error ? e.message : String(e));
              throw e;
            }
          })(msg.payload as { content_base64: string; mime: string; filename: string }, null);
        default:
          return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: String(msg.type) } };
      }
    }

    /**
     * 通过 window.postMessage 桥与 MAIN world 通信
     * @param req 桥请求（nonce 自动生成）
     * @param timeoutMs 超时
     */
    function bridge<T>(req: Omit<FastMossBridgeRequest, 'nonce'>, timeoutMs = 20_000): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const expected: FastMossBridgeResponse['type'] =
          req.type === FAST_MOSS_BRIDGE.LIST ? FAST_MOSS_BRIDGE.LIST_RESULT : FAST_MOSS_BRIDGE.FETCH_RESULT;
        const timer = setTimeout(() => {
          cleanup();
          reject(Object.assign(new Error('FastMoss 页面桥超时（MAIN world 可能未注入）'), { code: 'RANKING_SOURCE_BAD_RESPONSE' }));
        }, timeoutMs);
        const onMessage = (event: MessageEvent): void => {
          if (event.origin !== location.origin) return;
          const data = event.data as FastMossBridgeResponse;
          if (!data || data.type !== expected || data.nonce !== nonce) return;
          cleanup();
          if (!data.ok) {
            reject(Object.assign(new Error(data.error ?? 'FastMoss 请求失败'), { code: 'RANKING_SOURCE_BAD_RESPONSE' }));
            return;
          }
          resolve(data.data as T);
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          window.removeEventListener('message', onMessage);
        };
        window.addEventListener('message', onMessage);
        window.postMessage({ ...req, nonce }, location.origin);
      });
    }

    /** 卖家类型筛选项文案 */
    type ShopSellerTypeLabel = '跨境店' | '本土店' | '不限';

    /** 判断元素是否有可见尺寸 */
    function isVisibleElement(el: HTMLElement): boolean {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
    }

    /** 简单延时 */
    async function sleep(ms: number): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, ms));
    }

    /** 轮询等待元素出现 */
    async function waitForElement<T>(finder: () => T | null, timeoutMs: number): Promise<T | null> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const found = finder();
        if (found) return found;
        await sleep(100);
      }
      return null;
    }

    /** 找到「卖家类型」筛选按钮 */
    function findSellerTypeButton(): HTMLButtonElement | null {
      return (
        [...document.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
          (btn.textContent ?? '').includes('卖家类型'),
        ) ?? null
      );
    }

    /** 找到下拉中目标选项 */
    function findSellerTypeOption(label: ShopSellerTypeLabel): HTMLElement | null {
      const nodes = [
        ...document.querySelectorAll<HTMLElement>(
          '[role^="menuitem"],[role="option"],[role="radio"],[data-radix-collection-item],button,li,div,label',
        ),
      ].filter((el) => {
        if (!isVisibleElement(el)) return false;
        const text = (el.textContent ?? '').replace(/\s+/g, '');
        return text === label || (text.startsWith(label) && text.length <= label.length + 3);
      });
      // 优先带 role 的选项，其次取末尾的可见节点
      return nodes.find((el) => el.getAttribute('role')) ?? nodes[nodes.length - 1] ?? null;
    }

    /** 派发指针事件，兼容 Radix 弹层 */
    function dispatchPointer(el: HTMLElement, type: 'pointerdown' | 'pointerup'): void {
      el.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          pointerId: 1,
          pointerType: 'mouse',
          button: 0,
          buttons: type === 'pointerdown' ? 1 : 0,
        }),
      );
    }

    /** 打开卖家类型下拉并选中目标值 */
    async function setShopSellerType(
      label: ShopSellerTypeLabel,
    ): Promise<{ applied: boolean; current: string; diagnostics?: string }> {
      for (let attempt = 0; attempt < 2; attempt++) {
        const button = await waitForElement(findSellerTypeButton, 2_000);
        if (!button) return { applied: false, current: '', diagnostics: '未找到“卖家类型”按钮' };
        if ((button.textContent ?? '').includes(label)) return { applied: true, current: label };

        // 不同版本 FastMoss 打开下拉的方式不一致，先 click 再 pointerdown
        button.click();
        let option = await waitForElement(() => findSellerTypeOption(label), 600);
        if (!option) {
          dispatchPointer(button, 'pointerdown');
          dispatchPointer(button, 'pointerup');
          option = await waitForElement(() => findSellerTypeOption(label), 1_500);
        }
        if (!option) {
          if (attempt === 1) {
            return {
              applied: false,
              current: (button.textContent ?? '').trim(),
              diagnostics: `未找到选项“${label}”`,
            };
          }
          await sleep(500);
          continue;
        }

        dispatchPointer(option, 'pointerdown');
        dispatchPointer(option, 'pointerup');
        option.click();

        const changed = await waitForElement(() => {
          const current = findSellerTypeButton();
          return current && (current.textContent ?? '').includes(label) ? current : null;
        }, 2_000);
        if (changed) return { applied: true, current: label };

        await sleep(500);
      }
      return {
        applied: false,
        current: (findSellerTypeButton()?.textContent ?? '').trim(),
        diagnostics: '选择后页面未切换',
      };
    }

    /**
     * 读取页面 URL 中的筛选条件（FastMoss 筛选主要靠 query 参数）
     * 实测：榜单页路径区分榜单（saleslist 畅销 / newProducts 新品 / hotlist 热销），
     * query 中 date_type=1/2/3 表示日/周/月，date_value 为周期值
     */
    function readPageSelection(): Partial<RankingQuery> {
      const sp = new URL(location.href).searchParams;
      const pick = (...keys: string[]): string | undefined => {
        for (const k of keys) {
          const v = sp.get(k);
          if (v) return v;
        }
        return undefined;
      };
      const region = detectTopRegion() ?? pick('region', 'country', 'countryCode', 'market');
      const dateTypeRaw = pick('date_type', 'dateType');
      const periodRaw = pick('period', 'time_type', 'timeType', 'dateRange', 'date_value', 'dateValue');
      // 分类：页面用 l1_cid / l2_cid / l3_cid，其中 l1_cid=all 表示全部分类
      const categoryRaw = pick('l3_cid', 'l2_cid', 'l1_cid', 'category_id', 'categoryId', 'cate_id', 'cateId', 'category');
      const categoryId = categoryRaw && categoryRaw !== 'all' ? categoryRaw : undefined;
      const sellerTypeRaw = pick('seller_type', 'sellerType');
      const sellerType = sellerTypeRaw === '1' || sellerTypeRaw === 'local'
        ? 'local'
        : sellerTypeRaw === '2' || sellerTypeRaw === 'cross-border'
          ? 'cross-border'
          : undefined;

      // 周期类型：优先枚举 date_type（1 日 / 2 周 / 3 月），否则按文本推断
      const byEnum: Record<string, RankingQuery['rankingType']> = { '1': 'daily', '2': 'weekly', '3': 'monthly' };
      const rankingType: RankingQuery['rankingType'] | undefined =
        (dateTypeRaw && byEnum[dateTypeRaw]) ||
        (/week/i.test(periodRaw ?? '')
          ? 'weekly'
          : /month/i.test(periodRaw ?? '')
            ? 'monthly'
            : periodRaw
              ? 'daily'
              : undefined);

      // 榜单变体：由页面路径决定（兼容 /zh/ 等语言前缀）
      const path = location.pathname;
      const rankingVariant = /newProducts/i.test(path)
        ? 'news-burst'
        : /hotlist/i.test(path)
          ? 'hot-sell'
          : /saleslist/i.test(path)
            ? 'top-sold'
            : /search/i.test(path)
              ? 'products'
              : undefined;

      // 周期值 → 表单使用的 yyyyMMdd（日榜）
      let periodStart: string | undefined;
      const pv = pick('date_value', 'dateValue');
      if (pv && /^\d{4}-\d{2}-\d{2}/.test(pv)) periodStart = pv.slice(0, 10).replace(/-/g, '');

      void dlog('fastmoss', '读取页面筛选', {
        url: location.href.slice(0, 120),
        region,
        dateTypeRaw,
        periodRaw,
        categoryId,
        sellerType,
        rankingVariant,
      });
      return {
        ...(region ? { region } : {}),
        ...(rankingType ? { rankingType } : {}),
        ...(rankingVariant ? { rankingVariant } : {}),
        ...(categoryId ? { categoryId } : {}),
        ...(sellerType ? { sellerType } : {}),
        ...(periodStart ? { periodStart } : {}),
      };
    }

    /**
     * 探测登录状态：页面上存在可见的「登录/注册」入口即视为未登录
     */
    function checkLogin(): { logged_in: boolean; evidence: string } {
      const text = (document.body?.innerText ?? '').slice(0, 4000);
      const loginHints = Array.from(document.querySelectorAll('button, a, span')).filter((el) => {
        const t = (el.textContent ?? '').trim();
        if (t.length > 12 || t.length === 0) return false;
        if (!/^(登录|登入|立即登录|Sign in|Log in)$/i.test(t)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (loginHints.length > 0) {
        return { logged_in: false, evidence: `页面存在可见登录入口（${loginHints.length} 个），判定未登录` };
      }
      if (/登录后查看|请先登录|登录即可/i.test(text)) {
        return { logged_in: false, evidence: '正文出现「登录后查看」类提示' };
      }
      return { logged_in: true, evidence: '未发现可见登录入口，判定已登录（启发式）' };
    }

    /**
     * 检测 FastMoss 的滑块/人机验证层。只提示用户完成验证，绝不尝试模拟拖动。
     */
    function checkChallenge(): { state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED'; evidence: string } {
      const bodyText = (document.body?.innerText ?? '').slice(0, 12_000);
      const strongChallengeSelector = [
        'iframe[src*="captcha" i]', 'iframe[src*="challenge" i]', 'iframe[src*="verify" i]',
        '[id*="captcha" i]', '[class*="captcha" i]', '[id*="geetest" i]', '[class*="geetest" i]',
        '[id*="verify" i]', '[class*="verify" i]',
      ].join(',');
      // "slider" 是常见布局类名，不能单独作为验证码依据；仅在同时出现验证文案时认定。
      const hasVisibleSlider = Array.from(document.querySelectorAll('[id*="slider" i], [class*="slider" i]'))
        .some((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      const hasVerificationText = /安全验证|人机验证|拖动滑块|完成验证|verify|captcha|security check/i.test(bodyText);
      const verdict = detectChallenge({
        url: location.href,
        title: document.title,
        hasChallengeIframe: document.querySelectorAll('iframe[src*="captcha" i], iframe[src*="challenge" i], iframe[src*="verify" i]').length > 0,
        hasCaptchaDom: document.querySelector(strongChallengeSelector) !== null || (hasVisibleSlider && hasVerificationText),
        bodyTextSample: bodyText,
      });
      return {
        state: verdict.state,
        evidence: verdict.matchedRules.length
          ? `FastMoss 页面命中验证规则：${verdict.matchedRules.join(', ')}`
          : '未发现滑块/人机验证层',
      };
    }

    /**
     * 轮询等待条件成立
     * @param check 条件函数
     * @param timeoutMs 超时
     * @param what 超时错误文案主语
     */
    async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`${what}超时，请刷新页面后重试`);
    }

    /** 查找文本完全匹配且可见的最小元素（图搜入口/搜索按钮文案定位） */
    function findVisibleByText(text: string, selector: string): HTMLElement | null {
      const matches = Array.from(document.querySelectorAll<HTMLElement>(selector))
        .filter((el) => (el.textContent ?? '').trim() === text)
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      // 取 DOM 中最深的匹配，避免点到包含同文案的外层容器
      return matches.find((el) => !matches.some((other) => other !== el && el.contains(other))) ?? null;
    }

    /** 图搜失败时在页面底部提示（用户此时正盯着本标签页） */
    function showErrorToast(text: string): void {
      const el = document.createElement('div');
      el.textContent = `FastMoss 搜图失败：${text}`;
      el.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:32px', 'transform:translateX(-50%)',
        'max-width:70vw', 'padding:8px 14px', 'border-radius:8px',
        'background:rgba(17,24,39,.92)', 'color:#fff',
        'font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
        'box-shadow:0 4px 16px rgba(0,0,0,.3)', 'z-index:2147483647',
      ].join(';');
      document.documentElement.appendChild(el);
      setTimeout(() => el.remove(), 6000);
    }

    /**
     * 自动完成图搜：开面板 → 注入图片文件（站点自行 COS 直传）→ 点搜索 → 等结果。
     * 实测 URL 参数 img_search_img_url 会被页面在面板未激活时清除，无法新标签直达，
     * 因此必须走页面自身上传控件；全程复用浏览器登录态，不接触任何凭证。
     * @param payload 图片字节（base64）与格式信息
     */
    async function runImageSearch(payload: {
      content_base64: string;
      mime: string;
      filename: string;
    }): Promise<{ done: true }> {
      if (!/\/e-commerce\/search/.test(location.pathname)) {
        throw new Error('当前不在 FastMoss 商品搜索页');
      }
      const challenge = checkChallenge();
      if (challenge.state !== 'CLEAR') {
        throw new Error('页面存在人机验证，请先完成验证后重试');
      }
      if (!checkLogin().logged_in) {
        throw new Error('FastMoss 未登录，请先登录后重试');
      }

      // 1. 打开图搜面板（已打开则跳过），等待隐藏上传控件出现
      let input = document.querySelector<HTMLInputElement>('input[type=file]');
      if (!input) {
        const entry = findVisibleByText('图搜同款', 'span,div,button,a');
        if (!entry) throw new Error('未找到「图搜同款」入口，请确认页面已加载完成');
        entry.click();
        await waitFor(() => !!document.querySelector('input[type=file]'), 10_000, '等待图搜面板');
        input = document.querySelector<HTMLInputElement>('input[type=file]');
      }
      if (!input) throw new Error('图搜上传控件未出现');

      // 2. 注入图片文件，触发站点自身上传（记录已有预览，避免把旧图误判为上传成功）
      const prevPreviewSrcs = new Set(
        Array.from(document.querySelectorAll<HTMLImageElement>('img[src*="/img_search/"], img[src^="blob:"]'))
          .map((img) => img.src),
      );
      const binary = atob(payload.content_base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], payload.filename, { type: payload.mime });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));

      // 3. 等待上传完成：出现新的预览图（COS img_search 或 blob 预览）
      await waitFor(() => {
        return Array.from(document.querySelectorAll<HTMLImageElement>('img[src*="/img_search/"], img[src^="blob:"]'))
          .some((img) => !prevPreviewSrcs.has(img.src));
      }, 30_000, '图片上传');

      // 4. 点击面板内「搜索」按钮
      const searchBtn = findVisibleByText('搜索', 'button');
      if (!searchBtn) throw new Error('未找到图搜「搜索」按钮');
      searchBtn.click();

      // 5. 等待图搜结果渲染（正文出现「图搜结果」）；URL 参数会先于结果写入，
      // 超时时若参数已在则视为搜索已触发（可能结果为空或渲染慢），不报错
      try {
        await waitFor(
          () => isImageSearchResultsReady(document.body?.innerText ?? ''),
          30_000,
          '等待图搜结果',
        );
      } catch (e) {
        if (!isImageSearchResultsUrl(location.href)) throw e;
      }

      void dlog('fastmoss', '角标图搜完成', { url: location.href.slice(0, 160) });
      return { done: true };
    }
  },
});
