import { describe, expect, it } from 'vitest';
import {
  API_GROUP_LABELS,
  buildApiCatalog,
  groupApiCatalog,
  type ApiCatalogInput,
} from '@/modules/config/api-registry';

/** 默认输入：未配置任何模型/AppKey */
function input(overrides: Partial<ApiCatalogInput> = {}): ApiCatalogInput {
  return {
    llm: { base_url: '', model: '', embed_model: '', timeout_ms: 60_000 },
    localization: {
      api_mode: 'openai',
      base_url: '',
      api_key: '',
      model: '',
      temperature: 0.2,
      num_predict: 1000,
      timeout_ms: 180_000,
      system_prompt: '',
      user_prompt_template: '',
    },
    openapi: {
      app_key: '',
      app_secret: '',
      base_url: 'https://openapi-erp.91miaoshou.com',
      site: 'MX',
      timeout_ms: 20_000,
    },
    opportunity: { submitMode: 'dry-run', headerPolicy: 'none', dailyQuota: { PRODUCT: 5, KEYWORD: 10 } },
    serverEnv: 'prod',
    serverUrl: 'http://39.102.73.231:8010',
    ...overrides,
  };
}

describe('buildApiCatalog', () => {
  it('每个外部依赖都有使用模块与配置位置', () => {
    const entries = buildApiCatalog(input());
    expect(entries.length).toBeGreaterThanOrEqual(9);
    for (const entry of entries) {
      expect(entry.usedBy.length).toBeGreaterThan(0);
      expect(entry.configPath).toBeTruthy();
      expect(entry.baseUrl).toBeTruthy();
    }
    // id 唯一
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
  });

  it('未配置模型/AppKey 时标记未配置，页面桥与环境始终可用', () => {
    const entries = buildApiCatalog(input());
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('llm.score')?.configured).toBe(false);
    expect(byId.get('llm.embed')?.configured).toBe(false);
    expect(byId.get('llm.translate')?.configured).toBe(false);
    expect(byId.get('miaoshou.openapi')?.configured).toBe(false);
    expect(byId.get('miaoshou.web')?.configured).toBe(true);
    expect(byId.get('server.api')?.configured).toBe(true);
  });

  it('填好模型与 AppKey 后标记已配置，并反映提报模式', () => {
    const catalog = buildApiCatalog(
      input({
        llm: { base_url: 'http://127.0.0.1:11434', model: 'qwen3.8:27b-mlx', embed_model: 'bge-m3', timeout_ms: 60_000 },
        localization: {
          ...input().localization,
          base_url: 'http://127.0.0.1:8000/v1',
          model: 'gpt-6-mini',
        },
        openapi: { ...input().openapi, app_key: 'ak', app_secret: 'as' },
        opportunity: { submitMode: 'live', headerPolicy: 'replay', dailyQuota: { PRODUCT: 3, KEYWORD: 8 } },
      }),
    );
    const byId = new Map(catalog.map((entry) => [entry.id, entry]));
    expect(byId.get('llm.score')?.configured).toBe(true);
    expect(byId.get('llm.embed')?.model).toBe('bge-m3');
    expect(byId.get('miaoshou.openapi')?.credential).toContain('已配置');
    expect(byId.get('miaoshou.submit')?.note).toContain('live');
    expect(byId.get('miaoshou.submit')?.note).toContain('PRODUCT 3');
  });

  it('开发环境展示本地服务端地址', () => {
    const catalog = buildApiCatalog(
      input({ serverEnv: 'dev', serverUrl: 'http://localhost:9988' }),
    );
    const server = catalog.find((entry) => entry.id === 'server.api');
    expect(server?.baseUrl).toBe('http://localhost:9988');
    expect(server?.configPath).toContain('开发');
  });
});

describe('groupApiCatalog', () => {
  it('按分组归并且不丢条目', () => {
    const entries = buildApiCatalog(input());
    const sections = groupApiCatalog(entries);
    expect(sections.map((section) => section.group)).toEqual(['llm', 'miaoshou', 'platform', 'server']);
    const total = sections.reduce((sum, section) => sum + section.items.length, 0);
    expect(total).toBe(entries.length);
    for (const section of sections) {
      expect(section.label).toBe(API_GROUP_LABELS[section.group]);
    }
  });
});
