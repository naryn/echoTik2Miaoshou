/**
 * 妙手 ERP 页面 content script（ISOLATED world）
 *
 * 仅服务于选品页「妙手搜标题」：把「TikTok 采集箱」标题匹配模式切到「单标题匹配」，
 * 再在产品标题筛选框填入整条标题并点击搜索。
 * 该页筛选条件无法通过 URL 预填（实测页面 bundle 不读取 query），只能走 DOM 自动化；
 * 全程复用浏览器登录态，不接触任何凭证。
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { wrapHandler } from '@/shared/messaging';
import { dlog } from '@/modules/debug/log';
import { normalizeText } from '@/modules/miaoshou/adapter';
import type { MiaoshouCollectBoxFailReason } from '@/shared/types/messages';

/** 等待标题筛选框出现的最长时间（SPA 首屏渲染 + 列表接口） */
const WAIT_INPUT_MS = 25_000;

export default defineContentScript({
  matches: ['https://erp.91miaoshou.com/*'],
  runAt: 'document_idle',
  main() {
    void browser.runtime
      .sendMessage({ type: 'cs.contentReady', payload: { site: 'miaoshou', url: location.href } })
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
        case 'miaoshou.fillCollectBoxSearch':
          return wrapHandler<'miaoshou.fillCollectBoxSearch'>(async (payload) => {
            try {
              return await fillTitleAndSearch(payload.title);
            } catch (e) {
              void dlog('miaoshou', '采集箱填入标题失败', {
                url: location.href.slice(0, 160),
                error: e instanceof Error ? e.message : String(e),
              });
              throw e;
            }
          })(msg.payload as { title: string }, null);
        default:
          return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: String(msg.type) } };
      }
    }

    /** 元素在视口内可见（尺寸非零且未被样式隐藏） */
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

    /** 未登录判定：登录页路径（妙手为 /account/login，兼容 hash 路由），或页面存在可见密码框 */
    function looksLoggedOut(): boolean {
      if (/\/login/i.test(`${location.pathname}${location.hash}`)) return true;
      return Array.from(document.querySelectorAll<HTMLInputElement>('input[type=password]')).some(isVisible);
    }

    /** 可编辑的筛选输入框（排除只读、密码与隐藏控件） */
    function editableFields(): Array<HTMLInputElement | HTMLTextAreaElement> {
      return Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).filter(
        (el) => el.type !== 'password' && !el.readOnly && !el.disabled && isVisible(el),
      );
    }

    /** 最近表单项容器（妙手 jx-form-item 与 Element Plus el-form-item 两套结构） */
    function closestFormItem(el: Element): HTMLElement | null {
      return el.closest<HTMLElement>('.jx-form-item, .el-form-item, [class*="form-item"]');
    }

    /** 查询表单范围：优先整个筛选表单，退回文档 */
    function filterScope(field: Element): ParentNode {
      return field.closest('.pro-query-form, form, [class*="query"]') ?? document;
    }

    /** 按精确文案找可见叶子元素（自定义组件没有稳定类名时最可靠） */
    function findLeafByText(scope: ParentNode, pattern: RegExp): HTMLElement | null {
      return (
        Array.from(scope.querySelectorAll<HTMLElement>('label, span, div, p')).find(
          (el) => el.children.length === 0 && isVisible(el) && pattern.test(normalizeText(el.textContent ?? '')),
        ) ?? null
      );
    }

    /** 在范围内找下拉组件根节点（jx-select / el-select，兜底任意 select 风格组件） */
    function selectRoots(scope: ParentNode, exclude?: Element): HTMLElement[] {
      const pick = (selector: string): HTMLElement[] =>
        Array.from(scope.querySelectorAll<HTMLElement>(selector)).filter(
          (el) => (!exclude || !el.contains(exclude)) && isVisible(el),
        );
      const primary = [...pick('.jx-select'), ...pick('.el-select')];
      if (primary.length) return primary;
      const loose = pick('[class*="select"]');
      const keeps = new Set<HTMLElement>(loose);
      // 只保留最外层，避免把控件内部的 wrapper/trigger 误当根节点
      return loose.filter((el) => {
        for (let p = el.parentElement; p && p !== scope; p = p.parentElement) {
          if (keeps.has(p as HTMLElement)) return false;
        }
        return true;
      });
    }

    /**
     * 查找「产品标题」筛选框
     * 优先按「产品标题」标签定位所在表单项（jx-form-item / el-form-item），避免误命中其它
     * 同样带「多个用逗号分隔」placeholder 的多关键词输入框；找不到标签时再按 placeholder 兜底。
     */
    function findTitleInput(): HTMLInputElement | HTMLTextAreaElement | null {
      const depthOf = (el: Element): number => {
        let depth = 0;
        for (let p = el.parentElement; p; p = p.parentElement) depth += 1;
        return depth;
      };
      const labels = Array.from(document.querySelectorAll<HTMLElement>('label, span, div'))
        .filter(
          (el) =>
            isVisible(el) &&
            normalizeText(el.textContent ?? '') === '产品标题' &&
            !el.querySelector('input, textarea, select, button'),
        )
        // 标签内可能有说明图标：取最深的那个节点，避免命中整块表单容器
        .sort((a, b) => depthOf(b) - depthOf(a));
      const editableIn = (start: HTMLElement): HTMLInputElement | HTMLTextAreaElement | null => {
        for (let cur: HTMLElement | null = start, depth = 0; cur && depth < 7; cur = cur.parentElement, depth += 1) {
          const editable = Array.from(cur.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).filter(
            (el) => el.type !== 'password' && !el.readOnly && !el.disabled && isVisible(el),
          );
          if (editable.length) return editable[0]!;
        }
        return null;
      };
      let fallback: HTMLInputElement | HTMLTextAreaElement | null = null;
      for (const label of labels) {
        const start = closestFormItem(label) ?? label.parentElement;
        const field = start ? editableIn(start) : null;
        if (!field) continue;
        // 数据表头也可能叫「产品标题」：优先筛选表单（form）里的那个
        if (filterScope(field) !== document) return field;
        fallback ??= field;
      }
      if (fallback) return fallback;
      // placeholder 兜底（多关键词模式下标题框 placeholder 形如「多个用逗号分隔，支持Excel复制粘贴」）
      return (
        editableFields().find((el) => {
          const placeholder = el.getAttribute('placeholder') ?? '';
          return /标题/.test(placeholder) || /逗号分隔|Excel/i.test(placeholder);
        }) ?? null
      );
    }

    /** 以原生 setter 写值并派发 input/change，确保 Vue 的 v-model 收到变更 */
    function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(field, value);
      else field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    /** 在筛选栏内找「搜索」按钮：优先与标题框同一行，避免点到页面其它搜索入口 */
    function findSearchButton(field: HTMLInputElement | HTMLTextAreaElement): HTMLElement | null {
      const isSearchButton = (el: HTMLElement): boolean => isVisible(el) && normalizeText(el.textContent ?? '') === '搜索';
      // 妙手筛选表单渲染为 .pro-query-form（内部为 form），搜索/重置按钮在同一个容器里
      const scope = filterScope(field);
      const buttons = Array.from(scope.querySelectorAll<HTMLElement>('button, [role="button"], a')).filter(isSearchButton);
      if (!buttons.length) return null;
      const fieldTop = field.getBoundingClientRect().top;
      const sameRow = buttons
        .map((el) => ({ el, distance: Math.abs(el.getBoundingClientRect().top - fieldTop) }))
        .filter((c) => c.distance < 200)
        .sort((a, b) => a.distance - b.distance)[0];
      if (sameRow) return sameRow.el;
      // 没找到筛选表单容器时不做跨区域猜测，宁可报告未找到
      return scope === document ? null : buttons[0]!;
    }

    /**
     * 读取下拉控件的展示文本（此处用于标题匹配模式：多标题匹配 / 单标题匹配）
     * 妙手用自研 jx-select，结构与 Element Plus 一致但类名前缀不同：
     * 展示文案在 .jx-select__placeholder / .jx-select__selected-item 内。
     */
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
      const trigger = select.firstElementChild as HTMLElement | null;
      return normalizeText(trigger?.textContent ?? select.textContent ?? '').slice(0, 40);
    }

    /**
     * 查找标题筛选框旁的「标题匹配模式」下拉
     * 妙手渲染为 .jx-select（自研组件），Element Plus 版本为 .el-select，两者都支持；
     * 先在同表单项内找，再逐层扩大范围，最后按「多/单标题匹配」展示文案反查控件。
     */
    function findTitleTypeSelect(field: HTMLInputElement | HTMLTextAreaElement): HTMLElement | null {
      // 1) 同表单项内（产品标题与匹配模式在同一 fieldGroup）
      const item = closestFormItem(field);
      if (item) {
        const roots = selectRoots(item, field);
        const hit = roots.find((el) => /标题匹配/.test(selectDisplayText(el)));
        if (hit) return hit;
        if (roots.length === 1) return roots[0]!;
      }
      // 2) 从输入框逐层向上，直到查询表单容器
      const scope = filterScope(field);
      for (let cur = field.parentElement, depth = 0; cur && depth < 10; cur = cur.parentElement, depth += 1) {
        const roots = selectRoots(cur, field);
        const hit = roots.find((el) => /标题匹配/.test(selectDisplayText(el)));
        if (hit) return hit;
        if (roots.length === 1 && cur === scope) return roots[0]!;
        if (cur === scope) break;
      }
      // 3) 按展示文案反查控件（控件结构未知时最稳的兜底）
      const leaf = findLeafByText(scope, /^(多|单)标题匹配$/);
      if (leaf) {
        return (
          leaf.closest<HTMLElement>('.jx-select, .el-select') ??
          leaf.closest<HTMLElement>('[class*="select"]') ??
          leaf.parentElement ??
          leaf
        );
      }
      return null;
    }

    /** 失败时导出少量结构信息，便于从管理台日志页定位真实 DOM */
    function modeDebugInfo(field: HTMLInputElement | HTMLTextAreaElement): Record<string, unknown> {
      const scope = filterScope(field);
      const item = closestFormItem(field);
      const texts = Array.from(scope.querySelectorAll<HTMLElement>('span, div'))
        .filter((el) => el.children.length === 0 && /标题匹配/.test(normalizeText(el.textContent ?? '')))
        .slice(0, 4)
        .map((el) => normalizeText(el.textContent ?? '').slice(0, 10));
      return {
        item: (typeof item?.className === 'string' ? item.className : '').slice(0, 40),
        selects: scope.querySelectorAll('.jx-select, .el-select').length,
        texts,
      };
    }

    /** 失败时导出下拉状态，便于从管理台日志页定位（是否展开、listbox 是否挂载、候选面板类名） */
    function dropdownDebugInfo(select: HTMLElement): Record<string, unknown> {
      const combo = select.querySelector<HTMLElement>('[role="combobox"], input');
      const listId = combo?.getAttribute('aria-controls') ?? '';
      const panels = Array.from(
        document.querySelectorAll<HTMLElement>('[role="listbox"], [class*="dropdown"], [class*="popper"]'),
      )
        .filter(isVisible)
        .slice(0, 4)
        .map((el) => (typeof el.className === 'string' ? el.className : el.tagName).slice(0, 50));
      return {
        expanded: combo?.getAttribute('aria-expanded'),
        list_id: listId.slice(0, 30),
        list_found: !!(listId && document.getElementById(listId)),
        panels,
      };
    }

    /** 等待已展开下拉里的「单标题匹配」选项（jx-select 与 Element Plus 弹层均挂在 body 上） */
    async function waitSingleTitleOption(control: HTMLElement, timeoutMs = 3_000): Promise<HTMLElement | null> {
      const input = control.querySelector<HTMLElement>('[role="combobox"], input');
      const listId = input?.getAttribute('aria-controls') ?? '';
      const isLeafText = (el: HTMLElement): boolean => el.children.length === 0 && isVisible(el);
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        // 优先按 aria-controls 指向的 listbox 精确查找（文案可能是「单标题匹配 xxx」，用前缀匹配）
        const list = listId ? document.getElementById(listId) : null;
        const listHit = list
          ? Array.from(list.querySelectorAll<HTMLElement>('li, [role="option"], div, span')).find(
              (el) => isLeafText(el) && normalizeText(el.textContent ?? '').startsWith('单标题匹配'),
            )
          : null;
        // 其次按常见下拉项类名（jx/el/自研 popper）
        const genericHit = Array.from(
          document.querySelectorAll<HTMLElement>(
            '.jx-select-dropdown__item, .el-select-dropdown__item, [role="option"], li, [class*="dropdown"] div, [class*="dropdown"] span, [class*="popper"] div, [class*="popper"] span',
          ),
        ).find((el) => isLeafText(el) && normalizeText(el.textContent ?? '') === '单标题匹配');
        const hit = listHit ?? genericHit;
        if (hit) {
          // 事件可能挂在外层选项行上，优先点击行本身
          return (
            hit.closest<HTMLElement>('[role="option"], li, .jx-select-dropdown__item, .el-select-dropdown__item') ?? hit
          );
        }
        await sleep(100);
      }
      return null;
    }

    /**
     * 把标题匹配模式切到「单标题匹配」
     * 页面默认是多标题匹配（服务端 titleType=multi），会把标题中的逗号当多关键词分隔，
     * 与「按整条标题搜索」的预期不符，因此填写前先切换并在切换生效后才继续。
     */
    async function ensureSingleTitleMode(
      field: HTMLInputElement | HTMLTextAreaElement,
    ): Promise<{ ok: boolean; reason?: MiaoshouCollectBoxFailReason; select?: HTMLElement }> {
      const select = findTitleTypeSelect(field);
      if (!select) {
        void dlog('miaoshou', '未找到标题匹配模式下拉', {
          ...modeDebugInfo(field),
          url: location.href.slice(0, 120),
        });
        return { ok: false, reason: 'TITLE_MODE_NOT_FOUND' };
      }
      if (/单标题/.test(selectDisplayText(select))) return { ok: true, select };

      // 点击触发器打开下拉：jx-select 的事件挂在 .jx-select__wrapper 上
      const target =
        select.querySelector<HTMLElement>('.jx-select__wrapper, .el-select__wrapper') ??
        (select.firstElementChild as HTMLElement | null) ??
        select;
      let option: HTMLElement | null = null;
      // 依次尝试：触发器点击 → 触发器鼠标序列 → 后缀箭头 / 控件根节点
      const attempts: HTMLElement[] = [target];
      const suffix = select.querySelector<HTMLElement>('.jx-select__suffix, .el-select__suffix');
      if (suffix && suffix !== target) attempts.push(suffix);
      if (select !== target) attempts.push(select);
      for (const el of attempts) {
        el.click();
        option = await waitSingleTitleOption(select, 1_500);
        if (option) break;
        // 部分自定义组件监听鼠标按下序列：补一次完整事件再试
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'] as const) {
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
        el.click();
        option = await waitSingleTitleOption(select, 1_500);
        if (option) break;
      }
      if (!option) {
        // 收起已展开的下拉，避免弹层残留遮挡后续操作
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        void dlog('miaoshou', '下拉中未找到「单标题匹配」选项', {
          current: selectDisplayText(select).slice(0, 20),
          ...modeDebugInfo(field),
          ...dropdownDebugInfo(select),
          url: location.href.slice(0, 120),
        });
        return { ok: false, reason: 'TITLE_MODE_NOT_FOUND' };
      }
      option.click();

      for (let i = 0; i < 25; i++) {
        await sleep(120);
        if (/单标题/.test(selectDisplayText(select))) return { ok: true, select };
      }
      void dlog('miaoshou', '点击「单标题匹配」后模式未生效', {
        ...modeDebugInfo(field),
        url: location.href.slice(0, 120),
      });
      return { ok: false, reason: 'TITLE_MODE_NOT_SWITCHED' };
    }

    /** 轮询等待标题筛选框；未登录（登录页/密码框）时立即放弃，不空等 */
    async function waitTitleInput(): Promise<HTMLInputElement | HTMLTextAreaElement | null> {
      const start = Date.now();
      let field = findTitleInput();
      while (!field && !looksLoggedOut() && Date.now() - start < WAIT_INPUT_MS) {
        await sleep(400);
        field = findTitleInput();
      }
      return field;
    }

    /**
     * 填入产品标题并点击搜索
     * @param rawTitle 商品标题
     */
    async function fillTitleAndSearch(
      rawTitle: string,
    ): Promise<{ searched: boolean; reason?: MiaoshouCollectBoxFailReason }> {
      const title = rawTitle?.trim();
      if (!title) throw new Error('缺少商品标题');
      void dlog('miaoshou', '收到标题搜索请求', {
        url: location.href.slice(0, 160),
        logged_out: looksLoggedOut(),
      });
      let field = await waitTitleInput();
      if (!field) {
        const reason: MiaoshouCollectBoxFailReason = looksLoggedOut() ? 'NOT_LOGGED_IN' : 'INPUT_NOT_FOUND';
        void dlog('miaoshou', '未找到产品标题筛选框', { reason, url: location.href.slice(0, 160) });
        return { searched: false, reason };
      }

      // 先切到「单标题匹配」，否则标题里的逗号会被妙手当多关键词分隔
      const mode = await ensureSingleTitleMode(field);
      if (!mode.ok) return { searched: false, reason: mode.reason };
      await sleep(200);
      // 模式切换可能触发筛选表单重渲染，重新定位输入框再写值
      field = findTitleInput() ?? field;

      setFieldValue(field, title);
      field.focus();
      await sleep(150);
      const button = findSearchButton(field);
      if (!button) {
        void dlog('miaoshou', '已填入标题但未找到搜索按钮', {
          placeholder: field.getAttribute('placeholder')?.slice(0, 40),
          url: location.href.slice(0, 160),
        });
        return { searched: false, reason: 'SEARCH_BUTTON_NOT_FOUND' };
      }
      button.click();
      void dlog('miaoshou', '采集箱已填入标题并点击搜索', {
        title: title.slice(0, 60),
        mode: mode.select ? selectDisplayText(mode.select).slice(0, 20) : '',
        placeholder: field.getAttribute('placeholder')?.slice(0, 40),
        button: normalizeText(button.textContent ?? ''),
      });
      return { searched: true };
    }
  },
});