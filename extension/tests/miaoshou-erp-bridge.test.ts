import { describe, expect, it, vi } from 'vitest';
import {
  assertErpPath,
  createErpFetch,
  isErpLoginRedirect,
  toFetchResponse,
} from '@/modules/miaoshou/erp-bridge';

describe('assertErpPath', () => {
  it('仅放行页面同源 /api/ 相对路径', () => {
    expect(() => assertErpPath('/api/platform/tiktok/item/opportunity/searchOpportunityList')).not.toThrow();
    expect(() => assertErpPath('https://erp.91miaoshou.com/api/x')).toThrow();
    expect(() => assertErpPath('//evil.example.com/api/x')).toThrow();
    expect(() => assertErpPath('/platform/x')).toThrow();
    expect(() => assertErpPath('/api/x\r\nCookie: a')).toThrow();
  });
});

describe('isErpLoginRedirect', () => {
  it('识别 401/403 与登录页重定向', () => {
    expect(isErpLoginRedirect({ status: 401, ok: false, text: '', url: '' })).toBe(true);
    expect(isErpLoginRedirect({ status: 403, ok: false, text: '', url: '' })).toBe(true);
    expect(
      isErpLoginRedirect({
        status: 200,
        ok: true,
        text: '<html>',
        url: 'https://erp.91miaoshou.com/login?redirect=/tiktok',
      }),
    ).toBe(true);
    expect(
      isErpLoginRedirect({
        status: 200,
        ok: true,
        text: '{}',
        url: 'https://erp.91miaoshou.com/api/x',
      }),
    ).toBe(false);
  });
});

describe('toFetchResponse', () => {
  it('登录失效合成为 50001 信封，交给 miaoshouApi 统一抛 AUTH_EXPIRED', async () => {
    const res = toFetchResponse({
      status: 302,
      ok: false,
      text: '<html>login</html>',
      url: 'https://erp.91miaoshou.com/login',
    });
    await expect(res.json()).resolves.toMatchObject({ result: 'fail', code: '50001' });
  });

  it('正常响应保留原文供 JSON 解析', async () => {
    const res = toFetchResponse({
      status: 200,
      ok: true,
      text: '{"result":"success","data":{"total":1}}',
      url: 'https://erp.91miaoshou.com/api/x',
    });
    expect(res.ok).toBe(true);
    await expect(res.json()).resolves.toEqual({ result: 'success', data: { total: 1 } });
  });
});

describe('createErpFetch', () => {
  it('转发路径/方法/请求体，并解析返回 JSON', async () => {
    const send = vi.fn(async () => ({
      status: 200,
      ok: true,
      text: '{"result":"success","data":{"ok":true}}',
      url: 'https://erp.91miaoshou.com/api/x',
    }));
    const fetchImpl = createErpFetch(send);
    const res = await fetchImpl('/api/platform/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
    });
    expect(send).toHaveBeenCalledWith({
      path: '/api/platform/x',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
      timeoutMs: 20_000,
    });
    await expect(res.json()).resolves.toEqual({ result: 'success', data: { ok: true } });
  });

  it('拒绝非 /api/ 路径，避免变成任意 URL 代理', async () => {
    const send = vi.fn();
    const fetchImpl = createErpFetch(send);
    await expect(fetchImpl('https://evil.example.com/x', {})).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
