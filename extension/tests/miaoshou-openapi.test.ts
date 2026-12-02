import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { MiaoshouOpenApiConfig } from '@/shared/types/opportunity';
import { buildMiaoshouSign, buildMiaoshouSignContent } from '@/modules/miaoshou/openapi-sign';
import {
  fetchCategoryNodes,
  fetchSupportShops,
  openApiReady,
  type FetchResponseLike,
} from '@/modules/miaoshou/opportunity-api';

const CONFIG: MiaoshouOpenApiConfig = {
  app_key: 'ak_test',
  app_secret: 'as_secret',
  base_url: 'https://openapi-erp.91miaoshou.com',
  site: 'MX',
  timeout_ms: 5_000,
};

/** 构造一个最小响应 */
function resp(json: unknown, status = 200): FetchResponseLike {
  return { ok: status < 400, status, json: async () => json };
}

describe('妙手开放平台签名', () => {
  it('与 HmacSHA256 官方拼接规则一致', async () => {
    const input = {
      path: '/open/v1/product/shop/shop/get_shop_list',
      timestamp: '1700000000',
      appKey: 'ak_test',
      appSecret: 'as_secret',
      bodyJson: '{"platform":"tiktok","site":"MX"}',
    };
    const expected = createHmac('sha256', input.appSecret)
      .update(buildMiaoshouSignContent(input))
      .digest('hex');
    await expect(buildMiaoshouSign(input)).resolves.toBe(expected);
  });
});

describe('妙手店铺列表：OpenAPI 优先、页面桥兜底', () => {
  it('配置 AppKey 时走 OpenAPI，并映射/过滤店铺', async () => {
    const openApiUrls: string[] = [];
    const openApiFetchImpl = vi.fn(async (url: string) => {
      openApiUrls.push(url);
      return resp({
        result: 'success',
        code: 'success',
        data: {
          shopList: [
            {
              shopId: 101,
              site: 'MX',
              siteName: '墨西哥',
              platformShopName: 'Hogalia',
              shopNick: 'hogalia-alias',
              status: 'NORMAL',
              gmtExpire: '2099-01-01 00:00:00',
            },
            { shopId: 102, site: 'MX', platformShopName: 'Expired', status: 'EXPIRED' },
          ],
        },
      });
    });
    const bridge = vi.fn(async () => resp({ result: 'success', data: {} }));

    const shops = await fetchSupportShops({
      openApi: CONFIG,
      openApiFetchImpl,
      fetchImpl: bridge,
    });

    expect(openApiReady({ openApi: CONFIG })).toBe(true);
    expect(openApiUrls).toEqual([
      'https://openapi-erp.91miaoshou.com/open/v1/product/shop/shop/get_shop_list',
    ]);
    expect(shops).toEqual([
      { shopId: 101, shopName: 'Hogalia', site: 'MX', siteName: '墨西哥' },
    ]);
    expect(bridge).not.toHaveBeenCalled();
  });

  it('OpenAPI 失败时回落到页面桥', async () => {
    const openApiFetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    const bridge = vi.fn(async () =>
      resp({
        result: 'success',
        data: {
          supportSubmitShopList: [
            { shopId: 201, shopName: 'Casalumi', site: 'MX', siteName: '墨西哥' },
          ],
        },
      }),
    );

    const shops = await fetchSupportShops({
      openApi: CONFIG,
      openApiFetchImpl,
      fetchImpl: bridge,
    });

    expect(bridge).toHaveBeenCalledTimes(1);
    expect(shops).toEqual([
      { shopId: 201, shopName: 'Casalumi', site: 'MX', siteName: '墨西哥' },
    ]);
  });

  it('未配置 AppKey 时直接走页面桥', async () => {
    const bridge = vi.fn(async () =>
      resp({
        result: 'success',
        data: {
          supportSubmitShopList: [
            { shopId: 301, shopName: 'Bridge Only', site: 'MX', siteName: 'MX' },
          ],
        },
      }),
    );
    const shops = await fetchSupportShops({
      openApi: { ...CONFIG, app_key: '', app_secret: '' },
      fetchImpl: bridge,
    });
    expect(bridge).toHaveBeenCalledTimes(1);
    expect(shops[0].shopId).toBe(301);
  });

  it('没有页面桥时把 OpenAPI 错误抛给调用方', async () => {
    const openApiFetchImpl = vi.fn(async () =>
      resp({ result: 'fail', code: 'signInvalid', message: '签名验证不通过' }),
    );
    await expect(
      fetchSupportShops({ openApi: CONFIG, openApiFetchImpl }),
    ).rejects.toThrow('签名验证不通过');
  });
});

describe('妙手类目树：OpenAPI 解析', () => {  it('解析 cateTree 对象树并扁平化', async () => {
    const openApiFetchImpl = vi.fn(async () =>
      resp({
        result: 'success',
        code: 'success',
        data: {
          cateTree: {
            '1': {
              cid: 1,
              name: 'Home Supplies',
              nameChinese: '家居用品',
              children: {
                '2': { cid: 2, name: 'Festival Decor', nameChinese: '节日装饰' },
              },
            },
          },
        },
      }),
    );

    const nodes = await fetchCategoryNodes('MX', {
      openApi: CONFIG,
      openApiFetchImpl,
    });

    expect(nodes.map((n) => n.cid)).toEqual(['1', '2']);
    expect(nodes[1].path).toEqual(['家居用品', '节日装饰']);
  });
});
