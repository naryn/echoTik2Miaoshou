<!--
  接口配置页：把所有外部接口集中到一处，并标明每个接口给哪些模块使用。

  清单来自 `modules/config/api-registry.ts`（唯一事实来源），本页只负责：
  - 渲染接口清单（地址 / 模型 / 凭证状态 / 使用模块 / 配置位置）
  - 直接编辑三组可配置项：模型、商品本地化、妙手开放平台、提报写入
-->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { sendMsg } from '@/shared/messaging';
import {
  DEV_SERVER_URL,
  FIXED_SERVER_URL,
  loadLocalizationConfig,
  loadMiaoshouOpenApiConfig,
  saveMiaoshouOpenApiConfig,
  storageGet,
  storageSet,
} from '@/modules/storage';
import type {
  LlmConfig,
  LocalizationLlmConfig,
  MiaoshouOpenApiConfig,
  OpportunityConfig,
} from '@/shared/types/opportunity';
import {
  buildApiCatalog,
  groupApiCatalog,
  type ApiCatalogEntry,
} from '@/modules/config/api-registry';

/** 模型配置（打分 / 聚类 / 跨类目） */
const llm = ref<LlmConfig>({
  base_url: 'http://127.0.0.1:11434',
  model: '',
  embed_model: '',
  timeout_ms: 60_000,
});
/** 商品本地化配置 */
const localize = ref<LocalizationLlmConfig>({
  api_mode: 'openai',
  base_url: '',
  api_key: '',
  model: '',
  temperature: 0.2,
  num_predict: 3200,
  timeout_ms: 180_000,
  system_prompt: '',
  user_prompt_template: '',
});
/** 妙手开放平台配置 */
const openapi = ref<MiaoshouOpenApiConfig>({
  app_key: '',
  app_secret: '',
  base_url: 'https://openapi-erp.91miaoshou.com',
  site: 'MX',
  timeout_ms: 20_000,
});
/** 商机提报配置（只编辑写入相关的四个字段，其余保持原样） */
const opportunity = ref<Pick<OpportunityConfig, 'submitMode' | 'headerPolicy' | 'dailyQuota'> & {
  dryRun?: boolean;
}>({ submitMode: 'dry-run', headerPolicy: 'none', dailyQuota: { PRODUCT: 5, KEYWORD: 10 } });
/** 服务端环境 */
const serverEnv = ref<'prod' | 'dev'>('prod');
const serverUrl = ref('');

const feedback = ref<string | null>(null);
const errorText = ref<string | null>(null);
const testing = ref<string | null>(null);
const testResult = ref<Record<string, string>>({});

/** 接口清单 */
const catalog = computed<ApiCatalogEntry[]>(() =>
  buildApiCatalog({
    llm: llm.value,
    localization: localize.value,
    openapi: openapi.value,
    opportunity: {
      submitMode: opportunity.value.submitMode,
      headerPolicy: opportunity.value.headerPolicy,
      dailyQuota: opportunity.value.dailyQuota,
    },
    serverEnv: serverEnv.value,
    serverUrl: serverUrl.value,
  }),
);
/** 分组渲染 */
const sections = computed(() => groupApiCatalog(catalog.value));

/** 统一给出结果提示 */
function notify(message: string): void {
  errorText.value = null;
  feedback.value = message;
}

/** 统一错误提示 */
function fail(error: unknown): void {
  feedback.value = null;
  errorText.value = (error as Error)?.message ?? String(error);
}

/** 读取全部配置 */
async function loadAll(): Promise<void> {
  const [llmConfig, localizationConfig, opportunityConfig, env] = await Promise.all([
    storageGet('llm_config'),
    loadLocalizationConfig(),
    storageGet('opportunity_config'),
    storageGet('server_env'),
  ]);
  llm.value = { ...llm.value, ...llmConfig };
  localize.value = localizationConfig;
  openapi.value = { ...(await loadMiaoshouOpenApiConfig()) };
  opportunity.value = {
    submitMode: opportunityConfig.submitMode ?? (opportunityConfig.dryRun ? 'dry-run' : 'live'),
    headerPolicy: opportunityConfig.headerPolicy ?? 'none',
    dailyQuota: opportunityConfig.dailyQuota ?? { PRODUCT: 5, KEYWORD: 10 },
  };
  serverEnv.value = env;
  serverUrl.value = env === 'dev' ? DEV_SERVER_URL : FIXED_SERVER_URL;
}

/** 保存模型配置 */
async function saveLlm(): Promise<void> {
  try {
    await storageSet('llm_config', { ...llm.value });
    notify('模型配置已保存（打分/聚类下次调用立即生效）。');
  } catch (e) {
    fail(e);
  }
}

/** 测试模型连接 */
async function testLlm(): Promise<void> {
  testing.value = 'llm';
  try {
    const res = await sendMsg('opportunity.llmTest', { config: { ...llm.value } });
    testResult.value = {
      ...testResult.value,
      llm: res.connected ? `已连接 ${res.model}（${res.ms} ms）` : `失败：${res.error ?? '未知错误'}`,
    };
  } catch (e) {
    fail(e);
  } finally {
    testing.value = null;
  }
}

/** 保存本地化配置 */
async function saveLocalize(): Promise<void> {
  try {
    await storageSet('localization_config', { ...localize.value });
    notify('商品本地化配置已保存。');
  } catch (e) {
    fail(e);
  }
}

/** 测试本地化模型 */
async function testLocalize(): Promise<void> {
  testing.value = 'localize';
  try {
    const res = await sendMsg('productLocalize.test', undefined);
    testResult.value = {
      ...testResult.value,
      localize: res.connected ? `已连接 ${res.model}（${res.ms} ms）` : `失败：${res.error ?? '未知错误'}`,
    };
  } catch (e) {
    fail(e);
  } finally {
    testing.value = null;
  }
}

/** 保存开放平台配置 */
async function saveOpenApi(): Promise<void> {
  try {
    await saveMiaoshouOpenApiConfig({ ...openapi.value });
    notify('妙手开放平台配置已保存（仅本机）。');
  } catch (e) {
    fail(e);
  }
}

/** 测试开放平台店铺接口 */
async function testOpenApi(): Promise<void> {
  testing.value = 'openapi';
  try {
    const res = await sendMsg('miaoshou.testOpenApi', undefined);
    testResult.value = {
      ...testResult.value,
      openapi: `店铺接口可用，返回 ${res.shops} 个店铺`,
    };
  } catch (e) {
    fail(e);
  } finally {
    testing.value = null;
  }
}

/** 保存提报写入配置（合并到完整 opportunity_config） */
async function saveOpportunity(): Promise<void> {
  try {
    const current = await storageGet('opportunity_config');
    const next = {
      ...current,
      submitMode: opportunity.value.submitMode,
      headerPolicy: opportunity.value.headerPolicy,
      dailyQuota: opportunity.value.dailyQuota,
      // 兼容旧字段：live 之外都视为试运行
      dryRun: opportunity.value.submitMode !== 'live',
    };
    await storageSet('opportunity_config', next);
    notify('提报写入配置已保存；live 模式在「商机提报」页每轮仍需二次确认。');
  } catch (e) {
    fail(e);
  }
}

onMounted(async () => {
  try {
    await loadAll();
  } catch (e) {
    fail(e);
  }
});
</script>

<template>
  <div>
    <div v-if="errorText" class="alert-bar err">{{ errorText }}</div>
    <div v-if="feedback" class="alert-bar" style="background:#f0fdf4;border-color:#bbf7d0;color:#166534">{{ feedback }}</div>

    <div class="card">
      <h3>接口总览<span class="muted small">每个外部接口只在这里登记，标注使用模块与配置位置</span></h3>
      <div v-for="section in sections" :key="section.group" style="margin-bottom: 14px">
        <div class="small" style="font-weight: 600; margin-bottom: 6px">{{ section.label }}</div>
        <table class="small" style="width: 100%; border-collapse: collapse">
          <thead>
            <tr class="muted" style="text-align: left">
              <th style="padding: 4px 6px">接口</th>
              <th style="padding: 4px 6px">地址 / 模型</th>
              <th style="padding: 4px 6px">凭证</th>
              <th style="padding: 4px 6px">使用模块</th>
              <th style="padding: 4px 6px">配置位置</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in section.items" :key="entry.id" style="vertical-align: top; border-top: 1px solid #f1f5f9">
              <td style="padding: 6px">
                <div>{{ entry.label }}</div>
                <div class="mono muted" style="font-size: 11px">{{ entry.id }}</div>
              </td>
              <td style="padding: 6px">
                <div class="mono" style="word-break: break-all">{{ entry.baseUrl }}</div>
                <div v-if="entry.model" class="muted">模型：{{ entry.model }}</div>
                <div v-if="entry.note" class="muted" style="font-size: 11px">{{ entry.note }}</div>
              </td>
              <td style="padding: 6px">{{ entry.credential ?? '—' }}</td>
              <td style="padding: 6px">
                <div v-for="module in entry.usedBy" :key="module" class="muted">· {{ module }}</div>
              </td>
              <td style="padding: 6px">
                <div class="mono" style="font-size: 11px">{{ entry.configPath }}</div>
                <span :class="entry.configured ? 'badge ok' : 'badge warn'">
                  {{ entry.configured ? '已配置' : '未配置' }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h3>模型（打分 / 聚类 / 跨类目判断）<span class="muted small">llm_config</span></h3>
      <div class="form-row">
        <label>Base URL</label>
        <input v-model="llm.base_url" type="text" class="mono" placeholder="http://127.0.0.1:11434" />
        <label>超时(ms)</label>
        <input v-model.number="llm.timeout_ms" type="number" min="1000" style="max-width: 110px" />
      </div>
      <div class="form-row">
        <label>打分模型</label>
        <input v-model="llm.model" type="text" placeholder="qwen3.8:27b-mlx" />
        <label>向量模型</label>
        <input v-model="llm.embed_model" type="text" placeholder="bge-m3" />
      </div>
      <div class="btn-row">
        <button class="act" @click="saveLlm">保存</button>
        <button class="act" :disabled="testing === 'llm'" @click="testLlm">
          {{ testing === 'llm' ? '测试中…' : '测试连接' }}
        </button>
        <span v-if="testResult.llm" class="small muted">{{ testResult.llm }}</span>
      </div>
    </div>

    <div class="card">
      <h3>商品本地化 / 类目适配<span class="muted small">localization_config</span></h3>
      <div class="form-row">
        <label>协议</label>
        <select v-model="localize.api_mode">
          <option value="openai">OpenAI 兼容</option>
          <option value="ollama">Ollama</option>
        </select>
        <label>Base URL</label>
        <input v-model="localize.base_url" type="text" class="mono" placeholder="http://127.0.0.1:8090/v1" />
      </div>
      <div class="form-row">
        <label>API Key</label>
        <input v-model="localize.api_key" type="password" placeholder="openai 模式必填" />
        <label>模型</label>
        <input v-model="localize.model" type="text" placeholder="gpt-6 / 留空自动选择" />
        <label>超时(ms)</label>
        <input v-model.number="localize.timeout_ms" type="number" min="1000" style="max-width: 120px" />
      </div>
      <div class="btn-row">
        <button class="act" @click="saveLocalize">保存</button>
        <button class="act" :disabled="testing === 'localize'" @click="testLocalize">
          {{ testing === 'localize' ? '测试中…' : '测试连接' }}
        </button>
        <span v-if="testResult.localize" class="small muted">{{ testResult.localize }}</span>
      </div>
    </div>

    <div class="card">
      <h3>妙手开放平台（AppKey）<span class="muted small">miaoshou_openapi_config</span></h3>
      <div class="form-row">
        <label>AppKey</label>
        <input v-model="openapi.app_key" type="text" placeholder="ak_..." />
        <label>AppSecret</label>
        <input v-model="openapi.app_secret" type="password" placeholder="as_..." />
      </div>
      <div class="form-row">
        <label>Base URL</label>
        <input v-model="openapi.base_url" type="text" class="mono" />
        <label>站点</label>
        <input v-model="openapi.site" type="text" style="max-width: 80px" />
      </div>
      <div class="btn-row">
        <button class="act" @click="saveOpenApi">保存</button>
        <button class="act" :disabled="testing === 'openapi'" @click="testOpenApi">
          {{ testing === 'openapi' ? '测试中…' : '测试店铺接口' }}
        </button>
        <span v-if="testResult.openapi" class="small muted">{{ testResult.openapi }}</span>
      </div>
      <p class="small muted" style="margin-bottom: 0">AppSecret 仅保存在本机，不会上传；请勿截图分享。</p>
    </div>

    <div class="card">
      <h3>提报写入<span class="muted small">opportunity_config</span></h3>
      <div class="form-row">
        <label>模式</label>
        <select v-model="opportunity.submitMode">
          <option value="off">关闭提报</option>
          <option value="dry-run">试运行（只出清单）</option>
          <option value="live">真实提报（每轮确认）</option>
        </select>
        <label>写入头策略</label>
        <select v-model="opportunity.headerPolicy">
          <option value="none">none（只发 content-type）</option>
          <option value="replay">replay（复刻录制头）</option>
        </select>
      </div>
      <div class="form-row">
        <label>每日上限 PRODUCT</label>
        <input v-model.number="opportunity.dailyQuota!.PRODUCT" type="number" min="0" style="max-width: 90px" />
        <label>KEYWORD</label>
        <input v-model.number="opportunity.dailyQuota!.KEYWORD" type="number" min="0" style="max-width: 90px" />
      </div>
      <div class="btn-row">
        <button class="act" @click="saveOpportunity">保存</button>
        <RouterLink to="/opportunity" class="small">去「商机提报」运行 →</RouterLink>
      </div>
    </div>

    <div class="card">
      <h3>业务服务端与登录态</h3>
      <p class="small muted" style="margin-bottom: 4px">
        服务端环境：<span class="mono">{{ serverEnv === 'dev' ? '开发' : '正式' }} · {{ serverUrl }}</span>
        ，切换在「设置 › 服务环境」。
      </p>
      <p class="small muted" style="margin-bottom: 0">
        妙手 / EchoTik / FastMoss 的接口凭证都是浏览器登录态，插件不读取也不导出 Cookie。
      </p>
    </div>
  </div>
</template>
