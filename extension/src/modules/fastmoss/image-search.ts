/**
 * FastMoss 搜图纯逻辑：图片格式嗅探、上传前校验、结果页 URL 判定。
 * 实测 FastMoss 图搜仅接受 JPG/JPEG/PNG/BMP/WEBP，最大 10MB；
 * 上传走页面隐藏 input[type=file]，由站点自身完成 COS 直传，扩展不碰凭证。
 */

/** FastMoss 商品搜索页（图搜入口所在页） */
export const IMAGE_SEARCH_PAGE_URL = 'https://www.fastmoss.com/zh/e-commerce/search';

/** 角标搜图入口：预置跨境店筛选（seller_type=2）；图搜会继承 URL 上的现有筛选参数 */
export const IMAGE_SEARCH_ENTRY_URL = `${IMAGE_SEARCH_PAGE_URL}?seller_type=2`;

/**
 * 判断 URL 是否已带跨境店筛选（seller_type=2）
 * @param url 页面 URL
 */
export function hasCrossBorderFilter(url: string): boolean {
  try {
    return new URL(url).searchParams.get('seller_type') === '2';
  } catch {
    return false;
  }
}

/** FastMoss 图搜上传大小上限（站点提示最大 10M） */
export const IMAGE_SEARCH_MAX_BYTES = 10 * 1024 * 1024;

/** FastMoss 图搜支持的图片类型 */
export type ImageSearchMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/bmp';

/**
 * 按魔数嗅探图片类型；不依赖下载响应的 Content-Type（CDN 常返回错误类型）。
 * @param bytes 图片字节
 * @returns 支持的 mime，未知/不支持格式返回 null
 */
export function sniffImageSearchMime(bytes: Uint8Array): ImageSearchMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

/**
 * 上传前校验字节：非空、不超限、格式受支持。
 * @param bytes 图片字节
 * @returns 嗅探出的 mime
 * @throws Error 中文错误信息，直接用于角标 toast
 */
export function validateImageSearchBytes(bytes: Uint8Array): ImageSearchMime {
  if (!bytes.length) throw new Error('图片内容为空');
  if (bytes.length > IMAGE_SEARCH_MAX_BYTES) {
    throw new Error(`图片超过 ${IMAGE_SEARCH_MAX_BYTES / (1024 * 1024)}MB，FastMoss 无法上传`);
  }
  const mime = sniffImageSearchMime(bytes);
  if (!mime) throw new Error('图片格式不支持，FastMoss 仅接受 JPG、JPEG、PNG、BMP、WEBP');
  return mime;
}

/**
 * 生成注入上传控件用的文件名（扩展名需与真实格式一致，站点按名称校验格式）
 * @param mime 嗅探出的 mime
 */
export function imageSearchFileName(mime: ImageSearchMime): string {
  const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
  return `tk-image-search.${ext}`;
}

/**
 * 判断 URL 是否为图搜结果页（搜索后 query 携带 img_search_img_url）。
 * 注意：该参数仅在图搜面板激活的会话内有效，不能用于新标签直达。
 * @param url 页面 URL
 */
export function isImageSearchResultsUrl(url: string): boolean {
  try {
    return new URL(url).searchParams.has('img_search_img_url');
  } catch {
    return false;
  }
}

/**
 * 判断图搜结果是否已渲染：URL 参数在点击搜索后立即写入，但结果经 RSC 异步返回，
 * 只有正文出现「图搜结果」标签才代表列表渲染完成。
 * @param bodyText 页面正文文本
 */
export function isImageSearchResultsReady(bodyText: string): boolean {
  return bodyText.includes('图搜结果');
}