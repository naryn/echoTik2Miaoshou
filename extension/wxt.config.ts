import { defineConfig } from 'wxt';
import vue from '@wxt-dev/module-vue';

/**
 * WXT 工程配置：MV3、权限最小化、入口与产出目录
 */
export default defineConfig({
  srcDir: 'src',
  outDir: '.output',
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'TK 采集助手',
    version: '0.3.0',
    description: 'EchoTik 榜单采集并联动 TikTok/妙手 ERP 的浏览器端工具',
    minimum_chrome_version: '120',
    permissions: [
      'storage',
      'tabs',
      'scripting',
      'alarms',
      'notifications',
      'system.display',
      // 去掉扩展直连本地 Ollama 时携带的 Origin 头（Ollama 默认只放行 localhost，否则 403）
      'declarativeNetRequestWithHostAccess',
    ],
    host_permissions: [
      'https://echotik.live/*',
      'https://*.echotik.live/*',
      'https://*.ttcdn-us.com/*',
      'https://*.tiktokcdn.com/*',
      'https://*.tiktokcdn-us.com/*',
      'https://www.tiktok.com/*',
      'https://shop.tiktok.com/*',
      'http://localhost:8000/*',
      'http://localhost:8001/*',
      // 本地开发服务端（设置页「开发」环境）
      'http://localhost:9988/*',
      'http://127.0.0.1:9988/*',
      // 紫鸟浏览器远程调试端口（商机中心 CDP 同步）
      'http://127.0.0.1:9222/*',
      // 全站图片收集：任意网页图片右上角上传按钮所需的下载权限
      '<all_urls>',
    ],
    icons: {
      16: 'icons/icon-16.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
    action: {
      default_title: 'TK 采集助手',
      default_icon: {
        16: 'icons/icon-16.png',
        48: 'icons/icon-48.png',
        128: 'icons/icon-128.png',
      },
    },
  },
});
