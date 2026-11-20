import { describe, expect, it } from 'vitest';
import {
  checkChargeableWeight,
  localTaxRatePct,
  quoteCrossBorder,
  quoteLocal,
  reverseCrossBorderCost,
  shippingCostMxn,
} from '../src/modules/pricing/calculator';

describe('MX POP pricing calculator', () => {
  it('matches the two Step 1 workbook examples', () => {
    const phoneCase = checkChargeableWeight({ name: 'A-手机壳', lengthCm: 25, widthCm: 10, heightCm: 3, actualWeightKg: 0.3 });
    expect(phoneCase.volumetricWeightKg).toBe(0.09375);
    expect(phoneCase.isBubbled).toBe(false);
    expect(phoneCase.chargeableWeightKg).toBe(0.3);
    const toy = checkChargeableWeight({ name: 'B-玩具套盒', lengthCm: 25, widthCm: 10, heightCm: 20, actualWeightKg: 0.3 });
    expect(toy.volumetricWeightKg).toBe(0.625);
    expect(toy.isBubbled).toBe(true);
    expect(toy.chargeableWeightKg).toBe(0.63);
  });

  it('uses every boundary in the 2026-10-21 shipping card', () => {
    expect(shippingCostMxn(0.1)).toBe(14);
    expect(shippingCostMxn(0.11)).toBe(35);
    expect(shippingCostMxn(1.5)).toBe(212);
    expect(shippingCostMxn(5)).toBe(838);
    expect(shippingCostMxn(5.01)).toBe(1033);
    expect(shippingCostMxn(30)).toBe(5713);
  });

  it('matches workbook template one without a gift', () => {
    const { base } = quoteCrossBorder({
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
    expect(base.productCostMxn).toBeCloseTo(47.26, 5);
    expect(base.salePriceMxn).toBeCloseTo(164.421347191685, 8);
    expect(base.listPriceMxn).toBeCloseTo(328.84269438337, 8);
    expect(base.unitListPriceMxn).toBeCloseTo(228.84269438337, 8);
    expect(base.breakdown.shipping).toBe(35);
    expect(base.actualIncomeMxn).toBeCloseTo(79.0849793270105, 8);
  });

  it('makes the workbook gift fields effective as an explicit comparison', () => {
    const result = quoteCrossBorder({
      quantity: 1,
      productCostRmb: 15,
      targetMarginPct: 20,
      merchantDiscountPct: 50,
      newCustomerDiscountPct: 0,
      affiliateCommissionPct: 0,
      unitWeightKg: 0.2,
      giftWeightKg: 9,
      giftCostRmb: 30,
      advertisingPct: 0,
      buyerShippingPaidPerItemMxn: 50,
    });
    expect(result.withGift?.totalWeightKg).toBeCloseTo(9.2);
    expect(result.withGift?.breakdown.shipping).toBe(1813);
    expect(result.withGift?.breakdown.giftCost).toBeCloseTo(83.4);
  });

  it('matches workbook template two reverse cost example', () => {
    const result = reverseCrossBorderCost({
      quantity: 1,
      salePriceMxn: 42,
      targetMarginPct: 10,
      merchantDiscountPct: 50,
      newCustomerDiscountPct: 0,
      affiliateCommissionPct: 10,
      unitWeightKg: 0.62,
      advertisingPct: 0,
    });
    expect(result.listPriceMxn).toBe(84);
    expect(result.breakdown.shipping).toBe(126);
    expect(result.maxUnitProductCostMxn).toBeCloseTo(-94.8774157303371, 8);
    expect(result.targetNetProfitMxn).toBeCloseTo(4.2);
  });

  it('supports every local tax mode and workbook template three example', () => {
    expect(localTaxRatePct('中国营业执照+无税号')).toBe(36);
    expect(localTaxRatePct('中国营业执照+有税号')).toBe(18.5);
    expect(localTaxRatePct('墨西哥公司+有税号+本土银行')).toBe(10.5);
    const result = quoteLocal({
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
    expect(result.taxRatePct).toBe(10.5);
    expect(result.salePriceMxn).toBeCloseTo(129.038536395485, 8);
    expect(result.listPriceMxn).toBeCloseTo(143.376151550538, 8);
    expect(result.actualIncomeMxn).toBeCloseTo(61.8077072790969, 8);
    expect(result.netProfitMxn).toBeCloseTo(1.8077072790969, 8);
  });
});
