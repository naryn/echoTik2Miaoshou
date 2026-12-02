<script setup lang="ts">
/**
 * SKU 词库：沉淀编辑页翻译产生的「维度 / 原值 / 译文」，
 * 支持搜索、导出为可直接回填的 TS 词典片段。
 */
import { computed, onMounted, ref } from 'vue';
import {
  clearSkuTerms,
  exportGeneralDictionary,
  exportScopedDictionary,
  loadSkuTerms,
  parseSkuTermsJson,
  saveSkuTerms,
  skuTermsToJson,
} from '@/modules/miaoshou/sku-terms';
import {
  clearLocalizationHistory,
  loadLocalizationHistory,
} from '@/modules/miaoshou/localization-history';
import {
  LOCALIZATION_PROMPT_PLACEHOLDERS,
  LOCALIZATION_SYSTEM_PROMPT,
  LOCALIZATION_USER_PROMPT_TEMPLATE,
} from '@/modules/miaoshou/product-localization';
import {
  DEFAULT_LOCALIZATION_LLM_CONFIG,
  loadLocalizationConfig,
  storageSet,
  type LocalizationHistoryEntry,
  type SkuTermRecord,
} from '@/modules/storage';
import type { LocalizationLlmConfig } from '@/shared/types';
import { sendMsg } from '@/shared/messaging';

const terms = ref<SkuTermRecord[]>([]);
/** 词库 JSON 编辑区内容 */
const skuJson = ref('');
/** 编辑区是否已保存（内容与已落库不同则为 true） */
const skuDirty = ref(false);
const busy = ref(false);
const notice = ref('');
const history = ref<LocalizationHistoryEntry[]>([]);
const expandedId = ref('');
/** 本地化翻译模型配置（地址/模型/采样参数/提示词） */
const localize = ref<LocalizationLlmConfig>({ ...DEFAULT_LOCALIZATION_LLM_CONFIG });
const localizeNotice = ref('');
const localizeTesting = ref(false);
/** 支持的用户提示词占位符提示文案 */
const placeholderHint = LOCALIZATION_PROMPT_PLACEHOLDERS.join(' ');

/** LLM 生成（词典未命中）的条数 */
const llmCount = computed(() => terms.value.filter((t) => t.fromLlm).length);

async function refresh(): Promise<void> {
  busy.value = true;
  try {
    terms.value = await loadSkuTerms();
    skuJson.value = await skuTermsToJson();
    skuDirty.value = false;
    history.value = await loadLocalizationHistory();
    localize.value = await loadLocalizationConfig();
  } finally {
    busy.value = false;
  }
}

/** 保存本地化模型配置 */
async function saveLocalizeConfig(): Promise<void> {
  await storageSet('localization_config', { ...localize.value });
  localizeNotice.value = '已保存，下次翻译立即生效';
}

/** 恢复默认（需再点保存才落库） */
function resetLocalizeConfig(): void {
  localize.value = { ...DEFAULT_LOCALIZATION_LLM_CONFIG };
  localizeNotice.value = '已恢复默认值，点「保存配置」后生效';
}

/** 载入内置提示词便于二次编辑 */
function fillSystemPrompt(): void {
  localize.value.system_prompt = LOCALIZATION_SYSTEM_PROMPT;
}

function fillUserPrompt(): void {
  localize.value.user_prompt_template = LOCALIZATION_USER_PROMPT_TEMPLATE;
}

/** 测试本地化模型连接（按当前配置的协议/地址/模型） */
async function testLocalize(): Promise<void> {
  localizeTesting.value = true;
  localizeNotice.value = '模型连接测试中…';
  try {
    const res = await sendMsg('productLocalize.test', undefined);
    localizeNotice.value = res.connected
      ? `已连接 ${res.model}（${res.ms}ms）`
      : `模型不可用：${res.error ?? '未知原因'}`;
  } catch (e) {
    localizeNotice.value = `测试失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    localizeTesting.value = false;
  }
}

async function onClearHistory(): Promise<void> {
  if (!window.confirm('确定清空翻译历史？词库沉淀不会受影响。')) return;
  await clearLocalizationHistory();
  await refresh();
  notice.value = '翻译历史已清空';
}

function downloadHistory(): void {
  if (!history.value.length) {
    notice.value = '暂无翻译历史';
    return;
  }
  const blob = new Blob([JSON.stringify(history.value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `localization-history-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function copyText(text: string, label: string): Promise<void> {
  if (!text) {
    notice.value = '暂无可导出的词条';
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    notice.value = `${label}已复制到剪贴板`;
  } catch (e) {
    notice.value = `复制失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function copyGeneral(): Promise<void> {
  await copyText(await exportGeneralDictionary(), '通用词典片段');
}

async function copyScoped(): Promise<void> {
  await copyText(await exportScopedDictionary(), '维度覆盖词典片段');
}

function markSkuDirty(): void {
  skuDirty.value = true;
}

/** 校验并保存整库词条 */
async function onSaveSkuTerms(): Promise<void> {
  const { drafts, errors, warnings } = parseSkuTermsJson(skuJson.value);
  if (errors.length) {
    notice.value = `保存失败：${errors.slice(0, 3).join('；')}${errors.length > 3 ? ` 等 ${errors.length} 处` : ''}`;
    return;
  }
  const total = await saveSkuTerms(drafts);
  await refresh();
  notice.value = `已保存 ${total} 条${warnings.length ? `（${warnings.join('；')}）` : ''}`;
}

/** 仅格式化编辑区文本，不落库 */
function formatSkuJson(): void {
  const { drafts, errors } = parseSkuTermsJson(skuJson.value);
  if (errors.length) {
    notice.value = `格式化失败：${errors.slice(0, 3).join('；')}`;
    return;
  }
  skuJson.value = JSON.stringify(drafts, null, 2);
  skuDirty.value = true;
  notice.value = '已格式化，点「保存词库」后生效';
}

function downloadJson(): void {
  const blob = new Blob([skuJson.value], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sku-terms-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function onClear(): Promise<void> {
  if (!window.confirm('确定清空已沉淀的 SKU 术语？此操作不可恢复。')) return;
  await clearSkuTerms();
  await refresh();
  notice.value = '已清空';
}

onMounted(refresh);
</script>

<template>
  <div class="card config">
    <h3>本地化翻译模型</h3>
    <p class="hint">
      编辑页「本地化翻译」使用的模型与提示词。默认走本机 sub2api（http://127.0.0.1:8090/v1，
      Key 必须是 sk- 开头，模型 gpt-6），地址需带 /v1，也可切回 Ollama。提示词留空时使用内置默认，保存后下次翻译立即生效。
    </p>
    <div class="form-grid">
      <label>
        <span>接口协议</span>
        <select v-model="localize.api_mode">
          <option value="openai">OpenAI 兼容（sub2api 网关）</option>
          <option value="ollama">Ollama 本地</option>
        </select>
      </label>
      <label>
        <span>服务地址</span>
        <input
          v-model="localize.base_url"
          class="mono"
          :placeholder="
            localize.api_mode === 'openai'
              ? '留空用默认 http://127.0.0.1:8090/v1'
              : '留空沿用全局，如 http://127.0.0.1:11434'
          "
        />
      </label>
      <label>
        <span>API Key</span>
        <input
          v-model="localize.api_key"
          type="password"
          class="mono"
          placeholder="OpenAI 兼容接口的 Bearer Key（Ollama 忽略）"
        />
      </label>
      <label>
        <span>模型</span>
        <input
          v-model="localize.model"
          class="mono"
          :placeholder="
            localize.api_mode === 'openai' ? '如 gpt-6' : '留空自动挑选本机模型'
          "
        />
      </label>
      <label>
        <span>温度 (0–2)</span>
        <input v-model.number="localize.temperature" type="number" min="0" max="2" step="0.1" />
      </label>
      <label>
        <span>最大输出 token</span>
        <input v-model.number="localize.num_predict" type="number" min="256" step="128" />
      </label>
      <label>
        <span>超时 (ms)</span>
        <input v-model.number="localize.timeout_ms" type="number" min="5000" step="1000" />
      </label>
    </div>

    <label class="field">
      <span>
        系统提示词
        <button class="link" @click="fillSystemPrompt">载入默认</button>
      </span>
      <textarea v-model="localize.system_prompt" rows="3" placeholder="留空使用内置默认系统提示词" />
    </label>

    <label class="field">
      <span>
        用户提示词模板
        <button class="link" @click="fillUserPrompt">载入默认</button>
      </span>
      <textarea v-model="localize.user_prompt_template" rows="12" class="mono" placeholder="留空使用内置默认模板" />
    </label>
    <p class="hint">
      可用占位符：<code>{{ placeholderHint }}</code>，未识别的占位符会原样保留。
    </p>

    <div class="btn-row">
      <button @click="saveLocalizeConfig">保存配置</button>
      <button :disabled="localizeTesting" @click="testLocalize">测试连接</button>
      <button @click="resetLocalizeConfig">恢复默认</button>
    </div>
    <p v-if="localizeNotice" class="hint">{{ localizeNotice }}</p>
  </div>

  <div class="card">
    <h3>SKU 词库沉淀</h3>
    <p class="hint">
      每次在妙手编辑页点「本地化翻译」，规格值都会累积到这里。共 {{ terms.length }} 条，其中
      LLM 生成 {{ llmCount }} 条。下方为整库 JSON，可直接增删改：
      <code>{ dimension, source, target }</code>，维度 + 原文唯一。审校后保存，或复制下方片段回填到
      <code>SKU_VALUE_DICTIONARY</code> / <code>SKU_VALUE_DICTIONARY_BY_ATTRIBUTE</code>。
    </p>
    <div class="btn-row">
      <button :disabled="busy" @click="refresh">重新载入</button>
      <button @click="formatSkuJson">格式化</button>
      <button @click="onSaveSkuTerms">保存词库</button>
      <button @click="downloadJson">下载 JSON</button>
      <button @click="copyGeneral">复制通用词典</button>
      <button @click="copyScoped">复制维度词典</button>
      <button class="danger" @click="onClear">清空</button>
    </div>
    <p v-if="notice" class="hint">{{ notice }}</p>
    <p v-if="skuDirty" class="hint warn">编辑区有未保存的改动，点「保存词库」写入本地词库。</p>

    <textarea
      v-model="skuJson"
      class="mono sku-editor"
      rows="18"
      spellcheck="false"
      placeholder='[{ "dimension": "颜色", "source": "红色", "target": "Rojo" }]'
      @input="markSkuDirty"
    />
  </div>

  <div class="card history">
    <h3>翻译历史</h3>
    <p class="hint">
      每次翻译成功后的标题对照与 SKU 术语，保留最近 100 条，可作为词库提炼的溯源素材。点击行查看明细。
    </p>
    <div class="btn-row">
      <button :disabled="busy" @click="refresh">刷新</button>
      <button @click="downloadHistory">导出 JSON</button>
      <button class="danger" @click="onClearHistory">清空历史</button>
    </div>

    <table class="list">
      <thead>
        <tr>
          <th>时间</th>
          <th>原标题</th>
          <th>西语标题</th>
          <th>SKU</th>
          <th>警告</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="h in history" :key="h.id">
          <tr class="row" @click="expandedId = expandedId === h.id ? '' : h.id">
            <td>{{ new Date(h.at).toLocaleString() }}</td>
            <td>{{ h.titleZh }}</td>
            <td>{{ h.titleEs }}</td>
            <td>{{ h.terms.length }}</td>
            <td>{{ h.warnings.length }}</td>
          </tr>
          <tr v-if="expandedId === h.id">
            <td colspan="5" class="detail">
              <div v-for="t in h.terms" :key="`${t.dimension}|${t.source}`">
                {{ t.dimension }}：{{ t.source }} → {{ t.target }}
              </div>
              <div v-if="!h.terms.length">无 SKU 术语</div>
            </td>
          </tr>
        </template>
        <tr v-if="!history.length">
          <td colspan="5">暂无翻译历史。</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.hint {
  font-size: 12px;
  color: #6b7280;
  margin: 0 0 10px;
  line-height: 1.6;
}
.hint code {
  background: #f3f4f6;
  padding: 1px 5px;
  border-radius: 4px;
}
.hint.warn {
  color: #b45309;
}
.sku-editor {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.6;
  resize: vertical;
}
.btn-row input {
  padding: 4px 8px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 12px;
  min-width: 200px;
}
button.danger {
  color: #b91c1c;
}
.history {
  margin-top: 16px;
}
.config .form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}
.config label {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: #4b5563;
}
.config label > span {
  display: flex;
  align-items: center;
  gap: 6px;
}
.config input,
.config select,
.config textarea {
  padding: 5px 8px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 12px;
  background: #fff;
  width: 100%;
  box-sizing: border-box;
}
.config textarea {
  resize: vertical;
  line-height: 1.6;
}
.config .field {
  margin-bottom: 10px;
}
tr.row {
  cursor: pointer;
}
tr.row:hover td {
  background: #f8fafc;
}
td.detail {
  background: #fbfdff;
  font-size: 12px;
  color: #475569;
  line-height: 1.8;
  max-height: 260px;
  overflow: auto;
}
</style>
