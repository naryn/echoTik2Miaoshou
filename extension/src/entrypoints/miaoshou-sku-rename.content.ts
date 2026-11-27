/**
 * 妙手 ERP 发布/编辑商品页：SKU 名称批量替换（映射表）
 *
 * 交互：在「规格一：」「规格二：」等规格行尾（删除图标之后、感叹号提示之前）注入替换图标，
 * 点击弹出映射弹窗，粘贴 `{"旧名称":"新名称"}` 后遍历该规格行的规格值输入框并写回。
 *
 * 定位策略不依赖页面类名：
 * - 规格行 = 「规格[一二…N]：」叶子文案向上第一个包含下拉控件的祖先；
 * - 规格值输入框 = 可见、非只读、且带 `n/50` 字数计数的 input（排除规格名下拉内部输入框）。
 *
 * 页面是 Vue SPA，切换单品/多规格、增删规格值都会重渲染，因此用 MutationObserver 补注入；
 * 写入走原生 value setter + input/change，保证 v-model 收到变更。
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { dlog } from '@/modules/debug/log';
import { normalizeText } from '@/modules/miaoshou/adapter';
import {
  MAX_SKU_NAME_LEN,
  buildPreview,
  parseMapping,
  substitute,
  type PreviewChange,
} from '@/modules/miaoshou/sku-mapping';

/** 注入图标的标记属性（防重复注入） */
const ICON_ATTR = 'data-etm-sku-rename';
/** 弹窗宿主 ID（同一时间只允许一个） */
const DIALOG_HOST_ID = 'etm-sku-rename-host';
/** 规格行标签：「规格一:」「规格二：」「规格3」；要求带序号，避免列表页/筛选栏的「规格」误命中 */
const SPEC_LABEL_RE = /^规格[一二三四五六七八九十\d]+[:：]?$/;
/** 「仅规格一可设置SKU图片」提示文案 */
const HINT_RE = /仅规格.+可设置SKU图片/;
/** SKU 面板标题（销售属性/SKU信息） */
const PANEL_TEXT_RE = /销售属性|SKU信息/;
/** 下拉控件（规格名选择器）；其内部输入框不是规格值 */
const SELECT_SELECTOR = '.jx-select, .el-select, [role="combobox"], [aria-haspopup="listbox"]';
/** 重新扫描的节流间隔 */
const SCAN_DEBOUNCE_MS = 300;
/** 预览最多展示的条数（规格值很多时也尽量全部列出） */
const PREVIEW_LIMIT = 500;
/** 上一次映射文本的存储键（只存本地，便于重复使用） */
const MAPPING_STORAGE_KEY = 'miaoshou_sku_mapping_text';

/** 弹窗内部结构（Shadow DOM 隔离页面样式） */
const DIALOG_HTML = `
<style>
  :host { all: initial; }
  .mask {
    position: absolute; inset: 0; background: rgba(15,23,42,.42);
    display: flex; align-items: center; justify-content: center;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .card {
    width: 560px; max-width: calc(100vw - 32px); max-height: 92vh;
    display: flex; flex-direction: column; background: #fff; color: #0f172a;
    border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,.28); overflow: hidden;
  }
  header { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  .close { border: none; background: transparent; font-size: 16px; line-height: 1; cursor: pointer; color: #64748b; padding: 4px; }
  .body { flex: 1 1 auto; min-height: 0; padding: 12px 16px; overflow: auto; }
  .label { font-weight: 600; margin-bottom: 6px; }
  .tip { color: #94a3b8; font-weight: 400; font-size: 12px; margin-left: 6px; }
  textarea {
    width: 100%; height: 128px; box-sizing: border-box; resize: vertical;
    border: 1px solid #d7dee8; border-radius: 6px; padding: 8px 10px; outline: none;
    font: 12px/1.6 ui-monospace, Menlo, Consolas, monospace;
  }
  textarea:focus { border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37,99,235,.12); }
  .row { display: flex; align-items: center; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
  .stats { color: #475569; }
  .notice { color: #b45309; }
  .status { color: #0f766e; }
  .status.err, .errors { color: #b91c1c; }
  .errors div { font-size: 12px; line-height: 1.7; }
  .chk { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; color: #475569; }
  .preview { margin-top: 10px; border: 1px solid #eef2f7; border-radius: 6px; display: none; }
  .preview div { padding: 5px 10px; border-bottom: 1px solid #f5f7fa; font-size: 12px; }
  .preview div:last-child { border-bottom: none; }
  .old { color: #94a3b8; text-decoration: line-through; }
  .arrow { color: #94a3b8; margin: 0 6px; }
  .new { font-weight: 600; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid #eef2f7; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn[disabled] { opacity: .55; cursor: not-allowed; }
</style>
<div class="mask">
  <div class="card" role="dialog" aria-modal="true" aria-label="批量替换 SKU 名称">
    <header>
      <h3>批量替换 SKU 名称<span class="tip">新名称不超过 ${MAX_SKU_NAME_LEN} 字</span></h3>
      <button class="close" aria-label="关闭">✕</button>
    </header>
    <div class="body">
      <div class="label">映射（JSON）</div>
      <textarea spellcheck="false" placeholder='{"大红麋鹿":"Big Red Reindeer","SNOW":"Snow"}'></textarea>
      <div class="row">
        <span class="stats"></span>
        <label class="chk"><input type="checkbox" class="scope-all" />应用到全部规格行</label>
      </div>
      <div class="row notice"></div>
      <div class="preview"></div>
      <div class="row errors"></div>
      <div class="row status"></div>
    </div>
    <footer>
      <button class="btn clear">清空</button>
      <button class="btn undo" disabled>撤销</button>
      <button class="btn primary run" disabled>执行替换</button>
      <button class="btn close2">关闭</button>
    </footer>
  </div>
</div>`;

export default defineContentScript({
  matches: ['https://erp.91miaoshou.com/*'],
  runAt: 'document_idle',
  main() {
    /** 当前打开的弹窗（同一时间只保留一个） */
    let activeDialog: { close(): void } | null = null;
    /** 扫描节流定时器 */
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    /** 是否已经因「未找到规格行」打过日志（避免刷屏） */
    let missingLogged = false;
    /** 图标 → 所属规格行（Vue 重渲染后行节点会换，这里只作兜底） */
    const iconRows = new WeakMap<HTMLElement, HTMLElement>();

    void ensureIcons();
    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.documentElement, { childList: true, subtree: true });

    // 事件委托挂 document：规格行被 Vue 重渲染替换后，图标自身的监听器会失效，
    // 委托 + pointerdown（早于重渲染）能保证点击一定被接住；click 作为兜底，400ms 内去重
    let lastIconActionAt = 0;
    const onIconAction = (e: Event): void => {
      const target = e.target as Element | null;
      const icon = target?.closest?.(`[${ICON_ATTR}]`) as HTMLElement | null;
      if (!icon) return;
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastIconActionAt < 400) return;
      lastIconActionAt = Date.now();
      console.log('[EchoTik][miaoshou] 点击 SKU 替换图标');
      const row = iconRows.get(icon) ?? rowOfIcon(icon);
      if (!row) {
        void dlog('miaoshou', '点击 SKU 替换图标但未找到所属规格行');
        return;
      }
      openDialog(row);
    };
    document.addEventListener('pointerdown', onIconAction, true);
    document.addEventListener('click', onIconAction, true);

    /** 节流扫描 */
    function scheduleScan(): void {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        ensureIcons();
      }, SCAN_DEBOUNCE_MS);
    }

    /** 元素可见（尺寸非零且未被样式隐藏） */
    function isVisible(el: Element): boolean {
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
    }

    /** 简单延时 */
    function sleep(ms: number): Promise<void> {
      return new Promise((r) => setTimeout(r, ms));
    }

    /** 读取上一次使用的映射文本 */
    async function storageGetMapping(): Promise<string> {
      const got = await browser.storage.local.get(MAPPING_STORAGE_KEY);
      const value = got?.[MAPPING_STORAGE_KEY];
      return typeof value === 'string' ? value : '';
    }

    /** 保存本次使用的映射文本（失败不影响替换结果） */
    async function storageSetMapping(text: string): Promise<void> {
      try {
        await browser.storage.local.set({ [MAPPING_STORAGE_KEY]: text });
      } catch {
        // 忽略存储异常
      }
    }

    /** 收集指定根下所有叶子文案节点（div/span/label/p 且无子元素） */
    function leafTexts(root: ParentNode): HTMLElement[] {
      return Array.from(root.querySelectorAll<HTMLElement>('label, span, div, p')).filter(
        (el) => el.children.length === 0,
      );
    }

    /** 规格行标签节点 */
    function specLabelLeaves(): HTMLElement[] {
      return leafTexts(document).filter(
        (el) => isVisible(el) && SPEC_LABEL_RE.test(normalizeText(el.textContent ?? '')),
      );
    }

    /**
     * 由标签向上找规格行：第一个包含下拉控件的祖先
     * 层级上限 4，避免一路爬到整个 SKU 面板把所有规格合并成一行
     */
    function rowOfLabel(label: HTMLElement): HTMLElement | null {
      let cur = label.parentElement;
      for (let depth = 0; cur && depth < 4; depth += 1, cur = cur.parentElement) {
        if (cur.querySelector(SELECT_SELECTOR)) return cur;
      }
      return null;
    }

    /** 由提示文案向上找所在行（单品等没有下拉控件的场景） */
    function rowOfHint(hint: HTMLElement): HTMLElement | null {
      let cur = hint.parentElement;
      for (let depth = 0; cur && depth < 6; depth += 1, cur = cur.parentElement) {
        if (cur.querySelector('input')) return cur;
      }
      return null;
    }

    /** 当前页面所有规格行（文档顺序） */
    function specRows(): HTMLElement[] {
      const rows: HTMLElement[] = [];
      for (const label of specLabelLeaves()) {
        const row = rowOfLabel(label);
        if (row && !rows.includes(row)) rows.push(row);
      }
      // 兜底：标签文案被改写时按「仅规格X可设置SKU图片」提示定位
      if (!rows.length) {
        const hints = leafTexts(document).filter(
          (el) => isVisible(el) && HINT_RE.test(normalizeText(el.textContent ?? '')),
        );
        for (const hint of hints) {
          const row = rowOfHint(hint);
          if (row && !rows.includes(row)) rows.push(row);
        }
      }
      // 安全网：只保留确实位于 SKU 面板内（或带该提示）的行，避免其它页面误注入
      return rows.filter((row) => !!panelRootOf(row) || !!hintBlock(row));
    }

    /** 规格行对应 SKU 面板（含「销售属性/SKU信息」文案的最近容器） */
    function panelRootOf(row: HTMLElement): HTMLElement | null {
      let cur = row.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 10; depth += 1, cur = cur.parentElement) {
        if (PANEL_TEXT_RE.test(normalizeText(cur.textContent ?? ''))) return cur;
      }
      return null;
    }

    /** 是否为下拉控件内部的输入框（规格名选择用，不能当规格值） */
    function isSelectInput(el: HTMLInputElement): boolean {
      return !!el.closest(SELECT_SELECTOR);
    }

    /** 输入框所在小组件是否带 `n/50` 字数计数 */
    function hasCounter(el: HTMLInputElement): boolean {
      const probe = el.parentElement?.parentElement ?? el.parentElement;
      return !!probe && /\d+\s*\/\s*\d+/.test(normalizeText(probe.textContent ?? ''));
    }

    /**
     * 收集规格值输入框
     * 强信号：带字数计数；弱信号：显式设置了 maxlength（排除默认值 524288）
     */
    function collectValueInputs(scope: ParentNode): HTMLInputElement[] {
      const inputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input')).filter(
        (el) => !el.readOnly && !el.disabled && isVisible(el) && !isSelectInput(el),
      );
      const withCounter = inputs.filter(hasCounter);
      if (withCounter.length) return withCounter;
      return inputs.filter((el) => el.maxLength > 0 && el.maxLength !== 524288);
    }

    /** 该元素是否含另一个规格行标签（用于判断兄弟节点是否已进入下一组规格） */
    function isSpecRow(el: Element): boolean {
      return leafTexts(el).some(
        (node) => isVisible(node) && SPEC_LABEL_RE.test(normalizeText(node.textContent ?? '')),
      );
    }

    /**
     * 单个规格行的输入框
     * 若行容器内没有输入框（表头与规格值网格是兄弟节点），沿后续兄弟节点找第一组
     */
    function groupInputs(row: HTMLElement): HTMLInputElement[] {
      const own = collectValueInputs(row);
      if (own.length) return own;
      if (!row.parentElement) return [];
      let sib = row.nextElementSibling;
      for (let depth = 0; sib && depth < 6; depth += 1, sib = sib.nextElementSibling) {
        if (isSpecRow(sib)) break;
        const list = collectValueInputs(sib);
        if (list.length) return list;
      }
      return [];
    }

    /** 替换图标 */
    function buildIcon(row: HTMLElement): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = '批量替换 SKU 名称';
      btn.setAttribute('aria-label', '批量替换 SKU 名称');
      btn.setAttribute(ICON_ATTR, '1');
      btn.style.cssText =
        'display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;' +
        'margin-left:6px;padding:0;border:none;border-radius:4px;background:transparent;' +
        'color:#2563eb;cursor:pointer;vertical-align:middle;';
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M4 7h12M4 7l3-3M4 7l3 3"/><path d="M20 17H8m12 0l-3-3m3 3l-3 3"/></svg>';
      iconRows.set(btn, row);
      return btn;
    }

    /** 由图标向上找所属规格行（重渲染后图标仍在行内时使用） */
    function rowOfIcon(icon: HTMLElement): HTMLElement | null {
      let cur = icon.parentElement;
      for (let depth = 0; cur && depth < 5; depth += 1, cur = cur.parentElement) {
        if (cur.querySelector(SELECT_SELECTOR)) return cur;
      }
      return null;
    }

    /** 感叹号提示文案所在的整块容器（图标应插在它之前） */
    function hintBlock(row: HTMLElement): HTMLElement | null {
      const leaf = leafTexts(row).find(
        (el) => isVisible(el) && HINT_RE.test(normalizeText(el.textContent ?? '')),
      );
      if (!leaf) return null;
      const target = normalizeText(leaf.textContent ?? '');
      let cur: HTMLElement = leaf;
      // 向上收拢到「文本仍是这条提示」的最外层容器，避开图标与文案被拆成多个节点的情况
      while (
        cur.parentElement &&
        cur.parentElement !== row &&
        normalizeText(cur.parentElement.textContent ?? '') === target
      ) {
        cur = cur.parentElement;
      }
      return cur;
    }

    /** 行内最后一个图标类元素（删除图标等），排除提示块内部的图标 */
    function lastIconLike(row: HTMLElement, hint: HTMLElement | null): HTMLElement | null {
      const candidates = Array.from(row.querySelectorAll<HTMLElement>('button, [role="button"], svg, i')).filter(
        (el) =>
          isVisible(el) &&
          normalizeText(el.textContent ?? '') === '' &&
          !el.hasAttribute(ICON_ATTR) &&
          !el.closest(`[${ICON_ATTR}]`) &&
          !hint?.contains(el),
      );
      // svg 常嵌在 button 里，只保留最外层，避免插到内层节点中间
      const top = candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
      return top[top.length - 1] ?? null;
    }

    /** 插入图标：删除图标之后、提示文案之前 */
    function insertIcon(row: HTMLElement, btn: HTMLElement): void {
      const hint = hintBlock(row);
      if (hint?.parentElement) {
        hint.parentElement.insertBefore(btn, hint);
        return;
      }
      const icon = lastIconLike(row, hint);
      if (icon?.parentElement) {
        icon.parentElement.insertBefore(btn, icon.nextSibling);
        return;
      }
      row.appendChild(btn);
    }

    /** 保证每个规格行都有且只有一个图标 */
    function ensureIcons(): void {
      if (document.hidden) return;
      const rows = specRows();
      if (!rows.length) {
        void logMissingRows();
        return;
      }
      missingLogged = false;
      for (const row of rows) {
        if (row.querySelector(`[${ICON_ATTR}]`)) continue;
        insertIcon(row, buildIcon(row));
      }
    }

    /** 长时间找不到规格行时打一次结构摘要，便于联调时回补选择器 */
    async function logMissingRows(): Promise<void> {
      if (missingLogged) return;
      missingLogged = true;
      const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input'))
        .filter(isVisible)
        .slice(0, 20)
        .map((el) => ({
          maxlength: el.getAttribute('maxlength'),
          placeholder: (el.getAttribute('placeholder') ?? '').slice(0, 20),
          value: el.value.slice(0, 20),
        }));
      const sample = Array.from(document.querySelectorAll<HTMLElement>('label, span'))
        .filter((el) => el.children.length === 0 && normalizeText(el.textContent ?? '').includes('规格'))
        .slice(0, 8)
        .map((el) => normalizeText(el.textContent ?? '').slice(0, 12));
      await dlog('miaoshou', '未找到规格行，SKU 替换入口未注入', {
        url: location.href.slice(0, 120),
        specTexts: sample,
        inputs,
      });
    }

    /**
     * 打开映射弹窗（异常不静默：打印到控制台并写入调试日志）
     * @param row 触发图标所在的规格行（默认替换范围）
     */
    function openDialog(row: HTMLElement): void {
      try {
        buildDialog(row);
      } catch (e) {
        console.error('[EchoTik][miaoshou] 打开 SKU 替换弹窗失败', e);
        void dlog('miaoshou', '打开 SKU 替换弹窗失败', {
          error: e instanceof Error ? e.message : String(e),
          stack: e instanceof Error ? (e.stack ?? '').slice(0, 300) : '',
        });
      }
    }

    /** 构建并挂载弹窗 */
    function buildDialog(initialRow: HTMLElement): void {
      activeDialog?.close();
      const host = document.createElement('div');
      host.id = DIALOG_HOST_ID;
      // 宿主要自己占满视口，避免依赖页面 body 的层叠上下文
      host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = DIALOG_HTML;

      const pick = <T extends Element>(sel: string): T => root.querySelector(sel) as T;
      const textarea = pick<HTMLTextAreaElement>('textarea');
      const statsEl = pick<HTMLElement>('.stats');
      const noticeEl = pick<HTMLElement>('.notice');
      const statusEl = pick<HTMLElement>('.status');
      const errorsEl = pick<HTMLElement>('.errors');
      const previewEl = pick<HTMLElement>('.preview');
      const scopeAllEl = pick<HTMLInputElement>('.scope-all');
      const runBtn = pick<HTMLButtonElement>('.run');
      const undoBtn = pick<HTMLButtonElement>('.undo');
      const mask = pick<HTMLElement>('.mask');

      /** 规格行下标：行被 Vue 重渲染替换后，按同样下标重新取回 */
      const rowIndex = specRows().indexOf(initialRow);
      let anchorRow = initialRow;

      /** 取当前有效的规格行（节点被替换时按下标重查） */
      function currentRow(): HTMLElement | null {
        if (anchorRow.isConnected) return anchorRow;
        const rows = specRows();
        const next = rowIndex >= 0 ? (rows[rowIndex] ?? null) : null;
        if (next) anchorRow = next;
        return next;
      }

      /** 本次替换快照（撤销用） */
      let snapshot: { mode: 'row' | 'all'; total: number; items: Array<{ index: number; before: string }> } | null =
        null;
      let inputTimer: ReturnType<typeof setTimeout> | null = null;

      /** 本次作用域下的规格值输入框 */
      function scopeList(): { list: HTMLInputElement[]; mode: 'row' | 'all'; degraded: boolean } {
        const row = currentRow();
        if (!row) return { list: [], mode: scopeAllEl.checked ? 'all' : 'row', degraded: false };
        if (scopeAllEl.checked) {
          const panel = panelRootOf(row);
          return { list: panel ? collectValueInputs(panel) : [], mode: 'all', degraded: false };
        }
        const own = groupInputs(row);
        if (own.length) return { list: own, mode: 'row', degraded: false };
        // 规格行与规格值网格不在一起时，退化为整个面板，并在弹窗内提示
        const panel = panelRootOf(row);
        const list = panel ? collectValueInputs(panel) : [];
        return { list, mode: 'row', degraded: list.length > 0 };
      }

      /** 状态提示 */
      function setStatus(text: string, isError = false): void {
        statusEl.textContent = text;
        statusEl.className = `status${isError ? ' err' : ''}`;
      }

      /** 渲染跳过/错误清单（用 textContent，避免映射内容被当作 HTML） */
      function renderErrors(lines: string[]): void {
        errorsEl.textContent = '';
        for (const line of lines) {
          const div = document.createElement('div');
          div.textContent = `· ${line}`;
          errorsEl.appendChild(div);
        }
      }

      /** 渲染命中预览 */
      function renderPreview(changes: PreviewChange[]): void {
        previewEl.textContent = '';
        if (!changes.length) {
          previewEl.style.display = 'none';
          return;
        }
        previewEl.style.display = 'block';
        for (const change of changes.slice(0, PREVIEW_LIMIT)) {
          const line = document.createElement('div');
          const before = document.createElement('span');
          before.className = 'old';
          before.textContent = change.before;
          const arrow = document.createElement('span');
          arrow.className = 'arrow';
          arrow.textContent = '→';
          const after = document.createElement('span');
          after.className = 'new';
          after.textContent = change.after;
          line.append(before, arrow, after);
          previewEl.appendChild(line);
        }
        if (changes.length > PREVIEW_LIMIT) {
          const more = document.createElement('div');
          more.textContent = `…还有 ${changes.length - PREVIEW_LIMIT} 个规格值将被替换`;
          previewEl.appendChild(more);
        }
      }

      /** 重算统计与预览 */
      function refresh(): void {
        if (!currentRow()) {
          statsEl.textContent = '未定位到规格行（页面可能已切换），请关闭后重新点击图标';
          noticeEl.textContent = '';
          runBtn.disabled = true;
          return;
        }
        const { entries, errors } = parseMapping(textarea.value);
        const { list, degraded } = scopeList();
        const preview = buildPreview(
          list.map((el) => el.value),
          entries,
        );
        statsEl.textContent =
          `解析 ${entries.length} 条映射 · 命中 ${preview.changes.length}/${list.length} 个规格值` +
          ` · 共 ${preview.totalReplacements} 处`;
        noticeEl.textContent = degraded ? '当前规格行未定位到独立输入框，已按整个 SKU 面板计算' : '';
        renderErrors(errors);
        renderPreview(preview.changes);
        runBtn.disabled = !entries.length || !preview.changes.length;
      }

      /** 原生 setter 写值 + input/change，确保 Vue 的 v-model 收到变更 */
      function writeValue(el: HTMLInputElement, value: string): void {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      /** 执行替换：逐项写值，再回读校验实际生效数量 */
      async function execute(): Promise<void> {
        const { entries, errors } = parseMapping(textarea.value);
        if (!entries.length) {
          setStatus(errors[0] ?? '映射为空', true);
          return;
        }
        const { list, mode } = scopeList();
        if (!list.length) {
          setStatus('未找到可替换的 SKU 名称输入框', true);
          return;
        }
        const plan = list
          .map((el, index) => ({ el, index, before: el.value, after: substitute(el.value, entries) }))
          .filter((item) => item.after !== item.before);
        if (!plan.length) {
          setStatus('没有命中任何规格值', true);
          return;
        }

        runBtn.disabled = true;
        setStatus('正在替换…');
        for (const item of plan) {
          writeValue(item.el, item.after);
          await sleep(25);
        }
        await sleep(80);

        // 页面可能因输入事件重渲染，按最新 DOM 回读校验
        const latest = scopeList().list;
        const applied = plan.filter((item) => item.el.isConnected && item.el.value === item.after).length;
        snapshot = {
          mode,
          total: latest.length,
          items: plan.map((item) => ({ index: item.index, before: item.before })),
        };
        undoBtn.disabled = applied === 0;
        setStatus(`已替换 ${applied} 个规格值`);
        void storageSetMapping(textarea.value);
        void dlog('miaoshou', 'SKU 名称批量替换', {
          mapped: entries.length,
          planned: plan.length,
          applied,
          total: latest.length,
        });
        refresh();
      }

      /** 撤销本次替换（规格值数量变化后失效，避免按旧下标误写） */
      function undo(): void {
        if (!snapshot) return;
        const { list, mode } = scopeList();
        if (mode !== snapshot.mode || list.length !== snapshot.total) {
          setStatus('规格值已变化，无法撤销', true);
          return;
        }
        let restored = 0;
        for (const item of snapshot.items) {
          const el = list[item.index];
          if (!el) continue;
          writeValue(el, item.before);
          if (el.value === item.before) restored += 1;
        }
        snapshot = null;
        undoBtn.disabled = true;
        setStatus(`已撤销 ${restored} 个规格值`);
        refresh();
      }

      /** 关闭并清理 */
      function close(): void {
        if (inputTimer) clearTimeout(inputTimer);
        document.removeEventListener('keydown', onKeydown, true);
        host.remove();
        if (activeDialog === handle) activeDialog = null;
      }

      /** ESC 关闭 */
      const onKeydown = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') close();
      };

      textarea.addEventListener('input', () => {
        if (inputTimer) clearTimeout(inputTimer);
        inputTimer = setTimeout(() => {
          inputTimer = null;
          refresh();
        }, 150);
      });
      scopeAllEl.addEventListener('change', () => {
        snapshot = null;
        undoBtn.disabled = true;
        refresh();
      });
      pick<HTMLButtonElement>('.clear').addEventListener('click', () => {
        textarea.value = '';
        refresh();
        textarea.focus();
      });
      runBtn.addEventListener('click', () => void execute());
      undoBtn.addEventListener('click', undo);
      for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('.close, .close2'))) {
        btn.addEventListener('click', close);
      }
      mask.addEventListener('click', (e) => {
        if (e.target === mask) close();
      });
      document.addEventListener('keydown', onKeydown, true);

      document.body.appendChild(host);
      const handle = { close };
      activeDialog = handle;
      refresh();
      console.log('[EchoTik][miaoshou] SKU 替换弹窗已挂载', {
        rowIndex,
        inputs: scopeList().list.length,
      });

      // 回填上一次的映射文本，避免重复粘贴
      void storageGetMapping()
        .then((saved) => {
          if (!saved) return;
          textarea.value = saved;
          refresh();
        })
        .catch(() => undefined);
    }
  },
});
