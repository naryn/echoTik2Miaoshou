/**
 * 图片生成通用接口规范测试：尺寸映射、必填校验、统一请求构造、响应兼容解析、网关回落。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchImageReference,
  generateImage,
  sizeForAspect,
} from '@/modules/image-gen/providers';
import { parseImageResponse } from '@/modules/image-gen/protocol';
import { DEFAULT_IMAGE_GEN_CONFIG, type ImageGenConfig } from '@/shared/types/image-gen';

/** 测试用网关配置 */
function config(patch: Partial<ImageGenConfig> = {}): ImageGenConfig {
  return {
    ...DEFAULT_IMAGE_GEN_CONFIG,
    api_mode: 'sub2api',
    base_url: 'http://127.0.0.1:8090/v1',
    api_key: 'sk-test',
    model: 'gpt-image-1',
    ...patch,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('画面比例映射', () => {
  it('统一映射到三档 size，避免渠道不支持的尺寸', () => {
    expect(sizeForAspect('1:1')).toBe('1024x1024');
    expect(sizeForAspect('3:4')).toBe('1024x1536');
    expect(sizeForAspect('9:16')).toBe('1024x1536');
    expect(sizeForAspect('4:3')).toBe('1536x1024');
    expect(sizeForAspect('16:9')).toBe('1536x1024');
  });
});

describe('生成入参校验', () => {
  it('缺少 Key 时直接报错，不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      generateImage(config({ api_key: '' }), { prompt: 'a', aspectRatio: '1:1', references: [] }),
    ).rejects.toThrow('未配置图片生成 API Key');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('统一网关：文生图', () => {
  it('按规范 POST /images/generations 并解析 b64_json', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ b64_json: 'CCC' }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const output = await generateImage(config(), {
      prompt: '主图',
      aspectRatio: '3:4',
      references: [],
    });
    expect(output.base64).toBe('CCC');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8090/v1/images/generations');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'gpt-image-1',
      prompt: '主图',
      n: 1,
      size: '1024x1536',
      response_format: 'b64_json',
    });
  });

  it('网关以 url 返回时自动下载成 base64', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        String(input).includes('/images/generations')
          ? new Response(JSON.stringify({ data: [{ url: 'https://cdn.test/a.png' }] }), {
              status: 200,
            })
          : new Response(new Uint8Array([1, 2, 3]), {
              status: 200,
              headers: { 'content-type': 'image/webp' },
            }),
      ),
    );
    const output = await generateImage(config(), {
      prompt: 'x',
      aspectRatio: '1:1',
      references: [],
    });
    expect(output.mime).toBe('image/webp');
    expect(output.base64).toBe(btoa(String.fromCharCode(1, 2, 3)));
  });
});

describe('统一网关：图生图', () => {
  it('有参考图时走 /images/edits，404 时回落到 generations', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'DDD' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const output = await generateImage(config(), {
      prompt: '重画',
      aspectRatio: '1:1',
      references: [{ mime: 'image/jpeg', base64: btoa('ref') }],
    });
    expect(output.base64).toBe('DDD');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe('http://127.0.0.1:8090/v1/images/edits');
    expect(calls[1][0]).toBe('http://127.0.0.1:8090/v1/images/generations');
  });
});

describe('Flow 网页桥接', () => {
  const flowConfig = (): ImageGenConfig =>
    config({
      api_mode: 'flow-web',
      base_url: 'http://127.0.0.1:8001/api/v1/',
      api_key: 'flow-token',
      flow_project_url: '',
    });

  it('按桥接规范 POST /flow/image，用 X-Flow-Token 鉴权并取 data.image_base64', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { image_base64: 'FFF', mime: 'image/png' } }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const output = await generateImage(flowConfig(), {
      prompt: '换纯白背景',
      aspectRatio: '1:1',
      references: [{ mime: 'image/jpeg', base64: 'REF' }],
    });
    expect(output).toEqual({ mime: 'image/png', base64: 'FFF' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8001/api/v1/flow/image');
    expect((init.headers as Record<string, string>)['X-Flow-Token']).toBe('flow-token');
    expect(JSON.parse(String(init.body))).toEqual({
      prompt: '换纯白背景',
      reference_base64: 'REF',
      project_url: '',
    });
  });

  it('没有参考图时直接报错：Flow 通道只做图生图', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      generateImage(flowConfig(), { prompt: 'x', aspectRatio: '1:1', references: [] }),
    ).rejects.toThrow('Flow 通道需要原图作为参考图');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('响应兼容解析', () => {  it('兼容 data / images / output 三种包装', () => {
    expect(parseImageResponse({ data: [{ b64_json: 'AAA' }] }).base64).toBe('AAA');
    expect(parseImageResponse({ images: [{ base64: 'BBB' }] }).base64).toBe('BBB');
    expect(parseImageResponse({ output: [{ image_url: 'https://x/y.png' }] }).url).toBe(
      'https://x/y.png',
    );
    expect(parseImageResponse({ output: ['https://x/z.png'] }).url).toBe('https://x/z.png');
    expect(parseImageResponse({})).toEqual({});
  });
});

describe('参考图读取', () => {
  it('超过 8MB 时报错，避免把大图塞进请求', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(9 * 1024 * 1024), { status: 200 })),
    );
    await expect(fetchImageReference('https://example.com/a.jpg')).rejects.toThrow('8MB');
  });
});
