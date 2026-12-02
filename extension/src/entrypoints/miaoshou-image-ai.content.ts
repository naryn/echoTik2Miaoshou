/**
 * 妙手 ERP 商品编辑页：商品图 AI 重新生成。
 *
 * 交互（与用户确认过的方案一致）：
 * 1. 「产品图片」「SKU 图片」「商品描述图」每张图右下角有一枚 AI 角标，点开小窗填写生成文案（预填商品标题模板）；
 * 2. 提交后是异步任务，角标显示「排队中 / 生成中 / 待确认 / 失败」；
 * 3. 顶部「AI 图片生成」按钮打开任务面板，可一次看全部图片的生成前后对比；
 * 4. 对比满意点「确认替换」才写回妙手（点图片上传图标→本地图片选择器→DataTransfer 注入），
 *    效果差就点「重新生成」，替换后短时间内可撤销。
 *
 * 定位策略不依赖构建产物类名之外的文案：产品图片按 `.product-picture-list`、SKU 图片按
 * `.sku-picture-list` 定位，槽位按 `<img src>` 与序号对应，Vue 重渲染后由 MutationObserver 重新贴角标。
 */
import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { sendMsg } from '@/shared/messaging';
import { dlog } from '@/modules/debug/log';
import type { ImageGenApiMode, ImageGenConfig, ImageGenTask } from '@/shared/types/image-gen';
import { channelForMode, IMAGE_ASPECT_RATIOS } from '@/shared/types/image-gen';

/** 角标容器 class（贴在每张图片上） */
const TILE_LAYER_CLASS = 'etm-ai-tile';
/** 顶部入口按钮 class */
const ENTRY_CLASS = 'etm-ai-entry';
/** 样式表 ID */
const STYLE_ID = 'etm-ai-style';
/** 面板宿主 ID */
const PANEL_HOST_ID = 'etm-ai-panel-host';
/** 文案小窗宿主 ID */
const PROMPT_HOST_ID = 'etm-ai-prompt-host';
/** 轻提示宿主 ID */
const TOAST_HOST_ID = 'etm-ai-toast-host';
/** 扫描节流 */
const SCAN_DEBOUNCE_MS = 300;
/** 任务轮询间隔 */
const POLL_MS = 3000;
/** 等待上传完成的超时 */
const UPLOAD_TIMEOUT_MS = 25_000;

/** 角标状态 */
type BadgeState = 'none' | 'queued' | 'running' | 'done' | 'failed' | 'replaced';

/** 槽位类型：产品图片 / SKU 图片 / 商品描述图 */
type SlotKind = 'product' | 'sku' | 'desc';

/** 页面图片槽位 */
interface Slot {
  kind: SlotKind;
  index: number;
  /** 展示名（第 1 张 / SKU 图 1 / 描述图 1） */
  label: string;
  /** 图片地址，同时作为任务关联键 */
  src: string;
  /** 图片格（产品图片 / SKU 图片 / 描述图缩略图） */
  tile?: HTMLElement;
}

/** 已替换记录（用于撤销） */
interface ReplacedMemo {
  /** 替换前的原图地址 */
  originalUrl: string;
  /** 替换后的新图地址（页面回写后的 src） */
  replacedUrl: string;
  at: number;
}

/** 生成面板的样式（放在页面主文档，作用于角标与顶部入口） */
const PAGE_STYLE = `
.${TILE_LAYER_CLASS} { position: absolute; inset: 0; pointer-events: none; z-index: 6; }
.${TILE_LAYER_CLASS} .etm-ai-btn,
.${TILE_LAYER_CLASS} .etm-ai-badge { pointer-events: auto; }
.${TILE_LAYER_CLASS} .etm-ai-btn {
  position: absolute; top: 50%; right: 4px; height: 17px; padding: 0 5px;
  transform: translateY(-50%);
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 8px; cursor: pointer; white-space: nowrap;
  background: rgba(37,99,235,.92); color: #fff; font: 600 9px/1 -apple-system, "PingFang SC", system-ui, sans-serif;
  box-shadow: 0 2px 6px rgba(15,23,42,.35); opacity: 1; transition: opacity .15s, transform .15s;
}
.${TILE_LAYER_CLASS} .etm-ai-btn:hover { opacity: 1; transform: translateY(-50%) scale(1.08); }
.${TILE_LAYER_CLASS} .etm-ai-badge {
  position: absolute; top: calc(50% + 16px); right: 4px; max-width: calc(100% - 32px);
  padding: 2px 6px; border-radius: 9px; cursor: pointer; white-space: nowrap;
  font: 600 10px/1.5 -apple-system, "PingFang SC", system-ui, sans-serif;
  box-shadow: 0 2px 6px rgba(15,23,42,.24); border: none;
}
.${TILE_LAYER_CLASS} .etm-ai-badge[data-state="queued"],
.${TILE_LAYER_CLASS} .etm-ai-badge[data-state="running"] { background: #fef3c7; color: #92400e; }
.${TILE_LAYER_CLASS} .etm-ai-badge[data-state="done"] { background: #2563eb; color: #fff; animation: etm-ai-pulse 1.6s ease-in-out infinite; }
.${TILE_LAYER_CLASS} .etm-ai-badge[data-state="failed"] { background: #b91c1c; color: #fff; }
.${TILE_LAYER_CLASS} .etm-ai-badge[data-state="replaced"] { background: #16a34a; color: #fff; }
@keyframes etm-ai-pulse { 0%,100% { opacity: 1; } 50% { opacity: .62; } }
.${ENTRY_CLASS} { display: inline-flex; align-items: center; gap: 4px; }
.${ENTRY_CLASS} .etm-ai-entry-count {
  min-width: 14px; height: 14px; padding: 0 3px; border-radius: 7px; background: #2563eb; color: #fff;
  font: 600 10px/14px -apple-system, "PingFang SC", system-ui, sans-serif; text-align: center;
}
`;

/** 任务面板模板 */
const PANEL_HTML = `
<style>
  :host { all: initial; }
  .mask { position: fixed; inset: 0; background: rgba(15,23,42,.45); z-index: 2147483646;
    display: flex; align-items: center; justify-content: center;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: 960px; max-width: calc(100vw - 32px); max-height: 92vh; display: flex; flex-direction: column;
    background: #fff; color: #0f172a; border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,.3); overflow: hidden; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 12px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  .hint { color: #64748b; font-size: 12px; margin-left: 8px; font-weight: 400; }
  .head-actions { display: flex; align-items: center; gap: 8px; }
  .body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 14px 16px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
  .item { border: 1px solid #e5eaf1; border-radius: 9px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .item.focus { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37,99,235,.15); }
  .shots { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .shot { position: relative; border-radius: 6px; overflow: hidden; background: #f1f5f9; aspect-ratio: 1 / 1; }
  .shot img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .shot span { position: absolute; left: 0; top: 0; padding: 1px 5px; border-radius: 0 0 6px 0;
    background: rgba(15,23,42,.62); color: #fff; font-size: 10px; }
  .shot.empty::after { content: attr(data-empty); position: absolute; inset: 0; display: flex;
    align-items: center; justify-content: center; color: #94a3b8; font-size: 11px; text-align: center; padding: 8px; }
  .meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
  .state { font-weight: 600; }
  .state[data-state="queued"], .state[data-state="running"] { color: #b45309; }
  .state[data-state="done"] { color: #1d4ed8; }
  .state[data-state="failed"] { color: #b91c1c; }
  .state[data-state="replaced"] { color: #15803d; }
  .err { color: #b91c1c; font-size: 11px; line-height: 1.4; word-break: break-all; }
  .ops { display: flex; flex-wrap: wrap; gap: 6px; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px;
    padding: 5px 10px; font-size: 12px; cursor: pointer; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn.ghost { border-color: transparent; color: #64748b; }
  .btn.ghost:hover { background: #f1f5f9; }
  .btn[disabled] { opacity: .5; cursor: not-allowed; }
  .empty-all { text-align: center; color: #94a3b8; padding: 40px 0; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px; border-top: 1px solid #eef2f7; }
</style>
<div class="mask">
  <div class="card" role="dialog" aria-modal="true" aria-label="AI 商品图生成">
    <header>
      <h3>AI 商品图生成<span class="hint">生成与替换解耦：确认满意后再替换，可撤销</span></h3>
      <div class="head-actions"><button class="btn close" type="button">关闭</button></div>
    </header>
    <div class="body"><div class="grid"></div></div>
    <footer><button class="btn ghost close2" type="button">收起</button></footer>
  </div>
</div>`;

/** 文案小窗模板 */
const PROMPT_HTML = `
<style>
  :host { all: initial; }
  .mask { position: fixed; inset: 0; background: rgba(15,23,42,.5); z-index: 2147483647;
    display: flex; align-items: center; justify-content: center;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: 620px; max-width: calc(100vw - 32px); max-height: 90vh; display: flex; flex-direction: column;
    background: #fff; color: #0f172a; border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,.3); overflow: hidden; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  .body { padding: 12px 16px; overflow: auto; }
  .thumbs { display: flex; gap: 10px; margin-bottom: 10px; }
  .thumb { width: 96px; height: 96px; border: 1px solid #e5eaf1; border-radius: 6px; overflow: hidden; background: #f8fafc; }
  .thumb img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .field { margin-bottom: 10px; }
  .field > label { display: block; font-weight: 600; margin-bottom: 4px; font-size: 12px; }
  textarea, input, select { width: 100%; box-sizing: border-box; border: 1px solid #e2e8f0; border-radius: 6px;
    padding: 7px 9px; font: inherit; font-size: 12px; color: #334155; background: #fff; }
  textarea { min-height: 110px; resize: vertical; }
  textarea:focus, input:focus, select:focus { outline: none; border-color: #93c5fd; }
  .row { display: flex; gap: 10px; }
  .row > .field { flex: 1; }
  details.setting { margin-top: 6px; border-top: 1px dashed #e5eaf1; padding-top: 8px; }
  details.setting summary { cursor: pointer; color: #2563eb; font-size: 12px; font-weight: 600; }
  .status { font-size: 12px; margin-top: 6px; color: #0f766e; }
  .status.err { color: #b91c1c; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px; border-top: 1px solid #eef2f7; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px; padding: 6px 13px; font-size: 12px; cursor: pointer; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn[disabled] { opacity: .55; cursor: not-allowed; }
</style>
<div class="mask">
  <div class="card" role="dialog" aria-modal="true" aria-label="AI 重新生成图片">
    <header><h3>AI 重新生成这张图</h3><button class="btn close" type="button">✕</button></header>
    <div class="body">
      <div class="thumbs"><div class="thumb"><img class="ref-img" alt="原图"></div></div>
      <div class="field">
        <label>生成文案（告诉模型要什么样的图）</label>
        <textarea class="prompt-input"></textarea>
      </div>
      <div class="field">
        <label>补充信息（可选，会追加到生成文案后面）</label>
        <textarea class="extra-input" rows="3" placeholder="补充商品真实信息：材质、尺寸、配件、适用场景、目标人群，以及必须保留或不要出现的元素"></textarea>
      </div>
      <div class="row">
        <div class="field">
          <label>画面比例</label>
          <select class="aspect-select"></select>
        </div>
      </div>
      <details class="setting">
        <summary>生成源设置（Sub2API / GPTChart2API / Google Flow）</summary>
        <div class="row" style="margin-top:8px">
          <div class="field">
            <label>生成通道</label>
            <select class="mode-select">
              <option value="sub2api">Sub2API（OpenAI 兼容）</option>
              <option value="gpt-chart">GPTChart2API</option>
              <option value="flow-web">Google Flow 网页桥接</option>
            </select>
          </div>
          <div class="field">
            <label>模型（Flow 通道忽略）</label>
            <input class="model-input" type="text" placeholder="gpt-image-1" />
          </div>
        </div>
        <div class="field">
          <label>网关 / 桥接地址</label>
          <input class="base-input" type="text" placeholder="切换通道会自动套用，也可手动改" />
        </div>
        <div class="field">
          <label>API Key / 桥接令牌</label>
          <input class="key-input" type="password" placeholder="Sub2API/Flow 已预置；GPTChart2API 请自行填写" />
        </div>
        <div class="field flow-only" hidden>
          <label>Flow 项目地址（可选）</label>
          <input class="project-input" type="text" placeholder="留空使用桥接服务默认项目" />
        </div>
        <div class="status setting-status"></div>
      </details>
      <div class="status task-status"></div>
    </div>
    <footer>
      <button class="btn test-btn" type="button">保存并测试连接</button>
      <button class="btn primary submit-btn" type="button">开始生成</button>
      <button class="btn cancel-btn" type="button">取消</button>
    </footer>
  </div>
</div>`;

/** 轻提示模板 */
const TOAST_HTML = `
<style>
  .toast { position: fixed; top: 24px; left: 50%; transform: translateX(-50%); z-index: 2147483647;
    display: flex; align-items: center; gap: 10px; padding: 10px 14px; max-width: 70vw;
    background: #0f172a; color: #fff; border-radius: 8px;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    box-shadow: 0 8px 24px rgba(15,23,42,.28); opacity: 0; transition: opacity .18s; }
  .toast.show { opacity: 1; }
  .dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: #22c55e; }
  .toast.warn .dot { background: #f59e0b; }
  .toast.err .dot { background: #ef4444; }
  .msg { flex: 1; }
  .act { border: 1px solid rgba(255,255,255,.4); background: transparent; color: #fff;
    border-radius: 5px; padding: 2px 8px; cursor: pointer; font-size: 12px; }
  .close { all: unset; cursor: pointer; color: #94a3b8; font-size: 14px; line-height: 1; }
  .close:hover { color: #fff; }
</style>
<div class="toast"><span class="dot"></span><span class="msg"></span><button class="act" type="button" hidden></button><button class="close" type="button" aria-label="关闭">✕</button></div>
`;

/** 扩展被重载后旧 content script 的运行时上下文失效 */
function isContextInvalidated(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Extension context invalidated|context invalidated/i.test(message);
}

/** 当前 content script 是否仍能访问扩展运行时 */
function extensionAlive(): boolean {
  try {
    return !!browser?.runtime?.id;
  } catch {
    return false;
  }
}

/** 简单延时 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 元素是否可见 */
function isVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** 轮询等待条件成立 */
async function waitFor<T>(probe: () => T | null, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(150);
  }
}

/** dataURL → File */
function dataUrlToFile(dataUrl: string, fileName: string): File {
  const [head, body] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/png';
  const binary = atob(body ?? '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new File([bytes.buffer as ArrayBuffer], fileName, { type: mime });
}

/** 任务状态 → 角标文案 */
function badgeText(state: BadgeState): string {
  switch (state) {
    case 'queued':
      return '排队中';
    case 'running':
      return '生成中';
    case 'done':
      return '待确认';
    case 'failed':
      return '失败';
    case 'replaced':
      return '已替换';
    default:
      return '';
  }
}

/** 任务 → 角标状态 */
function badgeState(task?: ImageGenTask): BadgeState {
  if (!task) return 'none';
  if (task.status === 'queued') return 'queued';
  if (task.status === 'running') return 'running';
  if (task.status === 'done') return 'done';
  if (task.status === 'failed') return 'failed';
  return 'none';
}

export default defineContentScript({
  matches: ['https://erp.91miaoshou.com/*'],
  allFrames: true,
  runAt: 'document_idle',
  main() {
    /** 任务列表缓存：槽位唯一键（kind:index）→ 最新任务 */
    let tasksByRef = new Map<string, ImageGenTask>();
    /** 生成结果缓存：taskId → dataUrl */
    const resultCache = new Map<string, string>();
    /** 已替换记录：槽位 key → 替换信息（用于撤销） */
    const replacedSlots = new Map<string, ReplacedMemo>();
    /** 面板/小窗宿主 */
    let panelHost: HTMLElement | null = null;
    let promptHost: HTMLElement | null = null;
    let toastHost: HTMLElement | null = null;
    /** 小窗当前编辑的槽位 */
    let promptSlot: Slot | null = null;
    /** 是否聚焦某张图（从角标打开面板时高亮） */
    let focusKey: string | null = null;
    /** 面板内容签名（避免无变化时重复重建 DOM） */
    let panelSignature = '';
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let lastPageUrl = location.href;

    void dlog('miaoshou', '商品图 AI 生成脚本已加载', {
      frame: window.top === window ? 'top' : 'iframe',
    });

    document.addEventListener('visibilitychange', () => scheduleScan());
    new MutationObserver(() => scheduleScan()).observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    void boot();

    async function boot(): Promise<void> {
      injectPageStyle();
      scheduleScan();
      pollTimer = setInterval(() => void poll(), POLL_MS);
      await poll();
    }

    function scheduleScan(): void {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scan();
      }, SCAN_DEBOUNCE_MS);
    }

    /** 注入页面级样式（角标与入口按钮） */
    function injectPageStyle(): void {
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = PAGE_STYLE;
      document.head.appendChild(style);
    }

    /** 「产品图片」区域 */
    function productPictureList(): HTMLElement | null {
      const panes = Array.from(document.querySelectorAll<HTMLElement>('.scroll-menu-pane'));
      const pane = panes.find((p) =>
        /产品图片/.test(p.querySelector('.scroll-menu-pane__label')?.textContent ?? ''),
      );
      const list = (pane ?? document).querySelector<HTMLElement>('.product-picture-list');
      return list;
    }

    /** 产品图片槽位 */
    function collectProductSlots(): Slot[] {
      const list = productPictureList();
      if (!list) return [];
      return Array.from(list.querySelectorAll<HTMLElement>('.product-picture-item'))
        .map((tile, index) => ({
          kind: 'product' as const,
          index,
          label: `第 ${index + 1} 张`,
          tile,
          src: tile.querySelector('img')?.src ?? '',
        }))
        .filter((slot) => !!slot.src);
    }

    /** SKU 图片列表（销售属性/SKU信息区域） */
    function skuPictureList(): HTMLElement | null {
      const panes = Array.from(document.querySelectorAll<HTMLElement>('.scroll-menu-pane'));
      const pane = panes.find((p) =>
        /销售属性\s*\/\s*SKU|SKU信息/.test(p.querySelector('.scroll-menu-pane__label')?.textContent ?? ''),
      );
      return (pane ?? document).querySelector<HTMLElement>('.sku-picture-list');
    }

    /** SKU 图片槽位 */
    function collectSkuSlots(): Slot[] {
      const list = skuPictureList();
      if (!list) return [];
      return Array.from(list.querySelectorAll<HTMLElement>('.product-picture-item'))
        .map((tile, index) => {
          const name = tile.querySelector<HTMLElement>('.product-picture-item-name')?.textContent?.trim();
          return {
            kind: 'sku' as const,
            index,
            label: name ? `SKU·${name}` : `SKU 图 ${index + 1}`,
            tile,
            src: tile.querySelector('img')?.src ?? '',
          };
        })
        .filter((slot) => !!slot.src);
    }

    /** 描述图缩略图列表（TinyMCE 右侧图片预览栏） */
    function descPictureList(): HTMLElement | null {
      return document.querySelector<HTMLElement>('.picture-draggable-list');
    }

    /** 商品描述图片槽位：取右侧缩略图栏的图片格，与产品/SKU 图共用角标与上传链路 */
    function collectDescSlots(): Slot[] {
      const list = descPictureList();
      if (!list) return [];
      return Array.from(list.querySelectorAll<HTMLElement>('.product-picture-item'))
        .map((tile, index) => ({
          kind: 'desc' as const,
          index,
          label: `描述图 ${index + 1}`,
          tile,
          src: tile.querySelector('img')?.src ?? '',
        }))
        .filter((slot) => !!slot.src);
    }

    /** 所有带图片格的槽位（产品图片 + SKU 图片 + 描述图缩略图，共用角标与上传逻辑） */
    function collectTileSlots(): Slot[] {
      return [...collectProductSlots(), ...collectSkuSlots(), ...collectDescSlots()];
    }

    /** 当前所有图片槽位 */
    function collectSlots(): Slot[] {
      return collectTileSlots();
    }

    /** 槽位唯一键 */
    function slotKey(slot: Slot): string {
      return `${slot.kind}:${slot.index}`;
    }

    /** 任务对应的槽位唯一键（兼容无 slot_kind 的旧任务，默认按产品图处理） */
    function taskSlotKey(task: ImageGenTask): string {
      return `${task.slot_kind ?? 'product'}:${task.slot_index}`;
    }

    /** 商品标题（用于预填生成文案） */
    function productTitle(): string {
      const labels = Array.from(
        document.querySelectorAll<HTMLElement>('.jx-form-item__label span, .el-form-item__label span'),
      ).filter((el) => el.children.length === 0 && /^(产品标题|商品标题)$/.test((el.textContent ?? '').trim()));
      for (const label of labels) {
        const input = label.closest('.jx-form-item, .el-form-item')?.querySelector('input');
        const value = input?.value?.trim();
        if (value) return value;
      }
      return '';
    }

    /** 默认生成文案 */
    function defaultPrompt(): string {
      const title = productTitle();
      const subject = title ? `商品：${title}。` : '';
      return `参考原图，保持主体产品的形状、颜色、材质、结构、LOGO 与细节完全一致，不要新增或缺少部件。${subject}优化画面质量：背景干净简洁、光线柔和均匀、产品居中完整无裁切、影棚级清晰质感，适合电商主图。`;
    }

    /** 当前槽位是否处于「已替换」状态（10 分钟内且页面 src 仍是替换后的图） */
    function replacedMemoOf(slot: Slot): ReplacedMemo | undefined {
      const memo = replacedSlots.get(slotKey(slot));
      if (!memo) return undefined;
      if (Date.now() - memo.at > 10 * 60_000) return undefined;
      return memo.replacedUrl === slot.src ? memo : undefined;
    }

    /** 每张图贴角标；并在「产品图片」操作栏插入入口按钮 */
    function scan(): void {
      if (!extensionAlive()) return;
      if (location.href !== lastPageUrl) {
        lastPageUrl = location.href;
        replacedSlots.clear();
        resultCache.clear();
      }
      for (const slot of collectTileSlots()) ensureTileLayer(slot);
      ensureEntryButton();
      if (panelHost) renderPanel();
    }

    /** 刷新角标状态 */
    function paintBadge(badge: HTMLButtonElement, state: BadgeState, task?: ImageGenTask): void {
      if (state === 'none') {
        badge.hidden = true;
        return;
      }
      badge.hidden = false;
      badge.dataset.state = state;
      badge.textContent = badgeText(state);
      badge.title =
        state === 'failed'
          ? `生成失败：${task?.error ?? '未知原因'}（点击查看）`
          : state === 'done'
            ? '生成完成，点击查看前后对比'
            : state === 'replaced'
              ? '已替换，可在面板里撤销'
              : 'AI 正在处理这张图';
    }

    function ensureTileLayer(slot: Slot): void {
      const { tile } = slot;
      if (!tile) return;
      const style = window.getComputedStyle(tile);
      if (style.position === 'static') tile.style.position = 'relative';
      let layer = tile.querySelector<HTMLElement>(`.${TILE_LAYER_CLASS}`);
      if (!layer) {
        layer = document.createElement('div');
        layer.className = TILE_LAYER_CLASS;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'etm-ai-btn';
        btn.textContent = 'AI 重绘';
        btn.title = 'AI 重新生成这张图';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const current = collectTileSlots().find((s) => s.tile === tile) ?? slot;
          void openPrompt(current);
        });
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'etm-ai-badge';
        badge.hidden = true;
        badge.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const current = collectTileSlots().find((s) => s.tile === tile) ?? slot;
          focusKey = slotKey(current);
          openPanel();
        });
        layer.append(btn, badge);
        tile.appendChild(layer);
      }
      const badge = layer.querySelector<HTMLButtonElement>('.etm-ai-badge')!;
      const replaced = !!replacedMemoOf(slot);
      const task = tasksByRef.get(slotKey(slot));
      paintBadge(badge, replaced ? 'replaced' : badgeState(task), task);
    }

    /** 「产品图片」操作栏入口 */
    function ensureEntryButton(): void {
      const list = productPictureList();
      const bar = list?.querySelector<HTMLElement>('.operation-bar');
      if (!bar) return;
      let btn = bar.querySelector<HTMLButtonElement>(`.${ENTRY_CLASS}`);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `jx-button jx-button--small pro-button ${ENTRY_CLASS}`;
        btn.innerHTML = '<span>AI 图片生成</span><span class="etm-ai-entry-count" hidden></span>';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          focusKey = null;
          openPanel();
        });
        bar.insertBefore(btn, bar.firstChild);
      }
      const count = btn.querySelector<HTMLElement>('.etm-ai-entry-count')!;
      const pending = collectSlots().filter((slot) => {
        const task = tasksByRef.get(slotKey(slot));
        return task?.status === 'done';
      }).length;
      count.hidden = pending === 0;
      count.textContent = pending ? String(pending) : '';
    }

    /** 拉取任务与结果，刷新角标与面板 */
    async function poll(): Promise<void> {
      if (!extensionAlive()) return;
      if (!productPictureList() && !skuPictureList() && !descPictureList()) return;
      try {
        const { tasks } = await sendMsg('imageGen.list', { page_url: location.href });
        const map = new Map<string, ImageGenTask>();
        for (const task of tasks) {
          const key = taskSlotKey(task);
          const prev = map.get(key);
          if (!prev || prev.created_at < task.created_at) map.set(key, task);
        }
        tasksByRef = map;
        // 预取已完成任务的结果（面板与对比需要）
        await Promise.all(
          tasks
            .filter((t) => t.status === 'done' && !resultCache.has(t.id))
            .map(async (t) => {
              const result = await sendMsg('imageGen.result', { id: t.id }).catch(() => null);
              if (result?.base64) resultCache.set(t.id, `data:${result.mime};base64,${result.base64}`);
            }),
        );
        scan();
      } catch (e) {
        if (isContextInvalidated(e)) {
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
        void dlog('miaoshou', '图片生成任务轮询失败', { error: (e as Error).message });
      }
    }

    // ---------------- 任务面板 ----------------

    function openPanel(): void {
      if (!panelHost) {
        panelSignature = '';
        panelHost = document.createElement('div');
        panelHost.id = PANEL_HOST_ID;
        panelHost.attachShadow({ mode: 'open' }).innerHTML = PANEL_HTML;
        document.body.appendChild(panelHost);
        const root = panelHost.shadowRoot!;
        root.querySelector('.close')?.addEventListener('click', closePanel);
        root.querySelector('.close2')?.addEventListener('click', closePanel);
        root.querySelector('.mask')?.addEventListener('click', (e) => {
          if (e.target === root.querySelector('.mask')) closePanel();
        });
      }
      renderPanel();
    }

    function closePanel(): void {
      panelHost?.remove();
      panelHost = null;
      panelSignature = '';
    }

    /** 渲染任务面板（全部图片的前后对比） */
    function renderPanel(): void {
      const root = panelHost?.shadowRoot;
      if (!root) return;
      const grid = root.querySelector<HTMLElement>('.grid');
      if (!grid) return;
      const slots = collectSlots();
      // 页面重渲染/轮询很频繁，内容无变化时不重建，避免按钮闪烁与滚动跳动
      const signature = slots
        .map((slot) => {
          const task = tasksByRef.get(slotKey(slot));
          return `${slotKey(slot)}:${slot.src}:${task?.id ?? ''}:${task?.status ?? ''}:${replacedMemoOf(slot) ? 1 : 0}`;
        })
        .join('|')
        .concat(`#${focusKey ?? ''}`);
      if (signature === panelSignature) return;
      panelSignature = signature;
      grid.innerHTML = '';
      if (!slots.length) {
        const empty = document.createElement('div');
        empty.className = 'empty-all';
        empty.textContent = '未找到「产品图片」或商品描述图片，请先打开商品编辑弹窗。';
        grid.appendChild(empty);
        return;
      }
      for (const slot of slots) grid.appendChild(renderCard(slot));
    }

    /** 单张图片的卡片：原图 / 新图 / 状态 / 操作 */
    function renderCard(slot: Slot): HTMLElement {
      const memo = replacedMemoOf(slot);
      const replaced = !!memo;
      const task = tasksByRef.get(slotKey(slot));
      const dataUrl = task ? resultCache.get(task.id) : undefined;
      const state: BadgeState = replaced ? 'replaced' : badgeState(task);

      const item = document.createElement('div');
      item.className = 'item';
      if (focusKey === slotKey(slot)) item.classList.add('focus');

      const shots = document.createElement('div');
      shots.className = 'shots';
      shots.appendChild(shotBox('原图', slot.src));
      if (dataUrl) shots.appendChild(shotBox('AI 生成', dataUrl));
      else {
        const placeholder = document.createElement('div');
        placeholder.className = 'shot empty';
        placeholder.dataset.empty = task ? '生成完成后显示' : '尚未生成';
        shots.appendChild(placeholder);
      }
      item.appendChild(shots);

      const meta = document.createElement('div');
      meta.className = 'meta';
      const stateText = document.createElement('span');
      stateText.className = 'state';
      stateText.dataset.state = state;
      stateText.textContent = `${slot.label} · ${badgeText(state) || '未生成'}${
        task && (task.status === 'done' || task.status === 'running') ? ` · ${task.model}` : ''
      }`;
      meta.appendChild(stateText);
      item.appendChild(meta);

      if (task?.error && (task.status === 'failed' || task.status === 'queued')) {
        const err = document.createElement('div');
        err.className = 'err';
        err.textContent = task.error;
        item.appendChild(err);
      }

      const ops = document.createElement('div');
      ops.className = 'ops';
      const isBusy = task?.status === 'queued' || task?.status === 'running';
      const genLabel = task ? '重新生成' : '生成';
      ops.appendChild(
        actionBtn(genLabel, 'primary', isBusy, () => openPrompt(slot)),
      );
      if (task?.status === 'done' && dataUrl) {
        ops.appendChild(
          actionBtn('确认替换', '', false, () => void applyAndReplace(slot, task, dataUrl)),
        );
        ops.appendChild(actionBtn('下载', '', false, () => downloadDataUrl(dataUrl, slot.label)));
      }
      if (task && (task.status === 'done' || task.status === 'failed')) {
        ops.appendChild(actionBtn('放弃', 'ghost', false, () => void discardTask(task, slot)));
      }
      if (replaced) {
        ops.appendChild(actionBtn('撤销替换', '', false, () => void undoReplace(slot)));
      }
      item.appendChild(ops);
      return item;
    }

    function shotBox(label: string, src: string): HTMLElement {
      const box = document.createElement('div');
      box.className = 'shot';
      const img = document.createElement('img');
      img.src = src;
      img.alt = label;
      img.referrerPolicy = 'no-referrer';
      const tag = document.createElement('span');
      tag.textContent = label;
      box.append(img, tag);
      return box;
    }

    function actionBtn(
      text: string,
      kind: '' | 'primary' | 'ghost',
      disabled: boolean,
      onClick: () => void,
    ): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${kind}`.trim();
      btn.textContent = text;
      btn.disabled = disabled;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      return btn;
    }

    // ---------------- 文案小窗 ----------------

    async function openPrompt(slot: Slot): Promise<void> {
      promptSlot = slot;
      const existing = tasksByRef.get(slotKey(slot));
      if (!promptHost) {
        promptHost = document.createElement('div');
        promptHost.id = PROMPT_HOST_ID;
        promptHost.attachShadow({ mode: 'open' }).innerHTML = PROMPT_HTML;
        document.body.appendChild(promptHost);
        bindPromptEvents(promptHost.shadowRoot!);
      }
      const root = promptHost.shadowRoot!;
      root.querySelector<HTMLImageElement>('.ref-img')!.src = slot.src;
      root.querySelector<HTMLTextAreaElement>('.prompt-input')!.value =
        existing?.prompt || defaultPrompt();
      root.querySelector<HTMLTextAreaElement>('.extra-input')!.value = '';
      root.querySelector<HTMLElement>('.task-status')!.textContent = '';
      const aspect = root.querySelector<HTMLSelectElement>('.aspect-select')!;
      if (!aspect.options.length) {
        for (const ratio of IMAGE_ASPECT_RATIOS) {
          const opt = document.createElement('option');
          opt.value = ratio;
          opt.textContent = ratio;
          aspect.appendChild(opt);
        }
      }
      const config = await sendMsg('imageGen.config.get', undefined).catch(() => null);
      if (config) fillConfig(root, config);
      aspect.value = existing?.aspect_ratio || config?.aspect_ratio || '1:1';
      const submit = root.querySelector<HTMLButtonElement>('.submit-btn')!;
      submit.disabled = false;
      submit.textContent = '开始生成';
    }

    function closePrompt(): void {
      promptHost?.remove();
      promptHost = null;
      promptSlot = null;
    }

    function fillConfig(root: ShadowRoot, config: ImageGenConfig): void {
      root.querySelector<HTMLSelectElement>('.mode-select')!.value = config.api_mode;
      root.querySelector<HTMLInputElement>('.base-input')!.value = config.base_url;
      root.querySelector<HTMLInputElement>('.key-input')!.value = config.api_key;
      root.querySelector<HTMLInputElement>('.model-input')!.value = config.model;
      root.querySelector<HTMLInputElement>('.project-input')!.value = config.flow_project_url ?? '';
      syncFlowOnly(root);
    }

    /** Flow 专属字段只在 Flow 通道下显示 */
    function syncFlowOnly(root: ShadowRoot): void {
      const mode = root.querySelector<HTMLSelectElement>('.mode-select')!.value;
      root.querySelector<HTMLElement>('.flow-only')!.hidden = mode !== 'flow-web';
    }

    /** 切换生成通道时套用该渠道的默认地址 / Key / 模型 */
    function applyChannelPreset(root: ShadowRoot): void {
      const mode = root.querySelector<HTMLSelectElement>('.mode-select')!.value as ImageGenApiMode;
      const preset = channelForMode(mode);
      if (!preset) return;
      root.querySelector<HTMLInputElement>('.base-input')!.value = preset.base_url;
      root.querySelector<HTMLInputElement>('.key-input')!.value = preset.api_key;
      root.querySelector<HTMLInputElement>('.model-input')!.value = preset.model;
    }

    function readConfig(root: ShadowRoot): ImageGenConfig {
      return {
        api_mode: root.querySelector<HTMLSelectElement>('.mode-select')!.value as ImageGenConfig['api_mode'],
        base_url: root.querySelector<HTMLInputElement>('.base-input')!.value.trim(),
        api_key: root.querySelector<HTMLInputElement>('.key-input')!.value.trim(),
        model: root.querySelector<HTMLInputElement>('.model-input')!.value.trim(),
        aspect_ratio: root.querySelector<HTMLSelectElement>('.aspect-select')!.value,
        timeout_ms: 120_000,
        flow_project_url: root.querySelector<HTMLInputElement>('.project-input')!.value.trim(),
      };
    }

    function bindPromptEvents(root: ShadowRoot): void {
      root.querySelector('.close')?.addEventListener('click', closePrompt);
      root.querySelector('.cancel-btn')?.addEventListener('click', closePrompt);
      root.querySelector('.mask')?.addEventListener('click', (e) => {
        if (e.target === root.querySelector('.mask')) closePrompt();
      });
      root.querySelector('.mode-select')?.addEventListener('change', () => {
        applyChannelPreset(root);
        syncFlowOnly(root);
      });
      root.querySelector('.test-btn')?.addEventListener('click', () => void saveAndTest(root));
      root.querySelector('.submit-btn')?.addEventListener('click', () => void submitPrompt(root));
    }

    /** 保存设置并测试连接 */
    async function saveAndTest(root: ShadowRoot): Promise<void> {
      const status = root.querySelector<HTMLElement>('.setting-status')!;
      status.className = 'status setting-status';
      status.textContent = '正在保存并测试…';
      try {
        await sendMsg('imageGen.config.set', readConfig(root));
        const result = await sendMsg('imageGen.test', undefined);
        if (result.connected) {
          status.textContent = `连接正常（${result.ms}ms）`;
        } else {
          status.className = 'status setting-status err';
          status.textContent = `连接失败：${result.error ?? '未知原因'}`;
        }
      } catch (e) {
        status.className = 'status setting-status err';
        status.textContent = (e as Error).message;
      }
    }

    /** 提交生成任务 */
    async function submitPrompt(root: ShadowRoot): Promise<void> {
      const slot = promptSlot;
      const status = root.querySelector<HTMLElement>('.task-status')!;
      const submit = root.querySelector<HTMLButtonElement>('.submit-btn')!;
      if (!slot) return;
      const prompt = root.querySelector<HTMLTextAreaElement>('.prompt-input')!.value.trim();
      const extra = root.querySelector<HTMLTextAreaElement>('.extra-input')!.value.trim();
      const aspect = root.querySelector<HTMLSelectElement>('.aspect-select')!.value;
      status.className = 'status task-status';
      if (!prompt) {
        status.className = 'status task-status err';
        status.textContent = '请先填写生成文案';
        return;
      }
      // 补充信息拼到文案末尾：模型看到的是一条完整指令，任务里也只存这一份
      const fullPrompt = extra ? `${prompt}\n\n补充信息：${extra}` : prompt;
      submit.disabled = true;
      submit.textContent = '提交中…';
      try {
        // 先把当前设置落库，保证 background 与页面上看到的一致
        await sendMsg('imageGen.config.set', readConfig(root));
        await sendMsg('imageGen.submit', {
          prompt: fullPrompt,
          ref_url: slot.src,
          slot_kind: slot.kind,
          slot_index: slot.index,
          page_url: location.href,
          aspect_ratio: aspect,
        });
        showToast(`${slot.label}已提交生成，可继续操作其他图片`);
        closePrompt();
        await poll();
      } catch (e) {
        status.className = 'status task-status err';
        status.textContent = (e as Error).message;
        submit.disabled = false;
        submit.textContent = '开始生成';
      }
    }

    // ---------------- 替换与撤销 ----------------

    /** 确认替换：注入生成的图片，成功后保留原图用于撤销 */
    async function applyAndReplace(
      slot: Slot,
      task: ImageGenTask,
      dataUrl: string,
    ): Promise<void> {
      const original = slot.src;
      try {
        const fresh = collectTileSlots().find((s) => s.kind === slot.kind && s.index === slot.index) ?? slot;
        const newUrl = await injectImage(fresh, dataUrl, task.id);
        if (!newUrl) {
          showToast('未能自动写入妙手图片位，请点「下载」后手动替换', {
            kind: 'warn',
            actionText: '下载',
            onAction: () => downloadDataUrl(dataUrl, slot.label),
          });
          return;
        }
        replacedSlots.set(slotKey(slot), {
          originalUrl: original,
          replacedUrl: newUrl,
          at: Date.now(),
        });
        await finishReplace(slot, task, original, `${slot.label}已替换`);
      } catch (e) {
        showToast(`替换失败：${(e as Error).message}`, { kind: 'err' });
      }
    }

    /** 替换成功后的收尾：清理任务、提示可撤销 */
    async function finishReplace(
      slot: Slot,
      task: ImageGenTask,
      _original: string,
      message: string,
    ): Promise<void> {
      await sendMsg('imageGen.remove', { id: task.id }).catch(() => undefined);
      resultCache.delete(task.id);
      tasksByRef.delete(slotKey(slot));
      showToast(message, { actionText: '撤销', onAction: () => void undoReplace(slot) });
      await poll();
    }

    /** 撤销替换：重新上传原图 */
    async function undoReplace(slot: Slot): Promise<void> {
      const key = slotKey(slot);
      const memo = replacedSlots.get(key);
      if (!memo) return;
      try {
        const { data_url } = await sendMsg('imageGen.fetchImage', { url: memo.originalUrl });
        const fresh = collectTileSlots().find((s) => s.kind === slot.kind && s.index === slot.index) ?? slot;
        const restored = await injectImage(fresh, data_url, 'undo');
        if (!restored) {
          showToast('撤销失败：未找到图片上传入口', { kind: 'err' });
          return;
        }
        replacedSlots.delete(key);
        showToast(`${slot.label}已恢复原图`);
        await poll();
      } catch (e) {
        showToast(`撤销失败：${(e as Error).message}`, { kind: 'err' });
      }
    }

    /**
     * 把图片写入指定槽位（产品图片 / SKU 图片 / 描述图缩略图共用）。
     * 妙手的图片格没有常驻 file input：点图片上的「上传图片」图标会展开图片选择器，
     * 里面才有 accept=image 的隐藏 input；对它赋值并派发 change 即可走官方上传链路。
     */
    async function injectImage(
      slot: Slot,
      dataUrl: string,
      nameSeed: string,
    ): Promise<string | null> {
      const tile = slot.tile;
      if (!tile) return null;
      const uploadIcon = tile.querySelector<HTMLElement>(
        '.operate-btn-group .shopee-icon-shangchuantupian, .operate-btn-group [class*="shangchuantupian"]',
      );
      if (!uploadIcon) return null;
      const before = tile.querySelector('img')?.src ?? '';
      uploadIcon.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const input = await waitFor(() => {
        const lists = Array.from(document.querySelectorAll<HTMLElement>('.picture-selector-list')).filter(
          isVisible,
        );
        for (const list of lists) {
          const fileInput = list.querySelector<HTMLInputElement>('input[type="file"]');
          if (fileInput && (fileInput.accept || '').includes('image')) return fileInput;
        }
        return null;
      }, 5000);
      if (!input) return null;
      const file = dataUrlToFile(dataUrl, `etm-ai-${nameSeed.slice(0, 8)}.png`);
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      // 等页面把新图渲染出来（上传 + 回写 src）
      return waitFor(() => {
        const fresh = collectTileSlots().find((s) => s.kind === slot.kind && s.index === slot.index);
        const src = fresh?.tile?.querySelector('img')?.src ?? '';
        return src && src !== before ? src : null;
      }, UPLOAD_TIMEOUT_MS);
    }

    /** 下载生成图（自动替换失败时的兜底） */
    function downloadDataUrl(dataUrl: string, label: string): void {
      const anchor = document.createElement('a');
      anchor.href = dataUrl;
      anchor.download = `AI图-${label.replace(/\s+/g, '')}.png`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }

    /** 放弃任务 */
    async function discardTask(task: ImageGenTask, slot: Slot): Promise<void> {
      await sendMsg('imageGen.remove', { id: task.id }).catch(() => undefined);
      resultCache.delete(task.id);
      tasksByRef.delete(slotKey(slot));
      await poll();
    }

    // ---------------- 轻提示 ----------------

    function showToast(
      message: string,
      options: { kind?: 'ok' | 'warn' | 'err'; actionText?: string; onAction?: () => void } = {},
    ): void {
      if (!toastHost) {
        toastHost = document.createElement('div');
        toastHost.id = TOAST_HOST_ID;
        toastHost.attachShadow({ mode: 'open' }).innerHTML = TOAST_HTML;
        document.body.appendChild(toastHost);
      }
      const root = toastHost.shadowRoot!;
      const toast = root.querySelector<HTMLElement>('.toast')!;
      toast.className = `toast ${options.kind && options.kind !== 'ok' ? options.kind : ''}`.trim();
      root.querySelector('.msg')!.textContent = message;
      const action = root.querySelector<HTMLButtonElement>('.act')!;
      if (options.actionText && options.onAction) {
        action.hidden = false;
        action.textContent = options.actionText;
        action.onclick = () => {
          options.onAction?.();
          hide();
        };
      } else {
        action.hidden = true;
        action.onclick = null;
      }
      const hide = (): void => {
        toast.classList.remove('show');
      };
      root.querySelector<HTMLElement>('.close')!.onclick = hide;
      requestAnimationFrame(() => toast.classList.add('show'));
      setTimeout(hide, options.actionText ? 12_000 : 4000);
    }
  },
});
