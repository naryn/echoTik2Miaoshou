/**
 * 管理台 Vue 应用入口（独立扩展页面 manager.html）：挂载路由与全局状态 store
 */
import { createApp } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import App from './App.vue';
import Dashboard from './pages/Dashboard.vue';
import Selection from './pages/Selection.vue';
import CrossCategory from './pages/CrossCategory.vue';
import RankingCollector from './pages/RankingCollector.vue';
import ShopCollector from './pages/ShopCollector.vue';
import ShopList from './pages/ShopList.vue';
import RankingHistory from './pages/RankingHistory.vue';
import ProductList from './pages/ProductList.vue';
import BatchTasks from './pages/BatchTasks.vue';
import AttemptLog from './pages/AttemptLog.vue';
import Settings from './pages/Settings.vue';
import Pricing from './pages/Pricing.vue';
import SkuDictionary from './pages/SkuDictionary.vue';
import Opportunity from './pages/Opportunity.vue';
import ApiConfig from './pages/ApiConfig.vue';
import { initStore, store } from './store';
import './style.css';

/** 路由表（六个占位页面，完整实现由后续迭代完成） */
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', name: 'dashboard', component: Dashboard, meta: { title: '概览' } },
    { path: '/selection', name: 'selection', component: Selection, meta: { title: '选品' } },
    { path: '/cross-category', name: 'cross-category', component: CrossCategory, meta: { title: '跨类目选品' } },
    { path: '/ranking', name: 'ranking', component: RankingCollector, meta: { title: '榜单采集' } },
    { path: '/shop', name: 'shop', component: ShopCollector, meta: { title: '店铺抓取' } },
    { path: '/shops', name: 'shop-list', component: ShopList, meta: { title: '店铺库' } },
    { path: '/ranking-history', name: 'ranking-history', component: RankingHistory, meta: { title: '历史榜单' } },
    { path: '/products', name: 'products', component: ProductList, meta: { title: '商品列表' } },
    { path: '/pricing', name: 'pricing', component: Pricing, meta: { title: '定价' } },
    { path: '/sku-dictionary', name: 'sku-dictionary', component: SkuDictionary, meta: { title: 'SKU 词库' } },
    { path: '/opportunity', name: 'opportunity', component: Opportunity, meta: { title: '商机提报' } },
    { path: '/api-config', name: 'api-config', component: ApiConfig, meta: { title: '接口配置' } },
    { path: '/tasks', name: 'tasks', component: BatchTasks, meta: { title: '任务' } },
    { path: '/logs', name: 'logs', component: AttemptLog, meta: { title: '日志' } },
    { path: '/settings', name: 'settings', component: Settings, meta: { title: '设置' } },
  ],
});

// 选品/跨类目选品/商机提报仅管理员可见：非管理员访问时回退到概览页（导航已隐藏，此处兜底）
router.beforeEach((to) => {
  if (
    (to.path === '/selection' ||
      to.path === '/cross-category' ||
      to.path === '/opportunity' ||
      to.path === '/api-config') &&
    store.state?.role !== 'ADMIN'
  ) {
    return { path: '/' };
  }
});

/** 定时试运行触发：background 打开/刷新管理台时带上 autorun=1 */
const autoRunRequested = new URLSearchParams(location.search).get('autorun') === '1';

void initStore().then(async () => {
  createApp(App).use(router).mount('#app');
  if (autoRunRequested) {
    // 直接落到商机页；页面读取同一查询参数后自动以 dry-run 启动
    await router.replace('/opportunity').catch(() => undefined);
  }
});
