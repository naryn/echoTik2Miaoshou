/**
 * FastMoss 搜图纯逻辑单测：格式嗅探 / 字节校验 / 文件名 / 结果页 URL 判定
 */
import { describe, expect, it } from 'vitest';
import {
  IMAGE_SEARCH_ENTRY_URL,
  IMAGE_SEARCH_MAX_BYTES,
  IMAGE_SEARCH_PAGE_URL,
  hasCrossBorderFilter,
  imageSearchFileName,
  isImageSearchResultsReady,
  isImageSearchResultsUrl,
  sniffImageSearchMime,
  validateImageSearchBytes,
} from '@/modules/fastmoss/image-search';

/** 构造带指定魔数的字节数组 */
function bytesWithMagic(magic: number[], total = 64): Uint8Array {
  const bytes = new Uint8Array(total);
  bytes.set(magic);
  return bytes;
}

describe('sniffImageSearchMime 格式嗅探', () => {
  it('识别 JPEG 魔数 FF D8 FF', () => {
    expect(sniffImageSearchMime(bytesWithMagic([0xff, 0xd8, 0xff]))).toBe('image/jpeg');
  });

  it('识别 PNG 八字节魔数', () => {
    expect(sniffImageSearchMime(bytesWithMagic([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
  });

  it('识别 WEBP（RIFF....WEBP）', () => {
    const bytes = bytesWithMagic([0x52, 0x49, 0x46, 0x46]);
    bytes.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(sniffImageSearchMime(bytes)).toBe('image/webp');
  });

  it('识别 BMP（BM）', () => {
    expect(sniffImageSearchMime(bytesWithMagic([0x42, 0x4d]))).toBe('image/bmp');
  });

  it('GIF 不在 FastMoss 支持列表，返回 null', () => {
    expect(sniffImageSearchMime(bytesWithMagic([0x47, 0x49, 0x46, 0x38]))).toBeNull();
  });

  it('RIFF 但非 WEBP 返回 null', () => {
    const bytes = bytesWithMagic([0x52, 0x49, 0x46, 0x46]);
    bytes.set([0x41, 0x56, 0x49, 0x20], 8);
    expect(sniffImageSearchMime(bytes)).toBeNull();
  });

  it('字节过短或未知内容返回 null', () => {
    expect(sniffImageSearchMime(new Uint8Array([0xff]))).toBeNull();
    expect(sniffImageSearchMime(new Uint8Array(0))).toBeNull();
    expect(sniffImageSearchMime(bytesWithMagic([0x00, 0x01, 0x02, 0x03]))).toBeNull();
  });
});

describe('validateImageSearchBytes 上传前校验', () => {
  it('空字节抛出「图片内容为空」', () => {
    expect(() => validateImageSearchBytes(new Uint8Array(0))).toThrow('图片内容为空');
  });

  it('超过 10MB 抛出大小限制错误', () => {
    const bytes = new Uint8Array(IMAGE_SEARCH_MAX_BYTES + 1);
    bytes.set([0xff, 0xd8, 0xff]);
    expect(() => validateImageSearchBytes(bytes)).toThrow('10MB');
  });

  it('不支持的格式抛出格式错误并列出支持列表', () => {
    const gif = bytesWithMagic([0x47, 0x49, 0x46, 0x38]);
    expect(() => validateImageSearchBytes(gif)).toThrow('JPG');
  });

  it('合法 JPEG 返回嗅探出的 mime', () => {
    expect(validateImageSearchBytes(bytesWithMagic([0xff, 0xd8, 0xff]))).toBe('image/jpeg');
  });
});

describe('imageSearchFileName 上传文件名', () => {
  it('按 mime 生成对应扩展名', () => {
    expect(imageSearchFileName('image/jpeg')).toMatch(/\.jpg$/);
    expect(imageSearchFileName('image/png')).toMatch(/\.png$/);
    expect(imageSearchFileName('image/webp')).toMatch(/\.webp$/);
    expect(imageSearchFileName('image/bmp')).toMatch(/\.bmp$/);
  });
});

describe('isImageSearchResultsUrl 结果页判定', () => {
  it('带 img_search_img_url 参数的搜索页 URL 判定为结果页', () => {
    const url = `${IMAGE_SEARCH_PAGE_URL}?page=1&img_search_img_url=${encodeURIComponent('https://yolo-1312582092.cos.accelerate.myqcloud.com/img_search/a.jpg')}&order=`;
    expect(isImageSearchResultsUrl(url)).toBe(true);
  });

  it('普通搜索页 URL 不是结果页', () => {
    expect(isImageSearchResultsUrl(`${IMAGE_SEARCH_PAGE_URL}?page=1`)).toBe(false);
    expect(isImageSearchResultsUrl(IMAGE_SEARCH_PAGE_URL)).toBe(false);
  });

  it('非法 URL 返回 false 而不抛错', () => {
    expect(isImageSearchResultsUrl('not a url')).toBe(false);
    expect(isImageSearchResultsUrl('')).toBe(false);
  });
});

describe('isImageSearchResultsReady 结果渲染判定', () => {
  it('正文出现「图搜结果」判定渲染完成', () => {
    expect(isImageSearchResultsReady('TikTok 墨西哥 商品搜索 图搜结果： 数据导出')).toBe(true);
  });

  it('正文未出现「图搜结果」时仍在加载，判定未完成', () => {
    expect(isImageSearchResultsReady('TikTok 墨西哥 商品搜索 数据导出')).toBe(false);
    expect(isImageSearchResultsReady('商品搜索')).toBe(false);
  });
});

describe('跨境店筛选', () => {
  it('入口 URL 携带 seller_type=2（跨境店）', () => {
    const u = new URL(IMAGE_SEARCH_ENTRY_URL);
    expect(u.pathname).toBe(new URL(IMAGE_SEARCH_PAGE_URL).pathname);
    expect(u.searchParams.get('seller_type')).toBe('2');
  });

  it('hasCrossBorderFilter 识别 URL 上的跨境店筛选', () => {
    expect(hasCrossBorderFilter(IMAGE_SEARCH_ENTRY_URL)).toBe(true);
    expect(hasCrossBorderFilter(`${IMAGE_SEARCH_PAGE_URL}?seller_type=2&page=1`)).toBe(true);
    expect(hasCrossBorderFilter(`${IMAGE_SEARCH_PAGE_URL}?page=1`)).toBe(false);
    expect(hasCrossBorderFilter(`${IMAGE_SEARCH_PAGE_URL}?seller_type=1`)).toBe(false);
    expect(hasCrossBorderFilter('not a url')).toBe(false);
  });
});