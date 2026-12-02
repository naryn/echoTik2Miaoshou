/**
 * 妙手 ERP 发布/编辑商品页：标题 / 描述 / SKU 本地化翻译（中文 → 墨西哥西语）。
 *
 * 交互：页面出现「产品标题」字段（且能识别到描述或 SKU 面板）时注入一枚本地化图标，
 * 点击后提取标题/描述/SKU 值 → 通过 background 调本地 27B LLM → 弹窗预览 →
 * 用户点「应用翻译」写回 es-MX 标题/描述与 SKU 值。
 *
 * 定位策略与 miaoshou-sku-rename.content.ts 一致：不依赖页面类名，按文案定位；
 * Vue SPA 重渲染用 MutationObserver 补注入；写值走原生 setter + input/change。
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { sendMsg } from '@/shared/messaging';
import { dlog } from '@/modules/debug/log';
import { storageGet, storageSet } from '@/modules/storage';
import { normalizeText } from '@/modules/miaoshou/adapter';
import {
  buildAppliedRecord,
  buildReplayInput,
  buildSkuReverseMap,
  findAppliedRecord,
  LOCALIZATION_GUIDE,
  LOCALIZATION_SYSTEM_PROMPT,
  LOCALIZATION_USER_PROMPT_TEMPLATE,
  normalizeSkuValue,
  prependAppliedRecord,
  replaceAppliedDescription,
} from '@/modules/miaoshou/product-localization';
import type {
  LocalizationAppliedRecord,
  ProductLocalizationInput,
  ProductLocalizationResult,
} from '@/modules/miaoshou/product-localization';

/** 注入图标标记（防重复） */
const ICON_ATTR = 'data-etm-product-localize';
/** 弹窗宿主 ID */
const DIALOG_HOST_ID = 'etm-product-localize-host';
/** 应用成功提示宿主 ID */
const TOAST_HOST_ID = 'etm-product-localize-toast';
/** 应用成功提示模板 */
const TOAST_HTML = `
  <style>
    .toast { position: fixed; top: 24px; left: 50%; transform: translateX(-50%); z-index: 2147483647;
      display: flex; align-items: center; gap: 10px; padding: 10px 14px; max-width: 70vw;
      background: #0f172a; color: #fff; border-radius: 8px;
      font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
      box-shadow: 0 8px 24px rgba(15,23,42,.28); opacity: 0; transition: opacity .18s; }
    .toast.show { opacity: 1; }
    .dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: #22c55e; }
    .msg { flex: 1; }
    .close { all: unset; cursor: pointer; color: #94a3b8; font-size: 14px; line-height: 1; }
    .close:hover { color: #fff; }
  </style>
  <div class="toast"><span class="dot"></span><span class="msg"></span><button class="close" type="button" aria-label="关闭">✕</button></div>
`;
/** 类目适配按钮标记 */
const CATEGORY_BTN_ATTR = 'data-etm-category-fit';
/** 类目适配弹窗宿主 ID */
const CATEGORY_DIALOG_HOST_ID = 'etm-category-fit-host';
/** 标题字段标签候选 */
const TITLE_LABEL_RE = /^(产品标题|商品标题|标题)$/;
/** 描述字段标签候选 */
const DESC_LABEL_RE = /^(商品描述|产品描述|详情描述|描述|详情)$/;
/** SKU 面板标题（销售属性/SKU信息） */
const PANEL_TEXT_RE = /销售属性|SKU信息/;
/** 规格行标签 */
const SPEC_LABEL_RE = /^规格[一二三四五六七八九十\d]+[:：]?$/;
/** 下拉控件（规格名选择器） */
const SELECT_SELECTOR = '.jx-select, .el-select, [role="combobox"], [aria-haspopup="listbox"]';
/** 编辑区底部工具栏 */
const EDITOR_FOOTER_SELECTOR = '.collect-box-editor-footer';
/** 「一键翻译」按钮类名（插入锚点） */
const TRANSLATE_BTN_CLASS = 'J_editDialogTranslate';
/** 扫描节流 */
const SCAN_DEBOUNCE_MS = 300;

/** 扩展被重载后旧 content script 的运行时上下文失效 */
function isContextInvalidated(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Extension context invalidated|context invalidated/i.test(message);
}

/** 当前 content script 是否仍能访问扩展运行时 */
function extensionAlive(): boolean {
  try {
    return !!browser.runtime?.id;
  } catch {
    return false;
  }
}

/** 上下文失效时提示刷新；返回 false 表示不能继续 */
function guardAlive(): boolean {
  if (extensionAlive()) return true;
  window.alert('插件已更新，请刷新页面（F5）后重试。');
  return false;
}

/** 标签文案标准化：normalizeText 后去掉必填星号与首尾冒号（如「*产品标题：」） */
function labelText(raw: string): string {
  return normalizeText(raw)
    .replace(/^[*＊]+/, '')
    .replace(/[:：]+$/, '');
}

/** 弹窗内部结构（Shadow DOM 隔离） */
const DIALOG_HTML = `
<style>
  :host { all: initial; }
  .mask {
    position: fixed; inset: 0; background: rgba(15,23,42,.42); z-index: 2147483647;
    display: flex; align-items: center; justify-content: center;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .card {
    width: 980px; max-width: calc(100vw - 32px); max-height: 94vh;
    display: flex; flex-direction: column; background: #fff; color: #0f172a;
    border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,.28); overflow: hidden;
  }
  header { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  .close { border: none; background: transparent; font-size: 16px; line-height: 1; cursor: pointer; color: #64748b; padding: 4px; }
  .body { flex: 1 1 auto; min-height: 0; padding: 12px 16px; overflow: auto; }
  .status { color: #0f766e; margin-bottom: 8px; }
  .status.err { color: #b91c1c; }
  section { margin-bottom: 12px; }
  .label { font-weight: 600; margin-bottom: 4px; }
  .val { white-space: pre-wrap; border: 1px solid #eef2f7; border-radius: 6px; padding: 8px 10px; font-size: 12px; color: #334155; background: #f8fafc; }
  .es { border-left: 3px solid #2563eb; background: #eff6ff; }
  .zh { color: #94a3b8; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid #eef2f7; padding: 5px 8px; text-align: left; }
  th { background: #f8fafc; color: #64748b; font-weight: 600; }
  .warn { color: #b45309; font-size: 12px; }
  td .raw { display: block; font-size: 11px; color: #9ca3af; text-decoration: line-through; }
  .extra-input {
    width: 100%; box-sizing: border-box; border: 1px solid #e2e8f0; border-radius: 6px;
    padding: 8px 10px; font: inherit; font-size: 12px; color: #334155; resize: vertical;
    background: #fff;
  }
  .extra-input:focus { outline: none; border-color: #93c5fd; }
  .guide summary { cursor: pointer; color: #2563eb; font-weight: 600; font-size: 12px; }
  .guide-body { margin-top: 8px; font-size: 12px; color: #334155; }
  .guide-item { margin-bottom: 8px; }
  .guide-item b { display: block; margin-bottom: 2px; }
  .guide-item p { margin: 0; white-space: pre-wrap; }
  .prompt-text { white-space: pre-wrap; word-break: break-word; background: #f8fafc; border: 1px solid #eef2f7; border-radius: 6px; padding: 8px; max-height: 220px; overflow: auto; font-size: 11px; margin: 6px 0 0; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid #eef2f7; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn[disabled] { opacity: .55; cursor: not-allowed; }
</style>
<div class="mask">
  <div class="card" role="dialog" aria-modal="true" aria-label="商品本地化翻译">
    <header>
      <h3>商品本地化翻译（标题 / 描述 / SKU）</h3>
      <button class="close" aria-label="关闭">✕</button>
    </header>
    <div class="body">
      <div class="status">尚未翻译：可先填写补充信息，再点底部「开始翻译」。</div>
      <section class="facts-block"></section>
      <section class="extra-block">
        <div class="label">补充信息（可选，会作为生成描述的参考）</div>
        <textarea class="extra-input" rows="3" placeholder="填写真实商品信息，如材质、尺寸、配件、适用场景、目标人群等"></textarea>
      </section>
      <section class="guide">
        <details>
          <summary>翻译规范与提示词（点击查看）</summary>
          <div class="guide-body">
            <div class="guide-item"><b>标题规范</b><p class="guide-title-text"></p></div>
            <div class="guide-item"><b>描述结构</b><p class="guide-desc-text"></p></div>
            <div class="guide-item"><b>SKU 规范</b><p class="guide-sku-text"></p></div>
            <details><summary>系统提示词</summary><pre class="prompt-text prompt-system"></pre></details>
            <details><summary>用户提示词模板</summary><pre class="prompt-text prompt-user"></pre></details>
          </div>
        </details>
      </section>
      <section class="title-block"></section>
      <section class="desc-block"></section>
      <section class="sku-block"></section>
    </div>
    <footer>
      <button class="btn retranslate primary">开始翻译</button>
      <button class="btn apply primary" hidden disabled>应用翻译</button>
      <button class="btn close2">关闭</button>
    </footer>
  </div>
</div>`;

/** 类目适配弹窗（Shadow DOM 隔离） */
const CATEGORY_DIALOG_HTML = `
<style>
  :host { all: initial; }
  .mask {
    position: fixed; inset: 0; background: rgba(15,23,42,.42); z-index: 2147483647;
    display: flex; align-items: center; justify-content: center;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .card {
    width: 520px; max-width: calc(100vw - 32px); max-height: 90vh;
    display: flex; flex-direction: column; background: #fff; color: #0f172a;
    border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,.28); overflow: hidden;
  }
  header { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  .close { border: none; background: transparent; font-size: 16px; line-height: 1; cursor: pointer; color: #64748b; padding: 4px; }
  .body { flex: 1 1 auto; min-height: 0; padding: 14px 16px; overflow: auto; }
  .row { margin-bottom: 10px; }
  .k { color: #64748b; font-size: 12px; margin-bottom: 3px; }
  .v { font-weight: 600; word-break: break-all; }
  .v.muted { color: #94a3b8; font-weight: 400; }
  .rec { border: 1px solid #dbeafe; background: #eff6ff; border-radius: 8px; padding: 10px 12px; }
  .rec .leaf { font-size: 15px; font-weight: 700; color: #1d4ed8; }
  .rec .scene { font-size: 12px; color: #2563eb; margin-top: 2px; }
  .reason { margin-top: 6px; font-size: 12px; color: #334155; }
  .status { color: #0f766e; margin-bottom: 10px; }
  .status.err { color: #b91c1c; }
  .warn { color: #b45309; font-size: 12px; margin-top: 8px; }
  .candidates { margin-top: 8px; }
  .candidates .tip { font-size: 12px; color: #64748b; margin-bottom: 6px; }
  .candidates button {
    display: block; width: 100%; text-align: left; margin-bottom: 6px;
    border: 1px solid #e2e8f0; background: #f8fafc; border-radius: 6px;
    padding: 7px 10px; font-size: 12px; color: #0f172a; cursor: pointer;
  }
  .candidates button:hover { border-color: #93c5fd; background: #eff6ff; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid #eef2f7; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn[disabled] { opacity: .55; cursor: not-allowed; }
</style>
<div class="mask">
  <div class="card" role="dialog" aria-modal="true" aria-label="类目适配">
    <header>
      <h3>类目适配</h3>
      <button class="close" aria-label="关闭">✕</button>
    </header>
    <div class="body">
      <div class="status">正在判断商品类目…</div>
      <div class="row"><div class="k">当前类目</div><div class="v muted current">（未选择）</div></div>
      <div class="rec" hidden>
        <div class="leaf"></div>
        <div class="scene"></div>
        <div class="reason"></div>
      </div>
      <div class="warn" hidden></div>
      <div class="candidates" hidden></div>
    </div>
    <footer>
      <button class="btn apply primary" disabled>应用类目</button>
      <button class="btn close2">关闭</button>
    </footer>
  </div>
</div>`;

export default defineContentScript({
  matches: ['https://erp.91miaoshou.com/*'],
  allFrames: true,
  runAt: 'document_idle',
  main() {
    let activeDialog: { close(): void } | null = null;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    let injected = false;

    void dlog('miaoshou', '商品本地化脚本已加载', {
      url: location.href.slice(0, 140),
      frame: window.top === window ? 'top' : 'iframe',
    });
    void ensureIcon();
    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', () => scheduleScan());

    function scheduleScan(): void {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        ensureIcon();
      }, SCAN_DEBOUNCE_MS);
    }

    /** 元素可见（尺寸非零且未被隐藏） */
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

    /** 收集指定根下所有叶子文案节点 */
    function leafTexts(root: ParentNode): HTMLElement[] {
      return Array.from(root.querySelectorAll<HTMLElement>('label, span, div, p')).filter(
        (el) => el.children.length === 0,
      );
    }

    /** 最近表单项容器 */
    function closestFormItem(el: Element): HTMLElement | null {
      // 精确匹配表单项容器；不能用 [class*="form-item"]，否则会命中 jx-form-item__label 自身
      return el.closest<HTMLElement>('.jx-form-item, .el-form-item, .pro-form-item');
    }

    /** TinyMCE 编辑区：真实可编辑节点在同源 iframe 的 body 里 */
    function locateTinymceBody(): HTMLElement | null {
      const labels = leafTexts(document).filter(
        (el) => isVisible(el) && DESC_LABEL_RE.test(labelText(el.textContent ?? '')),
      );
      for (const label of labels.sort((a, b) => depthOf(b) - depthOf(a))) {
        const item = closestFormItem(label) ?? label.parentElement;
        if (!item) continue;
        const iframe = item.querySelector<HTMLIFrameElement>(
          'iframe.tox-edit-area__iframe, iframe[id*="tinymce" i], iframe[title*="rich" i]',
        );
        try {
          const body = iframe?.contentDocument?.body;
          if (body) return body;
        } catch {
          // 跨域 iframe，跳过
        }
      }
      return null;
    }

    /** 描述字段：TinyMCE iframe body 优先，其次 textarea / contenteditable */
    function locateDescriptionField(): EditableField | null {
      return locateTinymceBody() ?? locateDescriptionField();
    }

    /** 可编辑输入框/文本域 */
    function editableFields(scope: ParentNode): Array<HTMLInputElement | HTMLTextAreaElement> {
      return Array.from(scope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).filter(
        (el) => el.type !== 'password' && !el.readOnly && !el.disabled && isVisible(el),
      );
    }

    /** 可编辑富文本（contenteditable 为空串或 true 都算） */
    function editableContentEditables(scope: ParentNode): HTMLElement[] {
      return Array.from(scope.querySelectorAll<HTMLElement>('[contenteditable]')).filter(
        (el) =>
          el.getAttribute('contenteditable') !== 'false' &&
          !el.closest('[contenteditable="false"]') &&
          isVisible(el),
      );
    }

    type EditableField = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

    /** 字段类型约束：text=单行输入框（标题），rich=文本域/富文本（描述），any=不限 */
    type FieldKind = 'any' | 'text' | 'rich';

    /** 该容器里是否含别的表单项标签（防止向上越界到相邻字段） */
    function containsOtherFormItem(scope: HTMLElement, self: HTMLElement): boolean {
      for (const label of Array.from(scope.querySelectorAll<HTMLElement>('[class*="form-item__label"]'))) {
        if (label === self || label.contains(self) || self.contains(label)) continue;
        return true;
      }
      return false;
    }

    /** 按标签文案定位字段（标签 → 表单项 → 首个符合类型的可编辑控件） */
    function findFieldByLabel(
      pattern: RegExp,
      kind: FieldKind = 'any',
    ): { field: EditableField; label: HTMLElement } | null {
      const labels = leafTexts(document).filter(
        (el) => isVisible(el) && pattern.test(labelText(el.textContent ?? '')),
      );
      // 取最深的标签节点，避免命中整块容器
      const byDepth = labels.sort((a, b) => depthOf(b) - depthOf(a));
      for (const label of byDepth) {
        const start = closestFormItem(label) ?? label.parentElement;
        for (let cur: HTMLElement | null = start, depth = 0; cur && depth < 7; cur = cur.parentElement, depth += 1) {
          // 越过表单项边界就不再向上找，避免命中标题等其他字段
          if (cur !== start && containsOtherFormItem(cur, label)) break;
          if (kind === 'rich') {
            const rich = editableContentEditables(cur);
            if (rich.length) return { field: rich[0]!, label };
            const areas = editableFields(cur).filter((el) => el instanceof HTMLTextAreaElement);
            if (areas.length) return { field: areas[0]!, label };
            continue;
          }
          const editable =
            kind === 'text'
              ? editableFields(cur).filter((el) => el instanceof HTMLInputElement)
              : editableFields(cur);
          if (editable.length) return { field: editable[0]!, label };
          if (kind !== 'text') {
            const rich = editableContentEditables(cur);
            if (rich.length) return { field: rich[0]!, label };
          }
        }
      }
      return null;
    }

    function depthOf(el: Element): number {
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth += 1;
      return depth;
    }

    /** 按 placeholder 兜底定位输入框（标签缺失或被隐藏时） */
    function findFieldByPlaceholder(pattern: RegExp, kind: FieldKind = 'any'): EditableField | null {
      const list = Array.from(
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
      ).filter((el) => {
        if (el.type === 'password' || el.readOnly || el.disabled || !isVisible(el)) return false;
        if (kind === 'text' && !(el instanceof HTMLInputElement)) return false;
        if (kind === 'rich' && !(el instanceof HTMLTextAreaElement)) return false;
        return pattern.test(el.placeholder ?? '');
      });
      return list[0] ?? null;
    }

    /** 定位字段：标签文案优先，placeholder 兜底 */
    function locateField(
      pattern: RegExp,
      placeholder: RegExp,
      kind: FieldKind = 'any',
    ): EditableField | null {
      return findFieldByLabel(pattern, kind)?.field ?? findFieldByPlaceholder(placeholder, kind);
    }

    /** 读字段值 */
    function readField(field: EditableField): string {
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field.value;
      return normalizeText(field.innerText ?? field.textContent ?? '');
    }

    /** 写字段值（原生 setter + input/change，保证 v-model/富文本收到变更） */
    function writeField(field: EditableField, value: string): void {
      if (field instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(field, value);
        else field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      if (field instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(field, value);
        else field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      // contenteditable：直接写文本并派发 input
      field.textContent = value;
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    /** 是否为富文本字段（非 input/textarea） */
    function isRichField(field: EditableField): boolean {
      return !(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement);
    }

    /**
     * 富文本拼接：在编辑器开头插入译文节点，保留原有内容与格式。
     * 已拼接（开头即译文）时跳过，避免重复叠加。
     */
    /** TinyMCE 的隐藏 textarea 不会随 DOM 改动自动同步，手动回写防止保存时丢失 */
    function syncTinymceTextarea(field: HTMLElement): void {
      try {
        const frame = field.ownerDocument.defaultView?.frameElement;
        if (!frame) return;
        const scope = frame.closest('.tinymce-container') ?? frame.parentElement;
        const textarea = scope?.querySelector<HTMLTextAreaElement>('textarea');
        if (textarea) textarea.value = field.innerHTML;
      } catch {
        // 跨域或结构不同，忽略
      }
    }

    /**
     * 移除开头由上次翻译插入的富文本块（再次翻译时替换旧译文）。
     * 只在开头文本与旧译文完全一致时移除，用户改过描述则不动，退回追加逻辑。
     */
    function removeLeadingRichText(field: HTMLElement, text: string): void {
      const target = text.replace(/\s+/g, '');
      if (!target) return;
      let acc = '';
      const removeNodes: Node[] = [];
      for (let node: Node | null = field.firstChild; node; node = node.nextSibling) {
        const t = (node.textContent ?? '').replace(/\s+/g, '');
        if (acc === target) {
          // 前缀已匹配完，顺带清掉紧随其后的空行节点
          if (!t) {
            removeNodes.push(node);
            continue;
          }
          break;
        }
        if (!t) continue;
        if (!target.startsWith(acc + t)) return;
        acc += t;
        removeNodes.push(node);
      }
      if (acc !== target) return;
      for (const node of removeNodes) node.parentNode?.removeChild(node);
    }

    function prependRichText(field: HTMLElement, text: string): void {
      const compact = (s: string): string => s.replace(/\s+/g, '');
      if (compact(field.textContent ?? '').startsWith(compact(text))) return;

      // TinyMCE 的 body 属于 iframe 文档，节点与事件必须用该文档创建
      const doc = field.ownerDocument;
      const view = doc.defaultView ?? window;
      const fragment = doc.createDocumentFragment();
      for (const line of text.split(/\n{1,}/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const p = doc.createElement('div');
        p.textContent = trimmed;
        fragment.appendChild(p);
      }
      // 译文与原描述之间留一个空行
      const spacer = doc.createElement('div');
      spacer.appendChild(doc.createElement('br'));
      fragment.appendChild(spacer);

      field.insertBefore(fragment, field.firstChild);
      field.dispatchEvent(new view.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      field.dispatchEvent(new view.Event('change', { bubbles: true }));
      syncTinymceTextarea(field);
    }

    /** 是否位于 SKU 面板内 */
    function panelRootOf(el: HTMLElement): HTMLElement | null {
      let cur = el.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 10; depth += 1, cur = cur.parentElement) {
        if (PANEL_TEXT_RE.test(normalizeText(cur.textContent ?? ''))) return cur;
      }
      return null;
    }

    /** 规格行标签节点 */
    function specLabelLeaves(): HTMLElement[] {
      return leafTexts(document).filter(
        (el) => isVisible(el) && SPEC_LABEL_RE.test(labelText(el.textContent ?? '')),
      );
    }

    /** 由标签向上找规格行（第一个包含下拉控件的祖先） */
    function rowOfLabel(label: HTMLElement): HTMLElement | null {
      let cur = label.parentElement;
      for (let depth = 0; cur && depth < 4; depth += 1, cur = cur.parentElement) {
        if (cur.querySelector(SELECT_SELECTOR)) return cur;
      }
      return null;
    }

    /** 下拉控件展示文本（规格维度名） */
    function selectDisplayText(select: HTMLElement): string {
      const label = select.querySelector<HTMLElement>(
        '.jx-select__placeholder, .jx-select__selected-item:not(.jx-select__input-wrapper), .el-select__placeholder, .el-select__selected-item',
      );
      if (label && isVisible(label)) {
        const text = normalizeText(label.textContent ?? '');
        if (text) return text;
      }
      const value = normalizeText(select.querySelector<HTMLInputElement>('input')?.value ?? '');
      if (value) return value;
      return normalizeText(select.textContent ?? '').slice(0, 40);
    }

    /** 是否为下拉控件内部输入框 */
    function isSelectInput(el: HTMLInputElement): boolean {
      return !!el.closest(SELECT_SELECTOR);
    }

    /** 收集 SKU 规格值输入框（与 sku-rename 保持一致） */
    function collectSkuValueInputs(scope: ParentNode): HTMLInputElement[] {
      const inputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input')).filter(
        (el) => !el.readOnly && !el.disabled && isVisible(el) && !isSelectInput(el),
      );
      const withCounter = inputs.filter((el) => {
        const probe = el.parentElement?.parentElement ?? el.parentElement;
        return !!probe && /\d+\s*\/\s*\d+/.test(normalizeText(probe.textContent ?? ''));
      });
      if (withCounter.length) return withCounter;
      return inputs.filter((el) => el.maxLength > 0 && el.maxLength !== 524288);
    }

    /** 该元素是否含另一个规格行标签（用于判断兄弟节点是否进入下一组规格） */
    function isSpecRow(el: Element): boolean {
      return leafTexts(el).some(
        (node) => isVisible(node) && SPEC_LABEL_RE.test(labelText(node.textContent ?? '')),
      );
    }

    /**
     * 单规格行的值输入框；行内取不到时沿后续兄弟节点找第一组
     * （规格表头与规格值网格可能是兄弟节点）。
     */
    function groupInputs(row: HTMLElement): HTMLInputElement[] {
      const own = collectSkuValueInputs(row);
      if (own.length) return own;
      if (!row.parentElement) return [];
      let sib = row.nextElementSibling;
      for (let depth = 0; sib && depth < 6; depth += 1, sib = sib.nextElementSibling) {
        if (isSpecRow(sib)) break;
        const list = collectSkuValueInputs(sib);
        if (list.length) return list;
      }
      return [];
    }

    /** 规格行集合：每行返回维度名 + 值输入框 */
    function specRows(): { dimension: string; inputs: HTMLInputElement[] }[] {
      const rows: { row: HTMLElement; dimension: string }[] = [];
      for (const label of specLabelLeaves()) {
        const row = rowOfLabel(label);
        if (!row) continue;
        if (!panelRootOf(row)) continue;
        if (rows.some((r) => r.row === row)) continue;
        const select = row.querySelector(SELECT_SELECTOR);
        rows.push({ row, dimension: select ? selectDisplayText(select as HTMLElement) : '' });
      }
      return rows.map(({ row, dimension }) => ({ dimension, inputs: groupInputs(row) }));
    }

    /** 提取商品本地化输入 */
    function extractProduct(): ProductLocalizationInput {
      const titleField = locateField(TITLE_LABEL_RE, /标题/, 'text');
      const descField = locateDescriptionField();
      const title = titleField ? readField(titleField) : '';
      const description = descField ? readField(descField) : '';

      const attributes: Record<string, string> = {};
      const sku: ProductLocalizationInput['sku'] = [];
      for (const row of specRows()) {
        const values = row.inputs.map((el) => el.value.trim()).filter(Boolean);
        if (!values.length) continue;
        if (row.dimension) attributes[row.dimension] = values.join(' / ');
        for (const v of values) {
          sku.push({
            id: `${row.dimension || 'sku'}:${v}`,
            attributes: row.dimension ? { [row.dimension]: v } : { 规格: v },
          });
        }
      }
      return {
        title,
        description,
        attributes,
        sku,
        url: location.href.slice(0, 300),
      };
    }

    /** 编辑区底部工具栏 */
    function editorFooter(): HTMLElement | null {
      return document.querySelector<HTMLElement>(EDITOR_FOOTER_SELECTOR);
    }

    /** 工具栏里的「一键翻译」按钮（作为插入锚点） */
    function findTranslateButton(footer: HTMLElement): HTMLButtonElement | null {
      const byClass = footer.querySelector<HTMLButtonElement>(`button.${TRANSLATE_BTN_CLASS}`);
      if (byClass) return byClass;
      return (
        Array.from(footer.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          (b.textContent ?? '').includes('一键翻译'),
        ) ?? null
      );
    }

    /** 找不到锚点时的结构采样（10s 节流），便于回补选择器 */
    let lastMissLogAt = 0;
    function logUnrecognized(footer: HTMLElement | null): void {
      const now = Date.now();
      if (now - lastMissLogAt < 10_000) return;
      lastMissLogAt = now;
      const buttons = footer
        ? Array.from(footer.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim()).slice(0, 20)
        : [];
      void dlog('miaoshou', '商品本地化：未找到一键翻译按钮', {
        url: location.href.slice(0, 140),
        hasFooter: !!footer,
        buttons,
      });
    }

    /** 工具栏按钮：样式对齐「一键翻译」，紧邻插入 */
    function buildIcon(): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jx-button jx-button--primary jx-button--default is-plain pro-button';
      btn.title = '商品本地化翻译（标题 / 描述 / SKU）';
      btn.setAttribute('aria-label', '商品本地化翻译');
      btn.setAttribute(ICON_ATTR, '1');
      btn.style.cssText = 'display:inline-flex;align-items:center;gap:4px;';
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M3 5h12M9 3v2m1.5 0h-3m6 4-1 8m-1 3h4l-1-8m-3 0a1.5 1.5 0 1 0-3 0m3 0H9.5"/>' +
        '<path d="M4 19h16"/></svg>本地化翻译';
      return btn;
    }

    /** 保证按钮存在且只注入一次 */
    function ensureIcon(): void {
      try {
        ensureIconInner();
      } catch (e) {
        console.error('[EchoTik][miaoshou] 商品本地化注入失败', e);
      }
    }

    function ensureIconInner(): void {
      ensureCategoryFitButton();
      const footer = editorFooter();
      const anchor = footer ? findTranslateButton(footer) : null;
      if (!anchor) {
        if (injected) {
          document.querySelector(`[${ICON_ATTR}]`)?.remove();
          injected = false;
        }
        if (footer) logUnrecognized(footer);
        return;
      }
      // 「一键翻译」被 .jx-dropdown 包裹，按钮插在包裹层之后，因此按包裹层父级判断是否已注入
      const wrapper = anchor.closest('.jx-dropdown') ?? anchor;
      const existing = wrapper.parentElement?.querySelector(`[${ICON_ATTR}]`);
      if (existing) {
        injected = true;
        return;
      }
      document.querySelector(`[${ICON_ATTR}]`)?.remove();
      const btn = buildIcon();
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!guardAlive()) return;
        void openDialog();
      });
      // 「一键翻译」被 .jx-dropdown 包裹，插到包裹层之后才与按钮同排
      (anchor.closest('.jx-dropdown') ?? anchor).after(btn);
      injected = true;
    }

    /** 类目表单项标签（类目&属性 tab） */
    function categoryLabel(): HTMLElement | null {
      const labels = Array.from(
        document.querySelectorAll<HTMLElement>('.collect-box-editor .jx-form-item__label'),
      );
      return labels.find((l) => (l.textContent ?? '').replace(/\s+/g, '').startsWith('类目')) ?? null;
    }

    /** 类目级联输入框 */
    function categoryInput(): HTMLInputElement | null {
      return document.querySelector<HTMLInputElement>(
        '.collect-box-editor .category-selector-box input.jx-input__inner',
      );
    }

    /** 当前类目路径（级联显示值按 / 或 > 切分） */
    function readCategoryPath(): string[] {
      const value = categoryInput()?.value ?? '';
      return value
        .split(/\s*[/>]\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    /** 在「重新同步类目」旁注入「智能适配类目」 */
    function ensureCategoryFitButton(): void {
      const label = categoryLabel();
      if (!label) {
        document.querySelector(`[${CATEGORY_BTN_ATTR}]`)?.remove();
        return;
      }
      if (label.querySelector(`[${CATEGORY_BTN_ATTR}]`)) return;
      document.querySelector(`[${CATEGORY_BTN_ATTR}]`)?.remove();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jx-button jx-button--small label-operator pro-button';
      btn.style.cssText = 'margin-left:6px;';
      btn.setAttribute(CATEGORY_BTN_ATTR, '1');
      btn.textContent = '智能适配类目';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!guardAlive()) return;
        openCategoryDialog();
      });
      const operator = label.querySelector('button.label-operator');
      if (operator) operator.after(btn);
      else label.appendChild(btn);
    }

    /** 轮询等待条件成立 */
    function waitFor<T>(probe: () => T | null, timeoutMs: number): Promise<T | null> {
      return new Promise((resolve) => {
        const start = Date.now();
        const tick = (): void => {
          const value = probe();
          if (value) return resolve(value);
          if (Date.now() - start > timeoutMs) return resolve(null);
          setTimeout(tick, 150);
        };
        tick();
      });
    }

    /** 级联搜索结果项（过滤「无匹配数据」） */
    function suggestionItems(): { el: HTMLElement; label: string }[] {
      return Array.from(document.querySelectorAll<HTMLElement>('.jx-cascader__suggestion-list li'))
        .map((el) => ({ el, label: (el.textContent ?? '').replace(/\s+/g, ' ').trim() }))
        .filter((x) => x.label && x.label !== '无匹配数据');
    }

    /** 打开级联并按关键词搜索，返回候选 */
    async function searchCategory(keyword: string): Promise<{ el: HTMLElement; label: string }[]> {
      const input = categoryInput();
      if (!input) return [];
      input.click();
      await new Promise((r) => setTimeout(r, 400));
      input.focus();
      setInputValue(input, '');
      await new Promise((r) => setTimeout(r, 200));
      setInputValue(input, keyword);
      await waitFor(() => suggestionItems().length > 0, 6000);
      return suggestionItems();
    }

    /** 从候选里挑精确命中（形如「收纳包(...)」） */
    function pickBestCandidate(
      items: { el: HTMLElement; label: string }[],
      leaf: string,
    ): { el: HTMLElement; label: string } | null {
      const target = leaf.replace(/\s+/g, '');
      return items.find((x) => x.label.replace(/\s+/g, '').startsWith(target)) ?? null;
    }

    /** 点选候选并校验已写入 */
    async function pickCandidate(el: HTMLElement, keyword: string): Promise<boolean> {
      el.click();
      await new Promise((r) => setTimeout(r, 900));
      const value = (categoryInput()?.value ?? '').trim();
      return !!value && value !== keyword;
    }

    /** 原生 setter 写值，保证 Vue 收到 input */
    function setInputValue(input: HTMLInputElement, value: string): void {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(input, value);
      else input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }



    /** 类目适配弹窗：不匹配时调 LLM 推荐并支持一键写入 */
    function openCategoryDialog(): void {
      document.getElementById(CATEGORY_DIALOG_HOST_ID)?.remove();
      const host = document.createElement('div');
      host.id = CATEGORY_DIALOG_HOST_ID;
      host.style.cssText = 'all: initial;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = CATEGORY_DIALOG_HTML;

      const pick = <T extends Element>(sel: string): T => root.querySelector(sel) as T;
      const statusEl = pick<HTMLElement>('.status');
      const currentEl = pick<HTMLElement>('.current');
      const recEl = pick<HTMLElement>('.rec');
      const leafEl = pick<HTMLElement>('.rec .leaf');
      const sceneEl = pick<HTMLElement>('.rec .scene');
      const reasonEl = pick<HTMLElement>('.rec .reason');
      const warnEl = pick<HTMLElement>('.warn');
      const applyBtn = pick<HTMLButtonElement>('.apply');
      const candidatesEl = pick<HTMLElement>('.candidates');
      const mask = pick<HTMLElement>('.mask');

      const path = readCategoryPath();
      currentEl.textContent = path.length ? path.join(' > ') : '（未选择）';

      const close = (): void => {
        document.removeEventListener('keydown', onKey, true);
        host.remove();
      };
      const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') close();
      };
      for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('.close, .close2'))) {
        btn.addEventListener('click', close);
      }
      mask.addEventListener('click', (e) => {
        if (e.target === mask) close();
      });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(host);

      let leaf = '';

      void (async () => {
        try {
          const product = extractProduct();
          const res = await sendMsg('categoryFit.run', {
            input: {
              title: product.title,
              description: product.description,
              currentPath: path,
            },
          });
          if (res.matched) {
            statusEl.textContent = '当前类目已在允许清单内，无需适配。';
            return;
          }
          const rec = res.recommendation;
          if (!rec) {
            statusEl.textContent = '未能从允许清单中匹配到合适类目。';
            statusEl.className = 'status err';
            if (res.warnings.length) {
              warnEl.hidden = false;
              warnEl.textContent = `⚠ ${res.warnings.join('；')}`;
            }
            return;
          }
          leaf = rec.leaf;
          statusEl.textContent = `推荐类目（置信度 ${rec.confidence}）`;
          recEl.hidden = false;
          leafEl.textContent = rec.leaf;
          sceneEl.textContent = rec.scene;
          reasonEl.textContent = rec.reason || '—';
          if (res.warnings.length) {
            warnEl.hidden = false;
            warnEl.textContent = `⚠ ${res.warnings.join('；')}`;
          }
          applyBtn.disabled = false;
        } catch (e) {
          statusEl.textContent = isContextInvalidated(e)
            ? '插件已更新，当前页面脚本已失效，请刷新页面（F5）后重试。'
            : `判断失败：${e instanceof Error ? e.message : String(e)}`;
          statusEl.className = 'status err';
        }
      })();

      /** 渲染候选列表，供类目名与清单不完全一致时人工确认 */
      const renderCandidates = (items: { el: HTMLElement; label: string }[], keyword: string): void => {
        candidatesEl.hidden = false;
        candidatesEl.textContent = '';
        const tip = document.createElement('div');
        tip.className = 'tip';
        tip.textContent = '妙手类目名与清单不一致，请选择最接近的一项：';
        candidatesEl.appendChild(tip);
        for (const item of items.slice(0, 8)) {
          const option = document.createElement('button');
          option.type = 'button';
          option.textContent = item.label;
          option.addEventListener('click', () => {
            statusEl.textContent = '正在写入类目…';
            void (async () => {
              const ok = await pickCandidate(item.el, keyword);
              statusEl.textContent = ok
                ? `已选择类目：${item.label}，请确认后保存。`
                : '未能自动选中，请在类目框手动搜索选择。';
              statusEl.className = ok ? 'status' : 'status err';
              candidatesEl.hidden = ok;
              void dlog('miaoshou', '类目适配已应用', {
                keyword,
                picked: item.label,
                ok,
                url: location.href.slice(0, 140),
              });
            })();
          });
          candidatesEl.appendChild(option);
        }
      };

      applyBtn.addEventListener('click', () => {
        if (!leaf) return;
        applyBtn.disabled = true;
        candidatesEl.hidden = true;
        candidatesEl.textContent = '';
        statusEl.textContent = '正在搜索类目…';
        void (async () => {
          try {
            // 1. 全名搜索，精确命中直接写入
            let items = await searchCategory(leaf);
            const best = pickBestCandidate(items, leaf);
            if (best) {
              const ok = await pickCandidate(best.el, leaf);
              statusEl.textContent = ok
                ? `已选择类目：${best.label}，请确认后保存。`
                : '未能自动选中，请在类目框手动搜索选择。';
              statusEl.className = ok ? 'status' : 'status err';
              void dlog('miaoshou', '类目适配已应用', { leaf, picked: best.label, ok });
              return;
            }
            // 2. 全名无命中时退到前两字，列出候选人工确认
            if (!items.length) items = await searchCategory(leaf.slice(0, 2));
            if (!items.length) {
              statusEl.textContent = '类目库没有搜到对应项，请手动选择。';
              statusEl.className = 'status err';
              return;
            }
            statusEl.textContent = `清单类目「${leaf}」未精确命中，请从候选中确认：`;
            statusEl.className = 'status';
            renderCandidates(items, leaf.slice(0, 2));
          } catch (e) {
            statusEl.textContent = `写入失败：${e instanceof Error ? e.message : String(e)}`;
            statusEl.className = 'status err';
          }
        })();
      });
    }

    /** 打开弹窗：已应用过翻译的商品先展示上次前后对比，其余直接翻译 */
    async function openDialog(): Promise<void> {
      try {
        const input = extractProduct();
        if (!input.title.trim() && !input.description.trim() && !input.sku.length) {
          void dlog('miaoshou', '商品本地化：未提取到任何内容', { url: location.href.slice(0, 160) });
          return;
        }
        const [records, drafts, localizeConfig] = await Promise.all([
          storageGet('localization_applied').catch(() => [] as LocalizationAppliedRecord[]),
          storageGet('localization_drafts').catch(() => ({} as Record<string, string>)),
          storageGet('localization_config').catch(() => null),
        ]);
        const previous = findAppliedRecord(records, input.title);
        // 补充信息按「原始中文标题」缓存：已翻译过的商品用记录里的中文标题取
        const draftKey = (previous?.sourceTitle ?? input.title).trim();
        const extraInfo = drafts[draftKey] ?? previous?.extraInfo ?? '';
        // 展示实际生效的提示词：配置了自定义就用自定义，否则用内置默认
        const prompts = {
          system: localizeConfig?.system_prompt?.trim() || LOCALIZATION_SYSTEM_PROMPT,
          user: localizeConfig?.user_prompt_template?.trim() || LOCALIZATION_USER_PROMPT_TEMPLATE,
        };
        const host = buildDialog(input, previous, extraInfo, prompts);
        document.body.appendChild(host);
      } catch (e) {
        console.error('[EchoTik][miaoshou] 打开本地化弹窗失败', e);
        void dlog('miaoshou', '打开本地化弹窗失败', {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    /** 构建弹窗并触发后台翻译 */
    /** 顶部轻提示：3 秒自动消失，也可点 ✕ 立即关闭 */
    function showToast(message: string): void {
      document.getElementById(TOAST_HOST_ID)?.remove();
      const host = document.createElement('div');
      host.id = TOAST_HOST_ID;
      host.style.cssText = 'all: initial;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = TOAST_HTML;
      const toast = root.querySelector<HTMLElement>('.toast')!;
      const msg = root.querySelector<HTMLElement>('.msg')!;
      msg.textContent = message;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        toast.classList.remove('show');
        window.setTimeout(() => host.remove(), 200);
      };
      root.querySelector<HTMLElement>('.close')!.addEventListener('click', close);
      document.body.appendChild(host);
      requestAnimationFrame(() => toast.classList.add('show'));
      window.setTimeout(close, 3000);
    }

    function buildDialog(
      input: ProductLocalizationInput,
      previous: LocalizationAppliedRecord | null = null,
      extraInfo = '',
      prompts: { system: string; user: string } = {
        system: LOCALIZATION_SYSTEM_PROMPT,
        user: LOCALIZATION_USER_PROMPT_TEMPLATE,
      },
    ): HTMLElement {
      activeDialog?.close();
      const host = document.createElement('div');
      host.id = DIALOG_HOST_ID;
      host.style.cssText = 'all: initial;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = DIALOG_HTML;

      const pick = <T extends Element>(sel: string): T => root.querySelector(sel) as T;
      const statusEl = pick<HTMLElement>('.status');
      const extraInput = pick<HTMLTextAreaElement>('.extra-input');
      extraInput.value = extraInfo;
      const factsBlock = pick<HTMLElement>('.facts-block');

      /** 顶部参考信息：目标语言、上次翻译时间、页面自动抓取字段 */
      function renderFacts(): void {
        factsBlock.textContent = '';
        const l = document.createElement('div');
        l.className = 'label';
        l.textContent = '翻译参考信息';
        const box = document.createElement('div');
        box.className = 'val';
        const lines = ['目标语言：墨西哥西班牙语（es-MX）｜源语言：中文（zh-CN）'];
        if (previous) {
          const at = new Date(previous.at);
          const when = Number.isNaN(at.getTime()) ? previous.at : at.toLocaleString('zh-CN');
          lines.push(`上次翻译：${when}`);
        }
        box.textContent = lines.join('\n');
        factsBlock.append(l, box);
      }
      renderFacts();

      // 翻译规范与提示词：让运营知道标题/描述/SKU 的生成标准
      pick<HTMLElement>('.guide-title-text').textContent = LOCALIZATION_GUIDE.title;
      pick<HTMLElement>('.guide-desc-text').textContent = LOCALIZATION_GUIDE.description;
      pick<HTMLElement>('.guide-sku-text').textContent = LOCALIZATION_GUIDE.sku;
      pick<HTMLElement>('.prompt-system').textContent = prompts.system;
      pick<HTMLElement>('.prompt-user').textContent = prompts.user;
      const titleBlock = pick<HTMLElement>('.title-block');
      const descBlock = pick<HTMLElement>('.desc-block');
      const skuBlock = pick<HTMLElement>('.sku-block');
      const applyBtn = pick<HTMLButtonElement>('.apply');
      const retranslateBtn = pick<HTMLButtonElement>('.retranslate');
      const mask = pick<HTMLElement>('.mask');

      /** 标题/描述字段引用（写回用） */
      const titleField = locateField(TITLE_LABEL_RE, /标题/, 'text');
      const descField = locateDescriptionField();

      /** 补充信息草稿：按原始中文标题缓存，重开弹窗时回填 */
      function saveDraft(): void {
        const key = (previous?.sourceTitle ?? input.title).trim();
        const text = extraInput.value.trim();
        if (!key) return;
        void (async () => {
          try {
            const drafts = await storageGet('localization_drafts');
            const next = { ...drafts };
            if (text) next[key] = text;
            else delete next[key];
            await storageSet('localization_drafts', next);
          } catch {
            // 草稿保存失败不影响翻译
          }
        })();
      }

      function close(): void {
        saveDraft();
        document.removeEventListener('keydown', onKeydown, true);
        host.remove();
        if (activeDialog === handle) activeDialog = null;
      }
      const onKeydown = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') close();
      };
      for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('.close, .close2'))) {
        btn.addEventListener('click', close);
      }
      mask.addEventListener('click', (e) => {
        if (e.target === mask) close();
      });
      document.addEventListener('keydown', onKeydown, true);

      const handle = { close };
      activeDialog = handle;

      let result: ProductLocalizationResult | null = null;
      /** 本次翻译使用的输入（再次翻译时由历史记录还原为中文原文） */
      let translationInput: ProductLocalizationInput = input;

      function renderSection(section: HTMLElement, label: string, zh: string, es: string): void {
        section.textContent = '';
        const l = document.createElement('div');
        l.className = 'label';
        l.textContent = label;
        const zhEl = document.createElement('div');
        zhEl.className = 'val zh';
        zhEl.textContent = zh || '（空）';
        const esEl = document.createElement('div');
        esEl.className = 'val es';
        esEl.textContent = es || '（空）';
        section.append(l, zhEl, esEl);
      }

      function renderSku(r: ProductLocalizationResult): void {
        skuBlock.textContent = '';
        const mappings = Object.entries(r.sku.value_mapping);
        if (!mappings.length) {
          skuBlock.style.display = 'none';
          return;
        }
        skuBlock.style.display = '';
        const l = document.createElement('div');
        l.className = 'label';
        l.textContent = 'SKU 值翻译';
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const h of ['标准中文', 'es-MX']) {
          const th = document.createElement('th');
          th.textContent = h;
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (const [from, to] of mappings) {
          const tr = document.createElement('tr');
          const td1 = document.createElement('td');
          const standard = normalizeSkuValue(from);
          td1.textContent = standard;
          if (standard !== from) {
            // 原名含营销词/装饰符号时，悬停可见原始写法
            td1.title = `原始：${from}`;
            const raw = document.createElement('span');
            raw.className = 'raw';
            raw.textContent = from;
            td1.appendChild(raw);
          }
          const td2 = document.createElement('td');
          td2.textContent = to;
          tr.append(td1, td2);
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        skuBlock.append(l, table);
      }

      /** 渲染上次已应用记录的前后对比（二次点击时先展示，不调用模型） */
      function renderApplied(record: LocalizationAppliedRecord): void {
        const at = new Date(record.at);
        const when = Number.isNaN(at.getTime()) ? record.at : at.toLocaleString('zh-CN');
        statusEl.textContent = `上次已应用翻译（${when}），以下为上次的前后对比。`;
        statusEl.className = 'status';
        renderSection(titleBlock, '标题', record.sourceTitle, record.targetTitle);
        renderSection(descBlock, '描述', record.sourceDescription, record.targetDescription);
        skuBlock.textContent = '';
        if (!record.sku.length) {
          skuBlock.style.display = 'none';
          return;
        }
        skuBlock.style.display = '';
        const l = document.createElement('div');
        l.className = 'label';
        l.textContent = 'SKU 值对照';
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const h of ['维度', '翻译前（中文）', '翻译后（es-MX）']) {
          const th = document.createElement('th');
          th.textContent = h;
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (const pair of record.sku) {
          const tr = document.createElement('tr');
          for (const text of [pair.dimension, pair.from, pair.to]) {
            const td = document.createElement('td');
            td.textContent = text || '—';
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        skuBlock.append(l, table);
      }

      function render(r: ProductLocalizationResult): void {
        statusEl.textContent = '翻译完成，请确认后点「应用翻译」。';
        statusEl.className = 'status';
        renderSection(titleBlock, '标题', r.content['zh-CN'].title, r.content['es-MX'].title);
        renderSection(descBlock, '描述', r.content['zh-CN'].description, r.content['es-MX'].description);
        renderSku(r);
        if (r.warnings.length) {
          const w = document.createElement('div');
          w.className = 'warn';
          w.textContent = `⚠ ${r.warnings.join('；')}`;
          skuBlock.appendChild(w);
        }
        applyBtn.disabled = false;
      }

      async function run(source: ProductLocalizationInput): Promise<void> {
        translationInput = source;
        statusEl.textContent = '正在提取并翻译（本地模型，请稍候）…';
        statusEl.className = 'status';
        try {
          result = await sendMsg('productLocalize.run', { input: source });
          render(result);
        } catch (e) {
          statusEl.textContent = isContextInvalidated(e)
            ? '插件已更新，当前页面脚本已失效，请刷新页面（F5）后重试。'
            : `翻译失败：${e instanceof Error ? e.message : String(e)}`;
          statusEl.className = 'status err';
          void dlog('miaoshou', '商品本地化翻译失败', {
            error: e instanceof Error ? e.message : String(e),
            url: location.href.slice(0, 160),
          });
        }
      }

      async function apply(): Promise<void> {
        if (!result) return;
        const r = result;
        let applied = 0;
        if (titleField && r.content['es-MX'].title) {
          writeField(titleField, r.content['es-MX'].title);
          applied += 1;
        }
        const translatedDesc = r.content['es-MX'].description.trim();
        if (descField && titleField && descField === titleField) {
          // 防御：描述与标题定位到同一个控件时跳过，避免把描述写进标题
          void dlog('miaoshou', '描述字段与标题字段重合，已跳过描述写回', {
            url: location.href.slice(0, 140),
          });
        } else if (descField && translatedDesc) {
          if (isRichField(descField)) {
            // 再次翻译：先移除上次追加的译文块，再插入本次译文（保留原有格式与图片）
            if (previous) removeLeadingRichText(descField, previous.targetDescription);
            prependRichText(descField, translatedDesc);
          } else {
            const current = readField(descField).trim();
            const next = previous
              ? replaceAppliedDescription(current, previous.targetDescription, translatedDesc)
              : !current || current.startsWith(translatedDesc)
                ? current || translatedDesc
                : `${translatedDesc}\n\n${current}`;
            writeField(descField, next);
          }
          applied += 1;
        }
        const mapping = r.sku.value_mapping;
        const scopedMapping = r.sku.value_mapping_by_attribute ?? {};
        // 再次翻译时页面 SKU 已是西语，先按历史记录还原成中文再查新译文
        const reverse = previous ? buildSkuReverseMap(previous) : null;
        for (const row of specRows()) {
          // 维度内词典优先（如「尺寸」下的「小」译 Pequeño），回退扁平表
          const rowMapping = scopedMapping[row.dimension] ?? {};
          const reverseRow = reverse?.byAttribute[row.dimension] ?? {};
          for (const el of row.inputs) {
            const raw = el.value.trim();
            const sourceValue = reverse ? (reverseRow[raw] ?? reverse.global[raw] ?? raw) : raw;
            const standard = normalizeSkuValue(sourceValue);
            // 原值优先，未命中时按标准化中文值回退（LLM 输出的键是标准化后的值）
            const target =
              rowMapping[sourceValue] ?? mapping[sourceValue] ?? rowMapping[standard] ?? mapping[standard];
            if (target && target !== el.value) {
              writeField(el, target);
              applied += 1;
            }
          }
        }
        // 记录本次应用结果：下次点击先展示前后对比，而不是直接再翻译
        translationInput = { ...translationInput, extraInfo: extraInput.value.trim() };
        const record = buildAppliedRecord(
          translationInput,
          r,
          new Date().toISOString(),
          location.href.slice(0, 300),
        );
        try {
          const records = await storageGet('localization_applied');
          await storageSet('localization_applied', prependAppliedRecord(records, record));
        } catch (e) {
          console.warn('[EchoTik][miaoshou] 保存本地化应用记录失败', e);
        }
        statusEl.textContent = `已应用 ${applied} 处翻译（标题/描述/SKU）。`;
        statusEl.className = 'status';
        applyBtn.disabled = true;
        void dlog('miaoshou', '商品本地化已应用', { applied, url: location.href.slice(0, 160) });
        // 应用后关闭弹窗，改用轻提示反馈结果
        activeDialog?.close();
        showToast(`已应用 ${applied} 处翻译（标题 / 描述 / SKU），请确认后保存。`);
      }

      applyBtn.addEventListener('click', () => {
        void apply();
      });
      retranslateBtn.textContent = previous ? '再次翻译' : '开始翻译';
      retranslateBtn.addEventListener('click', () => {
        const extra = extraInput.value.trim();
        saveDraft();
        retranslateBtn.hidden = true;
        retranslateBtn.disabled = true;
        applyBtn.hidden = false;
        applyBtn.disabled = true;
        titleBlock.textContent = '';
        descBlock.textContent = '';
        skuBlock.textContent = '';
        skuBlock.style.display = '';
        const base = previous ? buildReplayInput(previous) : input;
        void run({ ...base, extraInfo: extra });
      });

      if (previous) {
        // 二次点击：先展示上次的前后对比，补充信息可继续编辑
        renderApplied(previous);
      } else {
        applyBtn.hidden = true;
        statusEl.textContent = '尚未翻译：可先填写补充信息，再点底部「开始翻译」。';
      }

      return host;
    }
  },
});
