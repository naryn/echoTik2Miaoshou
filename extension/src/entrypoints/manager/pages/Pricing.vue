<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import {
  LOCAL_TAX_MODES,
  PRICING_CONSTANTS,
  checkChargeableWeight,
  quoteCrossBorder,
  quoteLocal,
  reverseCrossBorderCost,
  type CrossBorderQuoteInput,
  type CrossBorderReverseInput,
  type LocalQuoteInput,
  type WeightCheckInput,
} from '@/modules/pricing/calculator';

type PricingTab = 'weight' | 'crossborder-forward' | 'crossborder-reverse' | 'local-forward';

const activeTab = ref<PricingTab>('weight');
const tabs: Array<{ id: PricingTab; label: string }> = [
  { id: 'weight', label: '确认是否按照体积重计费' },
  { id: 'crossborder-forward', label: '跨境直邮 · 成本正算售价' },
  { id: 'crossborder-reverse', label: '跨境直邮 · 售价倒算成本' },
  { id: 'local-forward', label: '本地发货 · 成本正算售价' },
];

const weightRows = reactive<WeightCheckInput[]>([
  { name: 'A-手机壳', lengthCm: 25, widthCm: 10, heightCm: 3, actualWeightKg: 0.3 },
  { name: 'B-玩具套盒', lengthCm: 25, widthCm: 10, heightCm: 20, actualWeightKg: 0.3 },
  ...Array.from({ length: 11 }, () => ({ name: '', lengthCm: 0, widthCm: 0, heightCm: 0, actualWeightKg: 0 })),
]);

const weightResults = computed(() => weightRows.map((row) => {
  const empty = !row.name && !row.lengthCm && !row.widthCm && !row.heightCm && !row.actualWeightKg;
  return empty ? null : checkChargeableWeight(row);
}));

const quoteInput = reactive<CrossBorderQuoteInput>({
  quantity: 1,
  productCostRmb: 15,
  targetMarginPct: 20,
  merchantDiscountPct: 50,
  newCustomerDiscountPct: 0,
  affiliateCommissionPct: 0,
  unitWeightKg: 0.2,
  giftWeightKg: 0,
  giftCostRmb: 0,
  advertisingPct: 0,
  buyerShippingPaidPerItemMxn: 50,
});

const reverseInput = reactive<CrossBorderReverseInput>({
  quantity: 1,
  salePriceMxn: 42,
  targetMarginPct: 10,
  merchantDiscountPct: 50,
  newCustomerDiscountPct: 0,
  affiliateCommissionPct: 10,
  unitWeightKg: 0.62,
  advertisingPct: 0,
});

const localInput = reactive<LocalQuoteInput>({
  taxMode: '墨西哥公司+有税号+本土银行',
  quantity: 4,
  productCostMxn: 15,
  targetMarginPct: 20,
  merchantDiscountPct: 10,
  newCustomerDiscountPct: 0,
  affiliateCommissionPct: 10,
  unitWeightKg: 0.4,
  advertisingPct: 0,
});

function calculateSafely<T>(fn: () => T): { data: T | null; error: string | null } {
  try {
    return { data: fn(), error: null };
  } catch (error) {
    return { data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

const quoteCalculation = computed(() => calculateSafely(() => quoteCrossBorder(quoteInput)));
const reverseCalculation = computed(() => calculateSafely(() => reverseCrossBorderCost(reverseInput)));
const localCalculation = computed(() => calculateSafely(() => quoteLocal(localInput)));

const money = (value: number | undefined | null) => value == null || !Number.isFinite(value) ? '—' : `${value.toFixed(2)} MXN`;
const rmb = (value: number | undefined | null) => value == null || !Number.isFinite(value) ? '—' : `¥${value.toFixed(2)}`;
const percent = (value: number | undefined | null) => value == null || !Number.isFinite(value) ? '—' : `${value.toFixed(2)}%`;
const weight = (value: number | undefined | null, digits = 3) => value == null || !Number.isFinite(value) ? '—' : `${value.toFixed(digits)} kg`;
</script>

<template>
  <div class="pricing-page">
    <div class="pricing-heading">
      <div>
        <h2>MX POP 卖家定价工具</h2>
        <p>依据《MX POP跨境直邮_小包卖家定价工具（中墨版）》2026-10-21 版本复刻</p>
      </div>
      <span class="pricing-version">2026-10-21 价卡</span>
    </div>

    <div class="pricing-tabs" role="tablist" aria-label="定价模板">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        type="button"
        :class="{ active: activeTab === tab.id }"
        @click="activeTab = tab.id"
      >
        <strong>{{ tab.label }}</strong>
      </button>
    </div>

    <section v-if="activeTab === 'weight'" class="pricing-panel">
      <div class="pricing-panel-title">
        <div><span class="eyebrow">STEP 1</span><h3>确认是否按照体积重计费</h3></div>
        <div class="rule-note">
          <strong>计泡规则</strong>
          <span>长 × 宽 × 高 ÷ 8000 得到体积重；体积重 ÷ 实际重 &gt; 1.5 时按体积重计费。</span>
        </div>
      </div>
      <div class="pricing-table-wrap">
        <table class="pricing-sheet weight-sheet">
          <thead>
            <tr>
              <th>商品品名</th><th>长度（cm）</th><th>宽度（cm）</th><th>高度（cm）</th>
              <th>包装重量（kg）</th><th>体积重量（kg）</th><th>是否计泡？</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in weightRows" :key="index">
              <td><input v-model="row.name" :aria-label="`第${index + 1}行商品品名`" placeholder="输入商品品名" /></td>
              <td><input v-model.number="row.lengthCm" type="number" min="0" step="0.1" /></td>
              <td><input v-model.number="row.widthCm" type="number" min="0" step="0.1" /></td>
              <td><input v-model.number="row.heightCm" type="number" min="0" step="0.1" /></td>
              <td><input v-model.number="row.actualWeightKg" type="number" min="0" step="0.1" /></td>
              <td class="number-cell">{{ weightResults[index] ? weight(weightResults[index]?.volumetricWeightKg) : '—' }}</td>
              <td>
                <span
                  v-if="weightResults[index]"
                  class="weight-status"
                  :class="weightResults[index]?.isBubbled === true ? 'bubble' : weightResults[index]?.isBubbled === false ? 'normal' : 'warn'"
                >{{ weightResults[index]?.message }}</span>
                <span v-else class="muted">等待输入</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="source-link">卖家大学规则链接：seller.tiktokglobalshop.com/university/essay?knowledge_id=2323614914086657</p>
    </section>

    <section v-else-if="activeTab === 'crossborder-forward'" class="pricing-panel">
      <div class="template-banner">
        <span class="eyebrow">模板一 · 跨境直邮模式</span>
        <h3>已有商品成本价和利润率，计算前台售价和原价</h3>
        <p>默认参与 SFP 包邮项目</p>
      </div>
      <div class="pricing-layout">
        <div class="pricing-input-card">
          <h4><span>1</span>输入基础信息</h4>
          <div class="pricing-form-grid">
            <label><span>税务模式</span><input value="跨境直邮进口税" disabled /></label>
            <label><span>一单几件</span><div class="unit-input"><input v-model.number="quoteInput.quantity" type="number" min="1" max="100" step="1" /><em>件</em></div></label>
            <label><span>商品成本</span><div class="unit-input"><input v-model.number="quoteInput.productCostRmb" type="number" min="0" step="0.5" /><em>RMB</em></div></label>
            <label><span>商品成本价（自动换算）</span><div class="readonly-value">{{ money(quoteCalculation.data?.base.productCostMxn) }}</div></label>
            <label><span>预期利润率</span><div class="unit-input"><input v-model.number="quoteInput.targetMarginPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>商家自设折扣率</span><div class="unit-input"><input v-model.number="quoteInput.merchantDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>新客折扣率</span><div class="unit-input"><input v-model.number="quoteInput.newCustomerDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>达人佣金</span><div class="unit-input"><input v-model.number="quoteInput.affiliateCommissionPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>产品重量</span><div class="unit-input"><input v-model.number="quoteInput.unitWeightKg" type="number" min="0.1" step="0.1" /><em>kg</em></div></label>
            <label><span>赠品重量</span><div class="unit-input"><input v-model.number="quoteInput.giftWeightKg" type="number" min="0" step="0.1" /><em>kg</em></div></label>
            <label><span>赠品成本（整单）</span><div class="unit-input"><input v-model.number="quoteInput.giftCostRmb" type="number" min="0" step="0.5" /><em>RMB</em></div></label>
            <label><span>预计广告投入</span><div class="unit-input"><input v-model.number="quoteInput.advertisingPct" type="number" step="1" /><em>%</em></div></label>
            <label class="full"><span>买家预计多付运费（需要手动计算）</span><div class="unit-input"><input v-model.number="quoteInput.buyerShippingPaidPerItemMxn" type="number" min="0" step="1" /><em>MXN</em></div></label>
          </div>
          <div class="formula-note">固定换算：商品成本价 =（商品成本 + {{ PRICING_CONSTANTS.domesticExtraCostRmb }} RMB）× {{ PRICING_CONSTANTS.mxnPerRmb }}</div>
          <p v-if="quoteCalculation.error" class="pricing-error">{{ quoteCalculation.error }}</p>
        </div>

        <div v-if="quoteCalculation.data" class="pricing-results">
          <div class="result-hero-grid">
            <article><span>单件产品上新原价设置</span><strong>{{ money(quoteCalculation.data.base.unitListPriceMxn) }}</strong><small>不含赠品方案</small></article>
            <article><span>整单商品折后售价</span><strong>{{ money(quoteCalculation.data.base.salePriceMxn) }}</strong><small>整单折前 {{ money(quoteCalculation.data.base.listPriceMxn) }}</small></article>
            <article v-if="quoteCalculation.data.withGift" class="gift"><span>含赠品单件上新原价</span><strong>{{ money(quoteCalculation.data.withGift.unitListPriceMxn) }}</strong><small>总重 {{ weight(quoteCalculation.data.withGift.totalWeightKg, 2) }}</small></article>
          </div>
          <div class="result-section">
            <h4><span>2</span>参考结果</h4>
            <table class="result-table"><tbody>
              <tr><th>整单商品折前售价</th><td>{{ money(quoteCalculation.data.base.listPriceMxn) }}</td></tr>
              <tr><th>整单商品折后售价</th><td>{{ money(quoteCalculation.data.base.salePriceMxn) }}</td></tr>
              <tr><th>跨境物流成本（藏价）</th><td>{{ money(quoteCalculation.data.base.breakdown.shipping) }}</td></tr>
              <tr><th>33.5% 进口税费</th><td>{{ money(quoteCalculation.data.base.breakdown.tax) }}</td></tr>
              <tr><th>平台佣金 6%</th><td>{{ money(quoteCalculation.data.base.breakdown.platformCommission) }}</td></tr>
              <tr><th>SFP 项目费用 8%</th><td>{{ money(quoteCalculation.data.base.breakdown.sfpFee) }}</td></tr>
              <tr><th>每件成交商品费用（6 MXN/件）</th><td>{{ money(quoteCalculation.data.base.breakdown.perItemFee) }}</td></tr>
              <tr><th>达人佣金</th><td>{{ money(quoteCalculation.data.base.breakdown.affiliateCommission) }}</td></tr>
              <tr><th>买家预计多付运费（手动输入）</th><td>{{ money(quoteInput.buyerShippingPaidPerItemMxn) }}</td></tr>
              <tr><th>预计广告投入</th><td>{{ money(quoteCalculation.data.base.breakdown.advertising) }}</td></tr>
            </tbody></table>
          </div>
          <div class="result-section split-results">
            <div><h4><span>3</span>商家实际收入</h4><dl><dt>实际收入</dt><dd>{{ money(quoteCalculation.data.base.actualIncomeMxn) }}</dd><dt>净利润</dt><dd>{{ money(quoteCalculation.data.base.netProfitMxn) }}</dd><dt>毛利率</dt><dd>{{ percent(quoteCalculation.data.base.grossMarginPct) }}</dd><dt>净利率</dt><dd>{{ percent(quoteCalculation.data.base.netMarginPct) }}</dd></dl></div>
            <div><h4><span>4</span>上新定价参考</h4><dl><dt>单件产品上新原价设置</dt><dd>{{ money(quoteCalculation.data.base.unitListPriceMxn) }}</dd><dt>产品折后价格</dt><dd>{{ money(quoteCalculation.data.base.unitDiscountedPriceMxn) }}</dd><dt>折后售价人民币参考</dt><dd>{{ rmb(quoteCalculation.data.base.salePriceMxn / PRICING_CONSTANTS.mxnPerRmb) }}</dd></dl></div>
          </div>
          <div v-if="quoteCalculation.data.withGift" class="gift-comparison">
            <h4>赠品方案对比（赠品重量与成本均计入）</h4>
            <div><span>总计费重量<b>{{ weight(quoteCalculation.data.withGift.totalWeightKg, 2) }}</b></span><span>物流成本<b>{{ money(quoteCalculation.data.withGift.breakdown.shipping) }}</b></span><span>赠品成本<b>{{ money(quoteCalculation.data.withGift.breakdown.giftCost) }}</b></span><span>整单折后售价<b>{{ money(quoteCalculation.data.withGift.salePriceMxn) }}</b></span><span>净利润<b>{{ money(quoteCalculation.data.withGift.netProfitMxn) }}</b></span></div>
          </div>
        </div>
      </div>
    </section>

    <section v-else-if="activeTab === 'crossborder-reverse'" class="pricing-panel">
      <div class="template-banner purple">
        <span class="eyebrow">模板二 · 跨境直邮模式</span>
        <h3>已有页面售价和利润率，倒算商品成本价用于采购</h3>
        <p>默认参与 SFP 包邮项目</p>
      </div>
      <div class="pricing-layout">
        <div class="pricing-input-card">
          <h4><span>1</span>输入基础信息</h4>
          <div class="pricing-form-grid">
            <label><span>税务模式</span><input value="跨境直邮进口税" disabled /></label>
            <label><span>一单几件</span><div class="unit-input"><input v-model.number="reverseInput.quantity" type="number" min="1" max="100" step="1" /><em>件</em></div></label>
            <label class="full"><span>整单商品折后售价</span><div class="unit-input"><input v-model.number="reverseInput.salePriceMxn" type="number" min="1" step="1" /><em>MXN</em></div></label>
            <label><span>预期利润率</span><div class="unit-input"><input v-model.number="reverseInput.targetMarginPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>商家自设折扣率</span><div class="unit-input"><input v-model.number="reverseInput.merchantDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>新客折扣率</span><div class="unit-input"><input v-model.number="reverseInput.newCustomerDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>达人佣金</span><div class="unit-input"><input v-model.number="reverseInput.affiliateCommissionPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>产品重量</span><div class="unit-input"><input v-model.number="reverseInput.unitWeightKg" type="number" min="0.1" step="0.1" /><em>kg</em></div></label>
            <label><span>预计广告投入</span><div class="unit-input"><input v-model.number="reverseInput.advertisingPct" type="number" step="1" /><em>%</em></div></label>
          </div>
          <p v-if="reverseCalculation.error" class="pricing-error">{{ reverseCalculation.error }}</p>
        </div>
        <div v-if="reverseCalculation.data" class="pricing-results">
          <div class="result-hero-grid">
            <article><span>可承受单件商品成本</span><strong>{{ money(reverseCalculation.data.maxUnitProductCostMxn) }}</strong><small>约 {{ rmb(reverseCalculation.data.maxUnitProductCostRmb) }}</small></article>
            <article><span>整单商品折前售价</span><strong>{{ money(reverseCalculation.data.listPriceMxn) }}</strong><small>单件上新原价 {{ money(reverseCalculation.data.unitListPriceMxn) }}</small></article>
          </div>
          <div class="result-section">
            <h4><span>2</span>参考结果</h4>
            <table class="result-table"><tbody>
              <tr><th>整单商品折前售价</th><td>{{ money(reverseCalculation.data.listPriceMxn) }}</td></tr>
              <tr><th>整单商品折后售价</th><td>{{ money(reverseCalculation.data.salePriceMxn) }}</td></tr>
              <tr><th>跨境物流成本（藏价）</th><td>{{ money(reverseCalculation.data.breakdown.shipping) }}</td></tr>
              <tr><th>33.5% 进口税费</th><td>{{ money(reverseCalculation.data.breakdown.tax) }}</td></tr>
              <tr><th>平台佣金 6%</th><td>{{ money(reverseCalculation.data.breakdown.platformCommission) }}</td></tr>
              <tr><th>SFP 项目费用 8%</th><td>{{ money(reverseCalculation.data.breakdown.sfpFee) }}</td></tr>
              <tr><th>每件成交商品费用（6 MXN/件）</th><td>{{ money(reverseCalculation.data.breakdown.perItemFee) }}</td></tr>
              <tr><th>达人佣金</th><td>{{ money(reverseCalculation.data.breakdown.affiliateCommission) }}</td></tr>
              <tr><th>预计广告投入</th><td>{{ money(reverseCalculation.data.breakdown.advertising) }}</td></tr>
            </tbody></table>
          </div>
          <div class="result-section split-results">
            <div><h4><span>3</span>商家实际成本</h4><dl><dt>商品成本价（整单）</dt><dd>{{ money(reverseCalculation.data.maxTotalProductCostMxn) }}</dd><dt>商品成本价（单件）</dt><dd>{{ money(reverseCalculation.data.maxUnitProductCostMxn) }}</dd><dt>目标净利润</dt><dd>{{ money(reverseCalculation.data.targetNetProfitMxn) }}</dd></dl></div>
            <div><h4><span>4</span>上新定价参考</h4><dl><dt>单件产品上新原价设置</dt><dd>{{ money(reverseCalculation.data.unitListPriceMxn) }}</dd><dt>实际收入</dt><dd>{{ money(reverseCalculation.data.actualIncomeMxn) }}</dd><dt>目标净利率</dt><dd>{{ percent(reverseCalculation.data.netMarginPct) }}</dd></dl></div>
          </div>
          <p v-if="reverseCalculation.data.maxUnitProductCostMxn < 0" class="negative-result">当前售价无法覆盖物流、税费、平台费用与目标利润，倒算采购成本为负数。</p>
        </div>
      </div>
    </section>

    <section v-else class="pricing-panel">
      <div class="template-banner green">
        <span class="eyebrow">模板三 · 本地发货模式</span>
        <h3>已有商品成本价和利润率，计算前台售价和原价</h3>
        <p>默认参与 SFP 包邮项目</p>
      </div>
      <div class="pricing-layout">
        <div class="pricing-input-card">
          <h4><span>1</span>输入基础信息</h4>
          <div class="pricing-form-grid">
            <label class="full"><span>税务模式（必选）</span><select v-model="localInput.taxMode"><option v-for="mode in LOCAL_TAX_MODES" :key="mode" :value="mode">{{ mode }}</option></select></label>
            <label><span>一单几件</span><div class="unit-input"><input v-model.number="localInput.quantity" type="number" min="1" max="100" step="1" /><em>件</em></div></label>
            <label><span>商品成本价</span><div class="unit-input"><input v-model.number="localInput.productCostMxn" type="number" min="0" step="0.5" /><em>MXN</em></div></label>
            <label><span>预期利润率</span><div class="unit-input"><input v-model.number="localInput.targetMarginPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>商家自设折扣率</span><div class="unit-input"><input v-model.number="localInput.merchantDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>新客折扣率</span><div class="unit-input"><input v-model.number="localInput.newCustomerDiscountPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>达人佣金</span><div class="unit-input"><input v-model.number="localInput.affiliateCommissionPct" type="number" step="1" /><em>%</em></div></label>
            <label><span>产品重量</span><div class="unit-input"><input v-model.number="localInput.unitWeightKg" type="number" min="0.1" step="0.1" /><em>kg</em></div></label>
            <label><span>预计广告投入</span><div class="unit-input"><input v-model.number="localInput.advertisingPct" type="number" step="1" /><em>%</em></div></label>
          </div>
          <div class="formula-note">原表本地模板保留产品重量字段，但商家实际收入公式未扣除本地配送费。</div>
          <p v-if="localCalculation.error" class="pricing-error">{{ localCalculation.error }}</p>
        </div>
        <div v-if="localCalculation.data" class="pricing-results">
          <div class="result-hero-grid">
            <article><span>单件产品上新原价设置</span><strong>{{ money(localCalculation.data.unitListPriceMxn) }}</strong><small>整单折前 {{ money(localCalculation.data.listPriceMxn) }}</small></article>
            <article><span>整单商品折后售价</span><strong>{{ money(localCalculation.data.salePriceMxn) }}</strong><small>税费费率 {{ percent(localCalculation.data.taxRatePct) }}</small></article>
          </div>
          <div class="result-section">
            <h4><span>2</span>参考结果</h4>
            <table class="result-table"><tbody>
              <tr><th>整单商品折前售价</th><td>{{ money(localCalculation.data.listPriceMxn) }}</td></tr>
              <tr><th>整单商品折后售价</th><td>{{ money(localCalculation.data.salePriceMxn) }}</td></tr>
              <tr><th>税费费率</th><td>{{ percent(localCalculation.data.taxRatePct) }}</td></tr>
              <tr><th>税费</th><td>{{ money(localCalculation.data.breakdown.tax) }}</td></tr>
              <tr><th>平台佣金 6%</th><td>{{ money(localCalculation.data.breakdown.platformCommission) }}</td></tr>
              <tr><th>SFP 项目费用 8%</th><td>{{ money(localCalculation.data.breakdown.sfpFee) }}</td></tr>
              <tr><th>每件成交商品费用（6 MXN/件）</th><td>{{ money(localCalculation.data.breakdown.perItemFee) }}</td></tr>
              <tr><th>达人佣金</th><td>{{ money(localCalculation.data.breakdown.affiliateCommission) }}</td></tr>
              <tr><th>预计广告投入</th><td>{{ money(localCalculation.data.breakdown.advertising) }}</td></tr>
            </tbody></table>
          </div>
          <div class="result-section split-results">
            <div><h4><span>3</span>商家实际收入</h4><dl><dt>实际收入</dt><dd>{{ money(localCalculation.data.actualIncomeMxn) }}</dd><dt>净利润</dt><dd>{{ money(localCalculation.data.netProfitMxn) }}</dd><dt>净利率</dt><dd>{{ percent(localCalculation.data.netMarginPct) }}</dd></dl></div>
            <div><h4><span>4</span>上新定价参考</h4><dl><dt>单件产品上新原价设置</dt><dd>{{ money(localCalculation.data.unitListPriceMxn) }}</dd><dt>产品折后价格</dt><dd>{{ money(localCalculation.data.unitDiscountedPriceMxn) }}</dd><dt>整单产品成本</dt><dd>{{ money(localCalculation.data.breakdown.productCost) }}</dd></dl></div>
          </div>
        </div>
      </div>
    </section>

    <footer class="pricing-disclaimer">
      <strong>免责声明</strong>
      <span>计算结果仅为模拟效果，仅供参考，不构成任何形式的保证或承诺。未考虑平台或卖家可能提供的其他优惠、第三方支付费率差、提现费、资金占用时间成本、本地备货滞留库存及头程清关等成本。当前 USD → MXN 汇率按 1 USD = 17.66 MXN。卖家后台“$”仅为币种占位符，此处指墨西哥比索（MXN），并非美元。</span>
    </footer>
  </div>
</template>

<style scoped>
.pricing-page {
  display: flex;
  min-width: 0;
  height: calc(100vh - 150px);
  min-height: 560px;
  flex-direction: column;
  overflow: hidden;
  color: #172033;
  font-size: 12px;
}
.pricing-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 9px; }
.pricing-heading h2 { margin: 0; font-size: 18px; line-height: 1.25; letter-spacing: -.02em; }
.pricing-heading p { margin: 2px 0 0; color: #6b7280; font-size: 10px; line-height: 1.35; }
.pricing-version { padding: 4px 8px; border-radius: 999px; background: #e7f7f2; color: #087465; font-size: 10px; font-weight: 700; white-space: nowrap; }
.pricing-tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; margin-bottom: 6px; }
.pricing-tabs button { min-width: 0; min-height: 34px; padding: 6px 8px; border: 1px solid #dfe4ec; border-radius: 8px 8px 3px 3px; background: #f3f6f9; color: #667085; cursor: pointer; text-align: center; transition: .16s ease; }
.pricing-tabs button strong, .pricing-tabs button span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pricing-tabs button strong { color: #344054; font-size: 11px; line-height: 1.25; }
.pricing-tabs button span { margin-top: 2px; font-size: 11px; }
.pricing-tabs button:hover { border-color: #8fb7e8; }
.pricing-tabs button.active { border-color: #316fb8; background: #fff; color: #225c9d; box-shadow: inset 0 3px #316fb8; }
.pricing-tabs button.active strong { color: #174d8b; }
.pricing-panel {
  min-height: 0;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  border: 1px solid #dfe4ec;
  border-radius: 4px 12px 12px;
  background: #fff;
}
.pricing-panel-title, .template-banner { padding: 10px 14px; border-bottom: 1px solid #e5eaf0; background: linear-gradient(120deg, #edf6ff, #f8fbff); }
.pricing-panel-title { display: flex; justify-content: space-between; align-items: center; gap: 14px; }
.pricing-panel-title h3, .template-banner h3 { margin: 1px 0 0; font-size: 14px; line-height: 1.3; }
.eyebrow { color: #2869ad; font-size: 10px; font-weight: 800; letter-spacing: .11em; }
.rule-note { max-width: 600px; display: flex; gap: 8px; padding: 5px 8px; border: 1px solid #b9d8f4; border-radius: 6px; background: rgba(255,255,255,.72); font-size: 10px; line-height: 1.35; color: #526175; }
.rule-note strong { color: #245f9c; }
.pricing-table-wrap { max-width: 100%; padding: 8px 10px; overflow-x: auto; }
.pricing-sheet { width: 100%; min-width: 760px; table-layout: fixed; border-collapse: separate; border-spacing: 0; font-size: 10px; }
.weight-sheet th:nth-child(1) { width: 16%; }
.weight-sheet th:nth-child(2), .weight-sheet th:nth-child(3), .weight-sheet th:nth-child(4) { width: 10%; }
.weight-sheet th:nth-child(5), .weight-sheet th:nth-child(6) { width: 12%; }
.weight-sheet th:nth-child(7) { width: 30%; }
.pricing-sheet th { padding: 5px 5px; border: solid #d8dee8; border-width: 1px 1px 1px 0; background: #eef3f8; color: #42526a; text-align: center; }
.pricing-sheet th:first-child { border-left-width: 1px; border-radius: 7px 0 0; }
.pricing-sheet th:last-child { border-radius: 0 7px 0 0; }
.pricing-sheet td { height: 30px; padding: 2px 4px; border: solid #e2e7ee; border-width: 0 1px 1px 0; background: #fff; }
.pricing-sheet td:first-child { border-left-width: 1px; }
.pricing-sheet input { width: 100%; min-width: 0; height: 24px; padding: 3px 5px; border: 1px solid #cdd5df; border-radius: 4px; color: #1f2937; font: inherit; }
.pricing-sheet td:first-child input { min-width: 0; }
.number-cell { text-align: right; font-variant-numeric: tabular-nums; color: #344054; }
.weight-status { display: block; min-width: 0; padding: 3px 5px; border-radius: 4px; font-size: 10px; line-height: 1.25; font-weight: 600; }
.weight-status.normal { background: #eaf8f2; color: #087465; }
.weight-status.bubble { background: #fff1e7; color: #b54708; }
.weight-status.warn { background: #fef3f2; color: #b42318; }
.source-link { margin: 0; padding: 0 11px 8px; color: #667085; font-size: 9px; line-height: 1.3; word-break: break-all; }
.template-banner p { margin: 2px 0 0; color: #526175; font-size: 10px; line-height: 1.3; }
.template-banner.purple { background: linear-gradient(120deg, #f3efff, #fbfaff); }
.template-banner.purple .eyebrow { color: #6941c6; }
.template-banner.green { background: linear-gradient(120deg, #eaf8f2, #f8fffc); }
.template-banner.green .eyebrow { color: #087465; }
.pricing-layout { display: grid; grid-template-columns: minmax(280px, 350px) minmax(430px, 1fr); align-items: start; gap: 10px; padding: 10px; }
.pricing-input-card { padding: 9px; border: 1px solid #dfe4ec; border-radius: 8px; background: #f8fafc; }
.pricing-input-card h4, .result-section h4 { display: flex; align-items: center; gap: 5px; margin: 0 0 7px; color: #344054; font-size: 11px; }
.pricing-input-card h4 span, .result-section h4 span { display: inline-grid; width: 17px; height: 17px; place-items: center; border-radius: 50%; background: #316fb8; color: #fff; font-size: 9px; }
.pricing-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 7px; }
.pricing-form-grid label { min-width: 0; }
.pricing-form-grid label > span { display: block; margin-bottom: 2px; color: #5f6b7c; font-size: 10px; line-height: 1.25; font-weight: 600; }
.pricing-form-grid label.full { grid-column: 1 / -1; }
.pricing-form-grid input, .pricing-form-grid select { width: 100%; min-width: 0; height: 28px; padding: 4px 6px; border: 1px solid #cdd5df; border-radius: 5px; background: #fff; color: #1f2937; font: inherit; font-size: 11px; }
.pricing-form-grid input:disabled { background: #eef2f6; color: #667085; }
.unit-input { display: flex; align-items: stretch; }
.unit-input input { border-radius: 6px 0 0 6px; }
.unit-input em { display: grid; min-width: 36px; padding: 0 5px; place-items: center; border: solid #cdd5df; border-width: 1px 1px 1px 0; border-radius: 0 5px 5px 0; background: #eef2f6; color: #667085; font-size: 9px; font-style: normal; }
.readonly-value { height: 28px; padding: 5px 6px; border: 1px solid #dfe4ec; border-radius: 5px; background: #eef2f6; color: #344054; font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; }
.formula-note { margin-top: 7px; padding: 5px 6px; border-radius: 5px; background: #fff8e8; color: #8a6116; font-size: 9px; line-height: 1.35; }
.pricing-error { margin: 10px 0 0; padding: 8px; border-radius: 6px; background: #fef3f2; color: #b42318; font-size: 11px; font-weight: 600; }
.pricing-results { min-width: 0; }
.result-hero-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-bottom: 7px; }
.result-hero-grid article { min-width: 0; padding: 8px 10px; border: 1px solid #b9d8f4; border-left: 3px solid #316fb8; border-radius: 7px; background: #f4f9ff; }
.result-hero-grid article.gift { grid-column: 1 / -1; border-color: #a8decf; border-left-color: #079472; background: #f0fbf7; }
.result-hero-grid article > span, .result-hero-grid article > small { display: block; color: #667085; font-size: 10px; }
.result-hero-grid article > strong { display: block; overflow: hidden; margin: 1px 0; color: #174d8b; font-size: clamp(17px, 2vw, 23px); line-height: 1.15; text-overflow: ellipsis; white-space: nowrap; }
.result-hero-grid article.gift > strong { color: #087465; }
.result-section { margin-bottom: 7px; padding: 8px 10px; border: 1px solid #dfe4ec; border-radius: 7px; background: #fff; }
.result-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.result-table th, .result-table td { padding: 3px 3px; border-bottom: 1px solid #edf0f4; line-height: 1.3; }
.result-table tr:last-child th, .result-table tr:last-child td { border-bottom: 0; }
.result-table th { color: #5f6b7c; font-weight: 500; text-align: left; }
.result-table td { color: #1f2937; font-weight: 700; text-align: right; font-variant-numeric: tabular-nums; }
.split-results { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.split-results > div + div { padding-left: 10px; border-left: 1px solid #e5eaf0; }
.split-results dl { display: grid; grid-template-columns: 1fr auto; gap: 4px 8px; margin: 0; font-size: 10px; }
.split-results dt { color: #667085; }
.split-results dd { margin: 0; color: #1f2937; font-weight: 700; font-variant-numeric: tabular-nums; }
.gift-comparison { padding: 8px 10px; border: 1px solid #a8decf; border-radius: 7px; background: #f3fbf8; }
.gift-comparison h4 { margin: 0 0 8px; color: #087465; font-size: 12px; }
.gift-comparison > div { display: grid; grid-template-columns: repeat(5, 1fr); gap: 7px; }
.gift-comparison span { color: #667085; font-size: 10px; }
.gift-comparison b { display: block; margin-top: 2px; color: #155e52; font-size: 11px; }
.negative-result { margin: 0; padding: 9px; border: 1px solid #fed7aa; border-radius: 7px; background: #fff7ed; color: #9a3412; font-size: 11px; }
.pricing-disclaimer { display: flex; flex: 0 0 auto; align-items: flex-start; gap: 8px; margin-top: 6px; padding: 6px 9px; border: 1px solid #e4e7ec; border-radius: 7px; background: #f8fafc; color: #667085; font-size: 9px; line-height: 1.3; }
.pricing-disclaimer strong { flex: 0 0 auto; color: #475467; }
@media (max-width: 1040px) {
  .pricing-layout { grid-template-columns: 310px minmax(400px, 1fr); }
  .gift-comparison > div { grid-template-columns: repeat(3, 1fr); }
}
@media (max-width: 820px) {
  .pricing-page { height: auto; min-height: 0; overflow: visible; }
  .pricing-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pricing-panel { overflow: visible; }
  .pricing-layout { grid-template-columns: 1fr; }
  .pricing-panel-title { align-items: flex-start; flex-direction: column; }
  .pricing-form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 560px) {
  .pricing-heading { align-items: flex-start; flex-direction: column; }
  .pricing-tabs { grid-template-columns: 1fr; }
  .pricing-form-grid, .result-hero-grid, .split-results { grid-template-columns: 1fr; }
  .split-results > div + div { padding: 12px 0 0; border: solid #e5eaf0; border-width: 1px 0 0; }
  .gift-comparison > div { grid-template-columns: 1fr 1fr; }
  .pricing-disclaimer { flex-direction: column; }
}
</style>
