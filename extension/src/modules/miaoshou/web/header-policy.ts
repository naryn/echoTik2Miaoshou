/**
 * 写入请求头策略
 *
 * 读取接口实测只需 `content-type`（200），因此默认策略是 `none`：
 * 任何请求都不附加前端追踪头。写入接口若被强校验，可在设置页切到 `replay`：
 * 复刻录制到的 `x-referer / x-timestamp / x-front-version / bx-v / x-app-hippo`。
 *
 * 注意：`x-app-hippo` 的生成算法未知，replay 只是占位值；仍失败即抛
 * VERIFICATION_REQUIRED 交给人工，不尝试绕过风控。
 */

/** 写入拦截策略 */
export type HeaderPolicyMode = 'none' | 'replay';

/**
 * 录制到的前端构建号；仓库内没有真实录制值，留空表示不发送该头。
 * 真实提报若在 replay 下仍被拒，按浏览器 DevTools 录制值补齐。
 */
export const MIAOSHOU_FRONT_VERSION = '';

/** 录制到的 `bx-v` 常量；留空表示不发送该头 */
export const MIAOSHOU_BX_V = '';

/** 妙手 ERP 默认来源页 */
export const MIAOSHOU_REFERER = 'https://erp.91miaoshou.com/';

/** HeaderPolicy 可注入依赖 */
export interface HeaderPolicyOptions {
  mode?: HeaderPolicyMode;
  /** `x-referer`；默认妙手 ERP 首页 */
  referer?: string;
  /** `x-front-version` */
  frontVersion?: string;
  /** `bx-v` */
  bxV?: string;
  now?: () => number;
  /** 生成 32 位 hex（默认随机；单测可注入固定值） */
  randomHex?: () => string;
}

/** 生成 32 位 hex（`x-app-hippo` 占位） */
export function randomHex32(random: () => number = Math.random): string {
  let out = '';
  for (let i = 0; i < 32; i += 1) {
    out += Math.floor(random() * 16).toString(16);
  }
  return out;
}

/**
 * 按请求类型产出附加头
 */
export class HeaderPolicy {
  readonly mode: HeaderPolicyMode;
  private readonly referer: string;
  private readonly frontVersion: string;
  private readonly bxV: string;
  private readonly now: () => number;
  private readonly randomHex: () => string;

  constructor(options: HeaderPolicyOptions = {}) {
    this.mode = options.mode ?? 'none';
    this.referer = options.referer ?? MIAOSHOU_REFERER;
    this.frontVersion = options.frontVersion ?? MIAOSHOU_FRONT_VERSION;
    this.bxV = options.bxV ?? MIAOSHOU_BX_V;
    this.now = options.now ?? (() => Date.now());
    this.randomHex = options.randomHex ?? (() => randomHex32());
  }

  /**
   * 请求应附加的业务头
   * @param kind 读取 / 写入
   */
  headers(kind: 'read' | 'write'): Record<string, string> {
    if (kind === 'read' || this.mode === 'none') return {};
    const headers: Record<string, string> = {
      'x-referer': this.referer,
      'x-timestamp': String(Math.floor(this.now() / 1000)),
      'x-app-hippo': this.randomHex(),
    };
    if (this.frontVersion) headers['x-front-version'] = this.frontVersion;
    if (this.bxV) headers['bx-v'] = this.bxV;
    return headers;
  }
}
