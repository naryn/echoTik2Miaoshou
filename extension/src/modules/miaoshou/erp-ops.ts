/**
 * 妙手 ERP 业务操作分发表：管理台通过 `miaoshou.erp` 消息调用，background 执行。
 *
 * 商机/提报/状态计数统一走 `MiaoshouWebClient`（限速、重试、审计、提交不重试）；
 * 商品库整店同步仍用页面桥批量拉取；本地商品库读写通过依赖注入，便于单测。
 */
import type {
  OpportunityBrief,
  OpportunityItem,
  ShopProduct,
  ShopSyncState,
  SubmissionRecord,
} from '@/shared/types/opportunity';
import {
  type ApiDeps,
  type MiaoshouShop,
  type OpportunityRow,
  type SubmitResult,
} from './opportunity-api';
import { fetchShopProducts, shouldResync } from './shop-products';
import type { MiaoshouWebClient } from './web/client';
import type { SubmissionClaims } from './web/rate-limit';

/** 商品库统计 */
export interface ShopProductStats {
  total: number;
  onsale: number;
  deleted: number;
  synced_at: number | null;
}

/** 同步结果 */
export interface ShopProductSyncResult {
  total: number;
  onsale: number;
  deleted: number;
  /** 状态计数未变化且未超过 6 小时，跳过同步 */
  skipped: boolean;
}

/** op → 入参/出参映射 */
export interface ErpOpMap {
  shops: { params: void; result: MiaoshouShop[] };
  opportunities: {
    params: {
      shopIds: number[];
      pageSize?: number;
      /** 商机类型；不传表示不限类型（关键词 + 商品） */
      types?: Array<'PRODUCT' | 'KEYWORD'>;
    };
    result: OpportunityRow[];
  };
  opportunityDetail: { params: { opportunityId: string; shopId: number }; result: OpportunityBrief };
  opportunityItems: {
    params: { platformOpportunityId: string; site: string; shopIds: number[] };
    result: OpportunityItem[];
  };
  submit: {
    params: { platformOpportunityId: string; platformItemId: string; shopId: number };
    result: SubmitResult;
  };
  submissionRecords: {
    params: { shopIds: number[]; sinceDays?: number };
    result: SubmissionRecord[];
  };
  itemStatusCounts: { params: { shopId: number }; result: Record<string, number> };
  syncShopProducts: {
    params: { shopId: number; site: string; force?: boolean };
    result: ShopProductSyncResult;
  };
  shopProductStats: { params: { shopId: number }; result: ShopProductStats };
}

/** 操作类型 */
export type ErpOp = keyof ErpOpMap;
/** 指定操作的入参 */
export type ErpOpParams<K extends ErpOp> = ErpOpMap[K]['params'];
/** 指定操作的出参 */
export type ErpOpResult<K extends ErpOp> = ErpOpMap[K]['result'];

/** 执行依赖 */
export interface ErpOpsDeps {
  /** 妙手内部接口客户端（商机遍历 / 提报 / 商品状态计数） */
  client: MiaoshouWebClient;
  /** 整店商品同步使用的页面桥请求（批量分页，不参与商机限速） */
  productFetchDeps?: ApiDeps;
  /** 跨标签页提交互斥（未注入时不互斥） */
  claims?: SubmissionClaims;
  /** 读取店铺商品同步状态 */
  readSyncState(shopId: number): Promise<ShopSyncState | null>;
  /** 整店替换本地商品库 */
  replaceProducts(
    shopId: number,
    items: ShopProduct[],
    site: string,
  ): Promise<{ total: number; onsale: number; deleted: number }>;
  /** 本地商品库统计 */
  productStats(shopId: number): Promise<ShopProductStats>;
}

/**
 * 执行妙手操作
 * @param op 操作类型
 * @param params 入参
 * @param deps 依赖
 */
export async function runErpOp<K extends ErpOp>(
  op: K,
  params: ErpOpParams<K>,
  deps: ErpOpsDeps,
): Promise<ErpOpResult<K>> {
  switch (op) {
    case 'shops':
      return (await deps.client.shops()) as ErpOpResult<K>;
    case 'opportunities': {
      const p = params as ErpOpParams<'opportunities'>;
      const rows: OpportunityRow[] = [];
      // 类型由调用方决定；不传表示不限类型（关键词 + 商品商机）
      for await (const row of deps.client.iterateOpportunities({
        shopIds: p.shopIds,
        types: p.types,
        pageSize: p.pageSize ?? 96,
      })) {
        rows.push(row);
      }
      return rows as ErpOpResult<K>;
    }
    case 'opportunityDetail': {
      const p = params as ErpOpParams<'opportunityDetail'>;
      const detail = await deps.client.detail(p.opportunityId, p.shopId);
      return detail as ErpOpResult<K>;
    }
    case 'opportunityItems': {
      const p = params as ErpOpParams<'opportunityItems'>;
      const items = await deps.client.items({
        opportunityId: p.platformOpportunityId,
        site: p.site,
        shopIds: p.shopIds,
      });
      return items as ErpOpResult<K>;
    }
    case 'submit': {
      const p = params as ErpOpParams<'submit'>;
      const claimKey = deps.claims?.key(p.platformOpportunityId, p.platformItemId, p.shopId);
      if (deps.claims && claimKey && !(await deps.claims.claim(claimKey))) {
        return {
          result: 'skipped',
          status: 'SKIPPED',
          rejectionReason: '他处正在提交',
          submissionId: '',
        } as ErpOpResult<K>;
      }
      try {
        const outcome = await deps.client.submit({
          opportunityId: p.platformOpportunityId,
          itemId: p.platformItemId,
          shopId: p.shopId,
        });
        return {
          result: outcome.status === 'UNKNOWN' ? 'unknown' : 'success',
          status: outcome.status,
          rejectionReason: outcome.rejectionReason,
          submissionId: outcome.submissionId,
        } as ErpOpResult<K>;
      } finally {
        if (deps.claims && claimKey) {
          await deps.claims.release(claimKey).catch(() => undefined);
        }
      }
    }
    case 'submissionRecords': {
      const p = params as ErpOpParams<'submissionRecords'>;
      const records = await deps.client.records({ shopIds: p.shopIds, sinceDays: p.sinceDays });
      return records as ErpOpResult<K>;
    }
    case 'itemStatusCounts': {
      const p = params as ErpOpParams<'itemStatusCounts'>;
      const counts = await deps.client.itemStatusCounts(p.shopId);
      return counts as ErpOpResult<K>;
    }
    case 'shopProductStats': {
      const p = params as ErpOpParams<'shopProductStats'>;
      const stats = await deps.productStats(p.shopId);
      return stats as ErpOpResult<K>;
    }
    case 'syncShopProducts': {
      const p = params as ErpOpParams<'syncShopProducts'>;
      const syncState = await deps.readSyncState(p.shopId).catch(() => null);
      const counts = await deps.client.itemStatusCounts(p.shopId);
      const need =
        p.force ||
        shouldResync(syncState?.status_counts, counts, syncState?.last_sync_at ?? null, Date.now());
      if (!need) {
        const stats = await deps.productStats(p.shopId);
        return {
          total: stats.total,
          onsale: stats.onsale,
          deleted: stats.deleted,
          skipped: true,
        } as ErpOpResult<K>;
      }
      const items = await fetchShopProducts(p.shopId, p.site, deps.productFetchDeps ?? {});
      const replaced = await deps.replaceProducts(p.shopId, items, p.site);
      return { ...replaced, skipped: false } as ErpOpResult<K>;
    }
    default: {
      const unknown = op as string;
      throw new Error(`未知妙手操作：${unknown}`);
    }
  }
}
