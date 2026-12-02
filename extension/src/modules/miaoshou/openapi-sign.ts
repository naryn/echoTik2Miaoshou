/**
 * 妙手开放平台签名（HmacSHA256 → 小写 hex）
 *
 * 官方规则：
 *   sign = lower_hex(HmacSHA256(appSecret,
 *     appSecret + path + timestamp + appKey + bodyJson + appSecret))
 * - path 只传接口路径（/open/v1/...），不带域名和 query
 * - timestamp 为秒级 Unix 时间戳
 * - bodyJson 必须与实际发送的 body 完全一致；无 body 传空字符串
 */

/** 签名入参 */
export interface MiaoshouSignInput {
  /** 接口路径（/open/v1/...） */
  path: string;
  /** 秒级时间戳字符串 */
  timestamp: string;
  /** 应用 AppKey */
  appKey: string;
  /** 应用 AppSecret */
  appSecret: string;
  /** 实际发送的 JSON 字符串（无 body 传空串） */
  bodyJson: string;
}

/**
 * 拼接待签名串（便于单测逐段核对）
 * @param input 签名入参
 */
export function buildMiaoshouSignContent(input: MiaoshouSignInput): string {
  return `${input.appSecret}${input.path}${input.timestamp}${input.appKey}${input.bodyJson}${input.appSecret}`;
}

/**
 * HmacSHA256 → 小写 hex
 * @param secret 密钥
 * @param message 待签名内容
 */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const bytes = new Uint8Array(signature);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * 计算妙手开放平台签名
 * @param input 签名入参
 */
export async function buildMiaoshouSign(input: MiaoshouSignInput): Promise<string> {
  return hmacSha256Hex(input.appSecret, buildMiaoshouSignContent(input));
}
