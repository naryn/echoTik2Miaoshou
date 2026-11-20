/**
 * MX POP 定价表（2026-10-21 版本）的浏览器端计算实现。
 * 字段与计算顺序对应参考工作簿的 Step 1 / Step 2 四个区域。
 */

export const PRICING_CONSTANTS = {
  domesticExtraCostRmb: 2,
  mxnPerRmb: 2.78,
  usdToMxn: 17.66,
  crossBorderTaxRate: 0.335,
  platformCommissionRate: 0.06,
  sfpRate: 0.08,
  perItemFeeMxn: 6,
} as const;

const SHIPPING_STEPS: ReadonlyArray<readonly [number, number]> = [
  [0.1, 14], [0.2, 35], [0.3, 54], [0.4, 71], [0.5, 90],
  [0.6, 108], [0.7, 126], [0.8, 145], [0.9, 163], [1, 180],
  [1.5, 212], [2, 327], [3, 453], [4, 717], [5, 838],
];

export type LocalTaxMode =
  | '中国营业执照+无税号'
  | '中国营业执照+有税号'
  | '墨西哥公司+有税号+本土银行'
  | '墨西哥个人+有税号'
  | '墨西哥个人+无税号';

export const LOCAL_TAX_MODES: ReadonlyArray<LocalTaxMode> = [
  '中国营业执照+无税号',
  '中国营业执照+有税号',
  '墨西哥公司+有税号+本土银行',
  '墨西哥个人+有税号',
  '墨西哥个人+无税号',
];

export interface WeightCheckInput {
  name: string;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  actualWeightKg: number;
}

export interface WeightCheckResult {
  volumetricWeightKg: number;
  ratio: number | null;
  chargeableWeightKg: number | null;
  isBubbled: boolean | null;
  message: string;
}

export interface CrossBorderQuoteInput {
  quantity: number;
  productCostRmb: number;
  targetMarginPct: number;
  merchantDiscountPct: number;
  newCustomerDiscountPct: number;
  affiliateCommissionPct: number;
  unitWeightKg: number;
  giftWeightKg: number;
  giftCostRmb: number;
  advertisingPct: number;
  buyerShippingPaidPerItemMxn: number;
}

export interface CrossBorderReverseInput {
  quantity: number;
  salePriceMxn: number;
  targetMarginPct: number;
  merchantDiscountPct: number;
  newCustomerDiscountPct: number;
  affiliateCommissionPct: number;
  unitWeightKg: number;
  advertisingPct: number;
}

export interface LocalQuoteInput {
  taxMode: LocalTaxMode;
  quantity: number;
  productCostMxn: number;
  targetMarginPct: number;
  merchantDiscountPct: number;
  newCustomerDiscountPct: number;
  affiliateCommissionPct: number;
  unitWeightKg: number;
  advertisingPct: number;
}

export interface PricingBreakdown {
  productCost: number;
  giftCost: number;
  shipping: number;
  tax: number;
  platformCommission: number;
  sfpFee: number;
  perItemFee: number;
  affiliateCommission: number;
  advertising: number;
}

export interface QuoteResult {
  quantity: number;
  productCostMxn: number;
  totalWeightKg: number;
  listPriceMxn: number;
  salePriceMxn: number;
  actualIncomeMxn: number;
  netProfitMxn: number;
  grossProfitMxn: number;
  grossMarginPct: number;
  netMarginPct: number;
  unitListPriceMxn: number;
  unitDiscountedPriceMxn: number;
  breakdown: PricingBreakdown;
}

export interface ReverseResult extends QuoteResult {
  maxTotalProductCostMxn: number;
  maxUnitProductCostMxn: number;
  maxUnitProductCostRmb: number;
  targetNetProfitMxn: number;
}

export interface LocalQuoteResult extends QuoteResult {
  taxRatePct: number;
}

function pct(value: number): number {
  return value / 100;
}

function ensureFiniteNonNegative(label: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label}不能为负数`);
}

function ensureBaseInputs(quantity: number, unitWeightKg: number): void {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw new Error('一单件数须为 1–100 的整数');
  if (!Number.isFinite(unitWeightKg) || unitWeightKg <= 0) throw new Error('产品重量必须大于 0kg');
  if (quantity * unitWeightKg > 30) throw new Error('包裹总计费重量须小于等于 30kg');
}

function ensureDiscounts(merchantPct: number, newCustomerPct: number): void {
  if (merchantPct < 0 || newCustomerPct < 0 || merchantPct + newCustomerPct >= 100) {
    throw new Error('商家折扣率与新客折扣率之和必须小于 100%');
  }
}

function quoteSalePrice(
  fixedBeforeFees: number,
  taxFactor: number,
  platformRate: number,
  affiliateFactor: number,
  targetMargin: number,
  adRate: number,
): number {
  // 原表在预估售价超过 1000 MXN 时，采用不含比例 SFP 的结果再加 60 MXN；
  // 否则按 8% SFP 直接进入分母。
  const withoutSfpDenominator = 1 - taxFactor - platformRate - affiliateFactor - targetMargin - adRate;
  const withSfpDenominator = withoutSfpDenominator - PRICING_CONSTANTS.sfpRate;
  if (withoutSfpDenominator <= 0 || withSfpDenominator <= 0) throw new Error('费用率与预期利润率之和过高，无法形成有效售价');
  const thresholdPrice = fixedBeforeFees / withoutSfpDenominator;
  return thresholdPrice > 1000 ? thresholdPrice + 60 : fixedBeforeFees / withSfpDenominator;
}

export function shippingCostMxn(totalWeightKg: number): number {
  if (!Number.isFinite(totalWeightKg) || totalWeightKg <= 0 || totalWeightKg > 30) {
    throw new Error('包裹总计费重量必须大于 0kg 且不超过 30kg');
  }
  for (const [upperWeight, fee] of SHIPPING_STEPS) {
    if (totalWeightKg <= upperWeight) return fee;
  }
  return 838 + Math.ceil(totalWeightKg - 5) * 195;
}

export function checkChargeableWeight(input: WeightCheckInput): WeightCheckResult {
  const volumetricWeightKg = input.lengthCm * input.widthCm * input.heightCm / 8000;
  if (input.actualWeightKg <= 0) {
    return { volumetricWeightKg, ratio: null, chargeableWeightKg: null, isBubbled: null, message: '实际重量不能为0' };
  }
  if (volumetricWeightKg <= 0) {
    return { volumetricWeightKg, ratio: 0, chargeableWeightKg: null, isBubbled: null, message: '计泡重量不能为0' };
  }
  const ratio = volumetricWeightKg / input.actualWeightKg;
  const isBubbled = ratio > 1.5;
  const chargeableWeightKg = Math.ceil((isBubbled ? volumetricWeightKg : input.actualWeightKg) * 100 - 1e-9) / 100;
  return {
    volumetricWeightKg,
    ratio,
    chargeableWeightKg,
    isBubbled,
    message: `${isBubbled ? '会计泡' : '不计泡'}，请按${chargeableWeightKg}kg输入计算表`,
  };
}

function crossBorderQuoteCore(
  input: CrossBorderQuoteInput,
  totalWeightKg: number,
  giftCostMxn: number,
): QuoteResult {
  ensureBaseInputs(input.quantity, input.unitWeightKg);
  ensureDiscounts(input.merchantDiscountPct, input.newCustomerDiscountPct);
  ensureFiniteNonNegative('商品成本', input.productCostRmb);
  const newCustomer = pct(input.newCustomerDiscountPct);
  const affiliate = pct(input.affiliateCommissionPct);
  const adRate = pct(input.advertisingPct);
  const targetMargin = pct(input.targetMarginPct);
  const productCostMxn = (input.productCostRmb + PRICING_CONSTANTS.domesticExtraCostRmb) * PRICING_CONSTANTS.mxnPerRmb;
  const totalProductCost = productCostMxn * input.quantity;
  const shipping = shippingCostMxn(totalWeightKg);
  const taxFactor = 0.1597 * (1 - newCustomer);
  const salePriceMxn = quoteSalePrice(
    totalProductCost + giftCostMxn + shipping,
    taxFactor,
    PRICING_CONSTANTS.platformCommissionRate,
    affiliate * (1 - newCustomer),
    targetMargin,
    adRate,
  );
  const tax = (salePriceMxn - 4.5 * PRICING_CONSTANTS.usdToMxn) * (1 - newCustomer)
    / 1.335 * PRICING_CONSTANTS.crossBorderTaxRate;
  const platformCommission = salePriceMxn * PRICING_CONSTANTS.platformCommissionRate;
  const sfpFee = Math.min(salePriceMxn * PRICING_CONSTANTS.sfpRate, input.quantity * 40);
  const perItemFee = input.quantity * PRICING_CONSTANTS.perItemFeeMxn;
  const affiliateCommission = salePriceMxn * (1 - newCustomer) * affiliate;
  const advertising = salePriceMxn * adRate;
  const actualIncomeMxn = salePriceMxn - shipping - tax - platformCommission - sfpFee - perItemFee - affiliateCommission - advertising;
  const netProfitMxn = actualIncomeMxn - totalProductCost - giftCostMxn;
  const grossProfitMxn = salePriceMxn - totalProductCost - giftCostMxn - shipping - perItemFee;
  const listPriceMxn = salePriceMxn / (1 - pct(input.merchantDiscountPct) - newCustomer);
  const unitListPriceMxn = listPriceMxn / input.quantity - input.buyerShippingPaidPerItemMxn * 2;
  return {
    quantity: input.quantity,
    productCostMxn,
    totalWeightKg,
    listPriceMxn,
    salePriceMxn,
    actualIncomeMxn,
    netProfitMxn,
    grossProfitMxn,
    grossMarginPct: grossProfitMxn / salePriceMxn * 100,
    netMarginPct: netProfitMxn / salePriceMxn * 100,
    unitListPriceMxn,
    // 与原表 B30 一致：上新原价 × 商家自设折扣率。
    unitDiscountedPriceMxn: unitListPriceMxn * pct(input.merchantDiscountPct),
    breakdown: {
      productCost: totalProductCost,
      giftCost: giftCostMxn,
      shipping,
      tax,
      platformCommission,
      sfpFee,
      perItemFee,
      affiliateCommission,
      advertising,
    },
  };
}

export function quoteCrossBorder(input: CrossBorderQuoteInput): { base: QuoteResult; withGift: QuoteResult | null } {
  ensureFiniteNonNegative('赠品重量', input.giftWeightKg);
  ensureFiniteNonNegative('赠品成本', input.giftCostRmb);
  const baseWeight = input.quantity * input.unitWeightKg;
  const base = crossBorderQuoteCore(input, baseWeight, 0);
  const giftCostMxn = input.giftCostRmb * PRICING_CONSTANTS.mxnPerRmb;
  const hasGift = input.giftWeightKg > 0 || giftCostMxn > 0;
  if (hasGift && baseWeight + input.giftWeightKg > 30) throw new Error('含赠品后的包裹总计费重量须小于等于 30kg');
  return {
    base,
    withGift: hasGift ? crossBorderQuoteCore(input, baseWeight + input.giftWeightKg, giftCostMxn) : null,
  };
}

export function reverseCrossBorderCost(input: CrossBorderReverseInput): ReverseResult {
  ensureBaseInputs(input.quantity, input.unitWeightKg);
  ensureDiscounts(input.merchantDiscountPct, input.newCustomerDiscountPct);
  if (!Number.isFinite(input.salePriceMxn) || input.salePriceMxn <= 0) throw new Error('整单商品折后售价必须大于 0');
  const newCustomer = pct(input.newCustomerDiscountPct);
  const shipping = shippingCostMxn(input.quantity * input.unitWeightKg);
  const tax = (input.salePriceMxn - 4.5 * PRICING_CONSTANTS.usdToMxn) * (1 - newCustomer)
    / 1.335 * PRICING_CONSTANTS.crossBorderTaxRate;
  const platformCommission = input.salePriceMxn * PRICING_CONSTANTS.platformCommissionRate;
  const sfpFee = Math.min(input.salePriceMxn * PRICING_CONSTANTS.sfpRate, input.quantity * 40);
  const perItemFee = input.quantity * PRICING_CONSTANTS.perItemFeeMxn;
  const affiliateCommission = input.salePriceMxn * (1 - newCustomer) * pct(input.affiliateCommissionPct);
  const advertising = input.salePriceMxn * pct(input.advertisingPct);
  const targetNetProfitMxn = input.salePriceMxn * pct(input.targetMarginPct);
  const maxTotalProductCostMxn = input.salePriceMxn - shipping - tax - platformCommission - sfpFee
    - perItemFee - affiliateCommission - advertising - targetNetProfitMxn;
  const listPriceMxn = input.salePriceMxn / (1 - pct(input.merchantDiscountPct) - newCustomer);
  const actualIncomeMxn = input.salePriceMxn - shipping - tax - platformCommission - sfpFee
    - perItemFee - affiliateCommission - advertising;
  const maxUnitProductCostMxn = maxTotalProductCostMxn / input.quantity;
  return {
    quantity: input.quantity,
    productCostMxn: maxUnitProductCostMxn,
    totalWeightKg: input.quantity * input.unitWeightKg,
    listPriceMxn,
    salePriceMxn: input.salePriceMxn,
    actualIncomeMxn,
    netProfitMxn: targetNetProfitMxn,
    grossProfitMxn: input.salePriceMxn - maxTotalProductCostMxn - shipping - perItemFee,
    grossMarginPct: (input.salePriceMxn - maxTotalProductCostMxn - shipping - perItemFee) / input.salePriceMxn * 100,
    netMarginPct: pct(input.targetMarginPct) * 100,
    unitListPriceMxn: listPriceMxn / input.quantity,
    unitDiscountedPriceMxn: listPriceMxn / input.quantity * pct(input.merchantDiscountPct),
    maxTotalProductCostMxn,
    maxUnitProductCostMxn,
    maxUnitProductCostRmb: maxUnitProductCostMxn / PRICING_CONSTANTS.mxnPerRmb,
    targetNetProfitMxn,
    breakdown: {
      productCost: maxTotalProductCostMxn,
      giftCost: 0,
      shipping,
      tax,
      platformCommission,
      sfpFee,
      perItemFee,
      affiliateCommission,
      advertising,
    },
  };
}

export function localTaxRatePct(mode: LocalTaxMode): number {
  if (mode === '中国营业执照+有税号') return 18.5;
  if (mode === '墨西哥公司+有税号+本土银行' || mode === '墨西哥个人+有税号') return 10.5;
  return 36;
}

export function quoteLocal(input: LocalQuoteInput): LocalQuoteResult {
  ensureBaseInputs(input.quantity, input.unitWeightKg);
  ensureDiscounts(input.merchantDiscountPct, input.newCustomerDiscountPct);
  ensureFiniteNonNegative('商品成本价', input.productCostMxn);
  const newCustomer = pct(input.newCustomerDiscountPct);
  const taxRatePct = localTaxRatePct(input.taxMode);
  const taxRate = pct(taxRatePct);
  const taxFactor = taxRate / (1 + taxRate) * (1 - newCustomer);
  const totalProductCost = input.productCostMxn * input.quantity;
  const salePriceMxn = quoteSalePrice(
    totalProductCost,
    taxFactor,
    PRICING_CONSTANTS.platformCommissionRate,
    pct(input.affiliateCommissionPct) * (1 - newCustomer),
    pct(input.targetMarginPct),
    pct(input.advertisingPct),
  );
  const tax = salePriceMxn * (1 - newCustomer) / (1 + taxRate) * taxRate;
  const platformCommission = salePriceMxn * PRICING_CONSTANTS.platformCommissionRate;
  const sfpFee = Math.min(salePriceMxn * PRICING_CONSTANTS.sfpRate, input.quantity * 40);
  const perItemFee = input.quantity * PRICING_CONSTANTS.perItemFeeMxn;
  const affiliateCommission = salePriceMxn * (1 - newCustomer) * pct(input.affiliateCommissionPct);
  const advertising = salePriceMxn * pct(input.advertisingPct);
  const actualIncomeMxn = salePriceMxn - tax - platformCommission - sfpFee - perItemFee - affiliateCommission - advertising;
  const netProfitMxn = actualIncomeMxn - totalProductCost;
  const listPriceMxn = salePriceMxn / (1 - pct(input.merchantDiscountPct) - newCustomer);
  const grossProfitMxn = salePriceMxn - totalProductCost - perItemFee;
  return {
    quantity: input.quantity,
    productCostMxn: input.productCostMxn,
    totalWeightKg: input.quantity * input.unitWeightKg,
    listPriceMxn,
    salePriceMxn,
    actualIncomeMxn,
    netProfitMxn,
    grossProfitMxn,
    grossMarginPct: grossProfitMxn / salePriceMxn * 100,
    netMarginPct: netProfitMxn / salePriceMxn * 100,
    unitListPriceMxn: listPriceMxn / input.quantity,
    unitDiscountedPriceMxn: listPriceMxn / input.quantity * pct(input.merchantDiscountPct),
    taxRatePct,
    breakdown: {
      productCost: totalProductCost,
      giftCost: 0,
      // 参考表的本地模板未从商家收入中扣除本地运费；产品重量字段仍完整保留。
      shipping: 0,
      tax,
      platformCommission,
      sfpFee,
      perItemFee,
      affiliateCommission,
      advertising,
    },
  };
}
