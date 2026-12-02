/**
 * 跨类目选品小批量验证脚本（人工运行，不参与构建）。
 *
 * 用真实榜单条目跑一遍「硬门槛 + 本地 27B 单提示词判断」，并把通过的条目
 * 通过服务端接口入池，打印每条判定与最终池结果。
 *
 * 用法：
 *   PILOT_ITEMS=/tmp/xcat-items.json \
 *   X_CLIENT_ID=... X_CLIENT_TOKEN=... \
 *   npx vite-node scripts/cross-category-pilot.ts
 */
import { readFileSync } from 'node:fs';
import {
  CROSS_CATEGORY_MIN_SCORE,
  CROSS_CATEGORY_PRICE_CAP,
  judgeCrossCategoryItems,
  type CrossCategoryApprovedItem,
  type CrossCategorySourceItem,
  type CrossCategoryVerdict,
} from '@/modules/llm/cross-category';

const itemsPath = process.env.PILOT_ITEMS ?? '';
if (!itemsPath) {
  console.error('缺少 PILOT_ITEMS（榜单条目 JSON 路径）');
  process.exit(1);
}
const items = JSON.parse(readFileSync(itemsPath, 'utf8')) as CrossCategorySourceItem[];
const apiBase = (process.env.PILOT_API ?? 'http://127.0.0.1:9989').replace(/\/+$/, '');
const model = process.env.PILOT_MODEL ?? 'qwen3.8:27b-mlx';
const minScore = Number(process.env.PILOT_MIN_SCORE ?? CROSS_CATEGORY_MIN_SCORE);
const priceCap = Number(process.env.PILOT_PRICE_CAP ?? CROSS_CATEGORY_PRICE_CAP);
const clientId = process.env.X_CLIENT_ID ?? '';
const clientToken = process.env.X_CLIENT_TOKEN ?? '';

const verdicts: Array<{
  item: CrossCategorySourceItem;
  verdict: CrossCategoryVerdict;
  approved: boolean;
}> = [];

console.log(`条目 ${items.length} 条 | 模型 ${model} | 分数 ≥ ${minScore} | 价格上限 ${priceCap}`);
const started = Date.now();
const result = await judgeCrossCategoryItems(
  items,
  {
    base_url: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
    model,
    embed_model: 'bge-m3',
    timeout_ms: Number(process.env.OLLAMA_TIMEOUT_MS ?? 180_000),
  },
  {
    minScore,
    priceCap,
    onProgress: (message) => console.log(`… ${message}`),
    onVerdict: (item, verdict, approved) => {
      verdicts.push({ item, verdict, approved });
      const mark = approved ? 'PASS' : 'DROP';
      const price = Number(item.price);
      console.log(
        `${mark} ${String(verdict.score).padStart(3)} | ${verdict.lightSmall ? '轻小' : '大件'} | ` +
          `${verdict.matched ?? '-'} | ${verdict.scenes.join('/') || '-'} | ` +
          `${Number.isFinite(price) ? `$${price.toFixed(0)}` : '$?'} | ` +
          `${(item.title ?? '').slice(0, 80)}${verdict.reason ? ` | ${verdict.reason}` : ''}`,
      );
    },
  },
);

console.log(
  `\n判定汇总：通过 ${result.approved.length} | 硬门槛剔除 ${result.gated} | LLM 丢弃 ${result.dropped} | ` +
    `送判 ${result.judged} | 中止 ${result.aborted} | 用时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
);
for (const error of result.errors) console.log(`错误：${error}`);

if (!result.approved.length) {
  console.log('没有条目入池，结束。');
  process.exit(0);
}
if (!clientId || !clientToken) {
  console.error('缺少 X_CLIENT_ID / X_CLIENT_TOKEN，跳过入池上传。');
  process.exit(1);
}

const bodyItems = result.approved.map((item: CrossCategoryApprovedItem) => ({
  external_product_id: item.external_product_id,
  region: item.region,
  title: item.title,
  shop_id: item.shop_id ?? '',
  shop_name: item.shop_name ?? '',
  image_url: item.image_url ?? '',
  detail_url: item.detail_url ?? '',
  source_category_id: item.source_category_id ?? '',
  source_category_name: item.source_category_name ?? '',
  product_category: item.product_category ?? '',
  scenes: item.scenes,
  light_small: true,
  score: item.score,
  reason: item.reason,
  price: item.price ?? null,
  sales: item.sales ?? null,
  rank_position: item.rank_position ?? null,
  snapshot_id: item.snapshot_id ?? null,
}));

const response = await fetch(`${apiBase}/v1/cross-category/pool`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Client-Id': clientId,
    'X-Client-Token': clientToken,
    'X-Client-Version': '0.3.0',
  },
  body: JSON.stringify({ items: bodyItems }),
});
const payload = (await response.json()) as {
  data?: { upserted: number; created: number; updated: number; errors: string[] };
  error?: { code: string; message: string };
};
console.log(`入池接口 HTTP ${response.status}`);
if (payload.error) {
  console.error(`入池失败：${payload.error.code} ${payload.error.message}`);
  process.exit(1);
}
console.log(
  `入池结果：新增 ${payload.data?.created ?? 0} | 更新 ${payload.data?.updated ?? 0} | ` +
    `错误 ${payload.data?.errors?.length ?? 0}`,
);
for (const error of payload.data?.errors ?? []) console.log(`条目错误：${error}`);

const listResponse = await fetch(`${apiBase}/v1/cross-category/pool?per_page=5`, {
  headers: {
    'X-Client-Id': clientId,
    'X-Client-Token': clientToken,
    'X-Client-Version': '0.3.0',
  },
});
const listPayload = (await listResponse.json()) as {
  data?: { total: number; items: Array<{ score: number; scenes: string[]; reason: string }> };
  error?: { code: string; message: string };
};
if (listPayload.error) {
  console.error(`池查询失败：${listPayload.error.code} ${listPayload.error.message}`);
  process.exit(1);
}
console.log(`池内当前共 ${listPayload.data?.total ?? 0} 条；最近 5 条：`);
for (const row of listPayload.data?.items ?? []) {
  console.log(`  ${row.score} | ${row.scenes.join('/')} | ${row.reason}`);
}