/**
 * FastMoss 其他类目销量榜采集（UI 翻页 + 读 DOM，不访问详情页、不手动调 API）
 *
 * 运行方式（在 ego-browser 内）：
 *   ego-browser nodejs < fastmoss_title_analysis/scripts/collect_fastmoss_categories.js
 *
 * 口径：周榜（date_type=2）date_value=2026-47（最近一个完整周；周数格式 YYYY-WW）
 * 类目：女装=2 / 鞋靴=6 / 厨房=11 / 宠物=17 / 玩具=19
 */
const { appendFile } = await import('node:fs/promises');

const RAW =
  '/Volumes/StudioData/code/source/github/echoTik2Miaoshou/fastmoss_title_analysis/raw/fastmoss_categories.jsonl';

const CATEGORIES = [
  { cid: 2, name: 'Womenswear & Underwear' },
  { cid: 6, name: 'Shoes' },
  { cid: 11, name: 'Kitchenware' },
  { cid: 17, name: 'Pet Supplies' },
  { cid: 19, name: 'Toys & Hobbies' },
];

const DATE_TYPE = 2;
const DATE_VALUE = '2026-47';
const MAX_PAGES = 10;

const SPACE_ID = 26; // 当前 FastMoss 任务空间

const task = await taskSpace(SPACE_ID);
const page = task.page('p1');

function extractRows() {
  return page.evaluate(() => {
    const trs = [...document.querySelectorAll('table tbody tr')].slice(1);
    return trs
      .map((tr, i) => {
        const tds = [...tr.querySelectorAll('td')];
        const productA = tds[1]?.querySelector('a[href*="/e-commerce/detail/"]');
        const heading = tds[1]?.querySelector('h1,h2,h3,h4,h5,h6,[class*="heading"],[class*="title"]');
        let title = (heading?.innerText || tds[1]?.innerText || '').trim().replace(/\s+/g, ' ');
        title = title.split(/Price\s*:/i)[0].trim();
        const shopText = (tds[3]?.innerText || '').trim().replace(/\s+/g, ' ');
        return {
          rank: i + 1,
          title,
          productId: productA?.href.match(/detail\/(\d+)/)?.[1] || '',
          shop: shopText.split(/Units\s*Sold/i)[0].trim(),
          category: (tds[4]?.innerText || '').trim(),
          unitsSold: (tds[6]?.innerText || '').trim(),
          growthRate: (tds[7]?.innerText || '').trim(),
          gmv: (tds[8]?.innerText || '').trim(),
          totalUnits: (tds[9]?.innerText || '').trim(),
        };
      })
      .filter((r) => r.title && r.productId);
  });
}

for (const cat of CATEGORIES) {
  let collected = 0;
  for (let pg = 1; pg <= MAX_PAGES; pg++) {
    const url = `https://www.fastmoss.com/e-commerce/saleslist?date_type=${DATE_TYPE}&date_value=${DATE_VALUE}&l1_cid=${cat.cid}&page=${pg}`;
    await page.goto(url);
    await page.waitForLoadState();
    await page.waitForTimeout(900 + Math.floor(Math.random() * 400));
    const rows = await extractRows();
    if (!rows.length) break;
    for (const r of rows) {
      await appendFile(
        RAW,
        JSON.stringify({
          ...r,
          category_l1_id: cat.cid,
          category_l1_name: cat.name,
          date_type: DATE_TYPE,
          date_value: DATE_VALUE,
          page: pg,
          collected_at: new Date().toISOString(),
        }) + '\n',
        'utf8',
      );
      collected++;
    }
    console.log(`[${cat.name}] page ${pg}: ${rows.length} rows (cumulative ${collected})`);
    if (rows.length < 10) break;
  }
  console.log(`== ${cat.name} done: ${collected} rows ==`);
}

console.log('ALL_DONE');
await task.finish({ keep: [] });
