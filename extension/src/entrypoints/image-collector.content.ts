/**
 * 网页图片收集入口：在任意网页的图片右上角叠加「FastMoss 搜图」「1688 以图搜图」按钮
 * - 仅对管理员（identity_role=ADMIN 且已授权）注入，普通用户看不到按钮
 * - 单层固定覆盖层（pointer-events: none），按钮按图片视口坐标定位
 * - IntersectionObserver 只跟踪可见图片；scroll / resize / MutationObserver 触发下一帧重排
 * - FastMoss 搜图：background 下载图片并在新标签页自动完成 FastMoss 图搜（复用其登录态）
 * - 1688 搜图：background 下载图片，打开首页并 hover 相机按钮粘贴图片完成图搜
 * - 小于 48px 的图片不注入，避免图标、间距图干扰阅读
 */
import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { sendMsg } from '@/shared/messaging';

/** 覆盖层宿主元素 id（避免同一页面重复注入） */
const HOST_ID = 'tk-image-collector-host';
/** 触发按钮的最小图片边长（px） */
const MIN_IMAGE_SIZE = 48;
/** 按钮尺寸（px） */
const BUTTON_SIZE = 20;
/** 按钮间距（px） */
const BUTTON_GAP = 2;
/** 角标整体宽度（FastMoss 搜图 + 1688 搜图两个按钮） */
const BADGE_WIDTH = BUTTON_SIZE * 2 + BUTTON_GAP;
/** 单页最多跟踪的图片数量，避免超大页面卡顿 */
const MAX_IMAGES = 800;

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  async main() {
    // 权限门禁：仅管理员且已授权时注入；插件版本落后于服务端时同样不注入
    const auth = await browser.storage.local.get(['identity_role', 'auth_token', 'update_notice']);
    if (auth.identity_role !== 'ADMIN' || !auth.auth_token) return;
    if (auth.update_notice) return;

    // 同一页面只注入一次
    if (document.getElementById(HOST_ID)) return;

    /** 图片元素 -> 角标容器（上传 + 搜图按钮） */
    const entries = new Map<HTMLImageElement, HTMLDivElement>();
    let rafId = 0;
    let scanQueued = false;
    let toastTimer: number | null = null;
    let disposed = false;

    // ---- 覆盖层（Shadow DOM 隔离，样式用内联写法规避站点 CSP） ----
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';

    const shadow = host.attachShadow({ mode: 'open' });

    const layerEl = document.createElement('div');
    layerEl.style.cssText = 'position:absolute;inset:0;pointer-events:none;';

    const toastEl = document.createElement('div');
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.style.cssText = [
      'position:fixed',
      'left:50%',
      'bottom:32px',
      'transform:translateX(-50%)',
      'max-width:70vw',
      'padding:8px 14px',
      'border-radius:8px',
      'background:rgba(17,24,39,.92)',
      'color:#fff',
      'font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
      'box-shadow:0 4px 16px rgba(0,0,0,.3)',
      'opacity:0',
      'transition:opacity .18s ease',
      'pointer-events:none',
      'z-index:1',
    ].join(';');

    shadow.append(layerEl, toastEl);
    document.documentElement.appendChild(host);

    /**
     * 显示底部提示条（3 秒后自动淡出）
     * @param text 提示文案
     */
    function toast(text: string): void {
      toastEl.textContent = text;
      toastEl.style.opacity = '1';
      if (toastTimer !== null) window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        toastEl.style.opacity = '0';
      }, 3000);
    }

    /**
     * FastMoss 搜图：background 下载图片字节，在搜索页标签自动完成图搜
     * @param img 图片元素
     * @param btn 触发搜图的按钮
     * @param after 结束后的回调（用于恢复按钮悬停可见状态）
     */
    async function searchImage(
      img: HTMLImageElement,
      btn: HTMLButtonElement,
      after?: () => void,
    ): Promise<void> {
      const url = img.currentSrc || img.src;
      if (!url || !/^(https?:|data:)/i.test(url)) {
        toast('该图片地址不支持搜图');
        return;
      }
      if (btn.disabled) return;
      btn.disabled = true;
      const originalColor = btn.style.background;
      btn.style.background = '#6b7280';
      toast('正在打开 FastMoss 搜图…');
      try {
        await sendMsg('fastmoss.imageSearch', { source_url: url });
        toast('已在新标签页完成 FastMoss 图搜');
      } catch (e) {
        toast(`搜图失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        btn.disabled = false;
        btn.style.background = originalColor || '#059669';
        after?.();
      }
    }

    /**
     * 1688 以图搜图：background 下载图片，打开首页并 hover 相机按钮粘贴图片完成图搜
     * @param img 图片元素
     * @param btn 触发搜图的按钮
     * @param after 结束后的回调（用于恢复按钮悬停可见状态）
     */
    async function searchOn1688(
      img: HTMLImageElement,
      btn: HTMLButtonElement,
      after?: () => void,
    ): Promise<void> {
      const url = img.currentSrc || img.src;
      // 1688 由服务端拉取该地址，data: 等本地地址无法被识别
      if (!url || !/^https?:\/\//i.test(url)) {
        toast('该图片地址不支持 1688 搜图');
        return;
      }
      if (btn.disabled) return;
      btn.disabled = true;
      const originalColor = btn.style.background;
      btn.style.background = '#6b7280';
      try {
        await sendMsg('imageSearch1688.open', { image_url: url });
        toast('已在新标签页完成 1688 图搜');
      } catch (e) {
        toast(`1688 搜图失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        btn.disabled = false;
        btn.style.background = originalColor || '#ff6a00';
        after?.();
      }
    }

    /**
     * 生成图片右上角的角标容器：FastMoss 搜图按钮 + 1688 搜图按钮
     * @param img 目标图片
     */
    function createBadge(img: HTMLImageElement): HTMLDivElement {
      const badge = document.createElement('div');
      badge.style.cssText = [
        'position:absolute',
        'left:0',
        'top:0',
        'display:flex',
        'gap:2px',
        'pointer-events:none',
        'opacity:0',
        'transition:opacity .12s ease',
      ].join(';');

      /**
       * 创建单个圆形角标按钮
       * @param title 悬停提示与无障碍标签
       * @param background 背景色
       * @param content 图标 SVG；asText 为 true 时作为纯文本展示
       * @param asText 是否以文字渲染（1688 品牌字标）
       */
      function makeButton(
        title: string,
        background: string,
        content: string,
        asText = false,
      ): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.style.cssText = [
          'width:20px',
          'height:20px',
          'padding:0',
          'display:flex',
          'align-items:center',
          'justify-content:center',
          'border:1px solid #fff',
          'border-radius:999px',
          `background:${background}`,
          'color:#fff',
          'box-shadow:0 1px 4px rgba(0,0,0,.4)',
          'cursor:pointer',
        ].join(';');
        if (asText) {
          btn.textContent = content;
          btn.style.font = '700 7px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
          btn.style.letterSpacing = '-.2px';
        } else {
          btn.innerHTML = content;
        }
        return btn;
      }

      const searchBtn = makeButton(
        'FastMoss 搜图',
        '#059669',
        '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">' +
        '<circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
        '<path d="M10.2 10.2 13.5 13.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      );
      const search1688Btn = makeButton(
        '1688 以图搜图',
        '#ff6a00',
        '1688',
        true,
      );
      badge.append(searchBtn, search1688Btn);

      /** 指针/焦点是否停留在图片或角标上 */
      let inside = false;
      let hideTimer: number | null = null;

      /**
       * 切换角标可见性；隐藏时同时关闭指针事件，避免透明按钮挡住图片点击
       * @param visible 是否显示
       */
      function setVisible(visible: boolean): void {
        badge.style.opacity = visible ? '1' : '0';
        badge.style.pointerEvents = visible ? 'auto' : 'none';
      }

      /** 鼠标移入图片或角标：立即显示 */
      function show(): void {
        inside = true;
        if (hideTimer !== null) {
          window.clearTimeout(hideTimer);
          hideTimer = null;
        }
        setVisible(true);
      }

      /** 鼠标移出图片或角标：延迟隐藏，留出移动到按钮的时间 */
      function hide(): void {
        inside = false;
        if (hideTimer !== null) window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(() => {
          hideTimer = null;
          if (!inside && !badge.querySelector('button:disabled')) setVisible(false);
        }, 150);
      }

      img.addEventListener('mouseenter', show);
      img.addEventListener('mouseleave', hide);
      badge.addEventListener('mouseenter', show);
      badge.addEventListener('mouseleave', hide);
      searchBtn.addEventListener('focus', show);
      searchBtn.addEventListener('blur', hide);
      search1688Btn.addEventListener('focus', show);
      search1688Btn.addEventListener('blur', hide);
      searchBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void searchImage(img, searchBtn, () => {
          if (!inside && !searchBtn.disabled) setVisible(false);
        });
      });
      search1688Btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void searchOn1688(img, search1688Btn, () => {
          if (!inside && !search1688Btn.disabled) setVisible(false);
        });
      });
      return badge;
    }

    /**
     * 按视口坐标重排角标；不可见或过小的图片隐藏角标
     */
    function sync(): void {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      entries.forEach((badge, img) => {
        const rect = img.getBoundingClientRect();
        const visible =
          img.isConnected &&
          rect.width >= MIN_IMAGE_SIZE &&
          rect.height >= MIN_IMAGE_SIZE &&
          rect.bottom > 0 &&
          rect.top < vh &&
          rect.right > 0 &&
          rect.left < vw;
        if (!visible) {
          badge.style.display = 'none';
          badge.style.opacity = '0';
          badge.style.pointerEvents = 'none';
          return;
        }
        badge.style.display = 'flex';
        // 贴图片右上角内侧，避免被页面滚动容器裁切
        const x = Math.min(rect.right - BADGE_WIDTH - 4, vw - BADGE_WIDTH - 4);
        const y = Math.max(rect.top + 4, 4);
        badge.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      });
    }

    /** 下一帧统一重排，避免滚动时高频计算 */
    function schedule(): void {
      if (disposed || rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (disposed) return;
        sync();
      });
    }

    /**
     * 注册图片：创建角标并开始观察可见性
     * @param img 图片元素
     */
    function register(img: HTMLImageElement): void {
      if (entries.has(img) || entries.size >= MAX_IMAGES) return;
      const badge = createBadge(img);
      layerEl.appendChild(badge);
      entries.set(img, badge);
      io.observe(img);
      schedule();
    }

    /**
     * 扫描页面中的图片（含新插入的节点）
     * @param root 扫描根节点
     */
    function scan(root: ParentNode = document): void {
      root.querySelectorAll('img').forEach((node) => register(node as HTMLImageElement));
    }

    const io = new IntersectionObserver(() => schedule(), {
      threshold: [0, 0.01, 0.5, 1],
    });

    // 滚动 / 窗口尺寸变化：下一帧重排
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    window.addEventListener('resize', schedule, { passive: true });

    // DOM 变化（懒加载、瀑布流、SPA 路由）：每帧最多补扫一次
    const mo = new MutationObserver(() => {
      if (scanQueued) return;
      scanQueued = true;
      window.requestAnimationFrame(() => {
        scanQueued = false;
        scan(document);
        schedule();
      });
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    scan(document);
    schedule();

    // 账号被降级或顶下线时立即移除按钮（重新以管理员登录后再刷新页面即可恢复）
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (!changes.identity_role && !changes.auth_token) return;
      void browser.storage.local.get(['identity_role', 'auth_token']).then((now) => {
        if (now.identity_role === 'ADMIN' && now.auth_token) return;
        disposed = true;
        mo.disconnect();
        io.disconnect();
        window.removeEventListener('scroll', schedule, true);
        window.removeEventListener('resize', schedule);
        entries.clear();
        host.remove();
      });
    });
  },
});
