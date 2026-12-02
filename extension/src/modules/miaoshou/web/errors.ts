/**
 * 妙手 Web 客户端错误模型
 *
 * 只有这几种错误码会被上层用于「停轮 / 重试 / 对账」分流，
 * 其它异常一律包成 `HTTP_ERROR`，避免把未知错误当成可重试。
 */

/** 错误码 */
export type WebErrorCode =
  | 'AUTH_EXPIRED'
  | 'ENVELOPE_FAIL'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'BAD_JSON'
  | 'VERIFICATION_REQUIRED'
  | 'HTTP_ERROR'
  | 'ABORTED';

/** 妙手 Web 客户端错误 */
export class WebError extends Error {
  readonly code: WebErrorCode;
  readonly status?: number;
  readonly reason?: string;

  constructor(
    code: WebErrorCode,
    message: string,
    options: { status?: number; reason?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WebError';
    this.code = code;
    this.status = options.status;
    this.reason = options.reason;
  }

  /** 读取接口可重试的错误（提交永不重试） */
  get retriable(): boolean {
    return this.code === 'NETWORK' || this.code === 'TIMEOUT';
  }
}

/** 风控 / 人机验证文案（命中即整轮停止，不尝试绕过） */
const VERIFICATION_PATTERN =
  /(验证码|人机验证|滑块验证|安全验证|请完成验证|captcha|verify[-_ ]?human|access restricted|访问受限)/i;

/** 是否是人机验证 / 风控页 */
export function detectVerification(text: string): boolean {
  return VERIFICATION_PATTERN.test(text ?? '');
}

/** 是否为登录重定向地址 */
export function isLoginUrl(url: string): boolean {
  return /\/login\b|\/signin\b|\/passport\b/i.test(url ?? '');
}

/**
 * HTTP 状态码分类（不依赖响应体能否解析成 JSON）
 * @param status HTTP 状态
 * @param text 响应原文
 */
export function classifyHttpStatus(status: number, text: string): WebErrorCode | null {
  if (status === 401 || status === 403) return 'AUTH_EXPIRED';
  if (status === 429) return 'RATE_LIMITED';
  if (detectVerification(text)) return 'VERIFICATION_REQUIRED';
  if (status >= 500) return 'NETWORK';
  if (status >= 400) return 'HTTP_ERROR';
  return null;
}

/** 把任意异常归一化为 WebError */
export function toWebError(error: unknown): WebError {
  if (error instanceof WebError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new WebError('NETWORK', message || '网络请求失败', { cause: error });
}

/** 取错误码（非 WebError 返回 null） */
export function errorCodeOf(error: unknown): WebErrorCode | null {
  return error instanceof WebError ? error.code : null;
}

/** 是否登录失效（整轮停止） */
export function isAuthError(error: unknown): boolean {
  return errorCodeOf(error) === 'AUTH_EXPIRED';
}

/** 是否被限流 */
export function isRateLimited(error: unknown): boolean {
  return errorCodeOf(error) === 'RATE_LIMITED';
}

/** 是否需要人工完成验证 */
export function isVerificationRequired(error: unknown): boolean {
  return errorCodeOf(error) === 'VERIFICATION_REQUIRED';
}
