/**
 * 本地 LLM（Ollama）客户端与商机匹配打分链路。
 *
 * 协议：`POST {base}/api/chat`，`stream:false`、`format:'json'`、`think:false`、`temperature:0`；
 * 向量：`POST {base}/api/embed`（默认 bge-m3）。
 *
 * 提示词是 2026-11-26 用 419 条真实提报记录校准的 v7（四步结构 + evidence 原文 + 节庆词典 + 二段复核），
 * 改动前请先跑真值集回测，否则准确率会明显下降。
 */
import type {
  LlmConfig,
  MatchCandidate,
  OpportunityBrief,
  ScoreResult,
  ScoredCandidate,
} from '@/shared/types/opportunity';
import { cosine } from '@/modules/miaoshou/opportunity-match';
import {
  evidenceValid,
  festivalMismatch,
  lexicalScore,
  pickDiverse,
} from '@/modules/miaoshou/opportunity-match';
import { OPPORTUNITY_SHOTS } from './shots';

/** 单批候选数（校准值：批越大越容易漏项/放宽标准） */
export const SCORE_BATCH_SIZE = 8;
/** 复核批次大小：小批输出，避免 token 截断导致缺项 */
export const VERIFY_BATCH_SIZE = 8;
/** 向量召回条数（只负责不漏，排序以 LLM 分为准） */
export const PREFILTER_TOP_K = 12;
/** 提报门槛 */
export const DEFAULT_MIN_SCORE = 60;
/** 分数缓存版本：提示词或打分规则变更时递增，旧缓存自动失效 */
export const SCORE_PROMPT_VERSION = 'v7';

/** 聊天消息 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 请求超时（毫秒），可被 LlmConfig.timeout_ms 覆盖 */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Ollama 请求原始 JSON */
async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从模型输出里提取 JSON：剥离 ```json 围栏，失败时截取首个 `{...}` / `[...]`
 * @param text 模型原始输出
 */
export function extractJson(text: string): unknown {
  if (!text) return null;
  let body = String(text).trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  // 部分订阅转 API 网关会给 JSON 包一层 <escape> 标签
  body = body.replace(/<\/?escape>/gi, '').trim();
  try {
    return JSON.parse(body);
  } catch {
    // 继续尝试截取
  }
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const start = body.indexOf(open);
    const end = body.lastIndexOf(close);
    if (start >= 0 && end > start) {
      const slice = body.slice(start, end + 1);
      for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
        try {
          return JSON.parse(candidate);
        } catch {
          // 忽略，尝试下一种
        }
      }
    }
  }
  return null;
}

/** `/api/chat` 调用选项 */
export interface ChatJsonOptions {
  /** 采样温度，默认 0（确定性打分） */
  temperature?: number;
}

/**
 * 调用 `/api/chat` 并解析 JSON（失败重试 1 次）
 * @param config LLM 配置
 * @param messages 消息
 * @param numPredict 输出 token 上限
 * @param options 采样选项
 */
export async function chatJson(
  config: LlmConfig,
  messages: ChatMessage[],
  numPredict = 1000,
  options: ChatJsonOptions = {},
): Promise<unknown> {
  const timeoutMs = config.timeout_ms || DEFAULT_TIMEOUT_MS;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await postJson(
        config.base_url,
        '/api/chat',
        {
          model: config.model,
          messages,
          stream: false,
          format: 'json',
          think: false,
          options: { temperature: options.temperature ?? 0, num_predict: numPredict },
        },
        timeoutMs,
      );
      const message = (res.message ?? {}) as Record<string, unknown>;
      const parsed = extractJson(String(message.content ?? ''));
      if (parsed) return parsed;
      lastError = new Error('模型返回不是合法 JSON');
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('LLM 调用失败');
}

/**
 * OpenAI 兼容网关配置（本地 sub2api / chatgpt2api 等订阅转 API 服务）
 */
export interface OpenAIChatConfig {
  /** 服务地址，需带 /v1 */
  base_url: string;
  /** Bearer 鉴权 Key，留空则不发送 Authorization */
  api_key: string;
  model: string;
  timeout_ms: number;
}

/**
 * 调用 OpenAI 兼容 `/chat/completions` 并解析 JSON（失败重试 1 次）。
 * 用 `response_format: json_object` 约束输出；网关不支持时由调用方降级。
 * @param config 网关配置
 * @param messages 消息
 * @param maxTokens 输出 token 上限
 * @param options 采样选项
 */
export async function chatJsonOpenAI(
  config: OpenAIChatConfig,
  messages: ChatMessage[],
  maxTokens = 1000,
  options: ChatJsonOptions = {},
): Promise<unknown> {
  const timeoutMs = config.timeout_ms || DEFAULT_TIMEOUT_MS;
  const url = `${config.base_url.replace(/\/$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.api_key.trim()) headers.Authorization = `Bearer ${config.api_key.trim()}`;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages,
          stream: false,
          temperature: options.temperature ?? 0,
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        // 带上网关返回的错误描述（如 Invalid API key / model_not_found），便于定位 401/404
        const detail = await res
          .text()
          .then((body) => {
            try {
              const error = (JSON.parse(body) as { error?: { message?: string } }).error;
              return error?.message ?? body;
            } catch {
              return body;
            }
          })
          .catch(() => '');
        const suffix = detail.trim() ? `：${detail.trim().slice(0, 200)}` : '';
        throw new Error(`OpenAI 兼容接口 HTTP ${res.status}${suffix}`);
      }
      const data = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const content = data.choices?.[0]?.message?.content;
      const text = Array.isArray(content)
        ? (content as { text?: string }[]).map((part) => part.text ?? '').join('')
        : String(content ?? '');
      const parsed = extractJson(text);
      if (parsed) return parsed;
      lastError = new Error('模型返回不是合法 JSON');
    } catch (e) {
      lastError = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('LLM 调用失败');
}

/**
 * 批量向量化（每次最多 64 条）
 * @param config LLM 配置
 * @param texts 文本
 */
export async function embedTexts(config: LlmConfig, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  const timeoutMs = config.timeout_ms || DEFAULT_TIMEOUT_MS;
  for (let i = 0; i < texts.length; i += 64) {
    const batch = texts.slice(i, i + 64);
    const res = await postJson(
      config.base_url,
      '/api/embed',
      { model: config.embed_model, input: batch },
      timeoutMs,
    );
    const embeddings = res.embeddings;
    if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
      throw new Error('向量数量与输入不一致');
    }
    out.push(...(embeddings as number[][]));
  }
  return out;
}

/**
 * 读取本地 Ollama 已安装模型列表（`/api/tags`）。
 * 网络/服务不可用时抛出错误，由调用方决定回退模型。
 * @param baseUrl Ollama 根地址
 * @param timeoutMs 超时
 */
export async function listOllamaModels(baseUrl: string, timeoutMs = 10_000): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/tags`, {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = (await res.json()) as { models?: { name?: string }[] };
    return (data.models ?? []).map((m) => m.name ?? '').filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
}

/** 连接测试结果 */
export interface LlmTestResult {
  connected: boolean;
  model: string;
  ms: number;
  error?: string;
}

/**
 * 连接测试：读取 `/api/tags` 并确认模型存在
 * @param config LLM 配置
 */
export async function testLlm(config: LlmConfig): Promise<LlmTestResult> {
  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(`${config.base_url.replace(/\/$/, '')}/api/tags`, {
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { models?: { name?: string }[] };
    const names = (data.models ?? []).map((m) => m.name ?? '');
    const found = names.some((name) => name === config.model || name.split(':')[0] === config.model);
    if (names.length && !found) {
      return {
        connected: false,
        model: config.model,
        ms: Date.now() - t0,
        error: `模型未安装：${config.model}`,
      };
    }
    return { connected: true, model: config.model, ms: Date.now() - t0 };
  } catch (e) {
    return {
      connected: false,
      model: config.model,
      ms: Date.now() - t0,
      error: (e as Error).message || '无法连接 Ollama',
    };
  }
}

/** 打分系统提示词（校准版，勿随意改动） */
export const SCORE_SYSTEM_PROMPT =
  'Eres revisor de TikTok Shop México para la acción "LIST_SIMILAR". Decides si un producto de la tienda cumple una oportunidad de palabra clave. La plataforma RECHAZA los envíos cuyo producto "no coincide con la oportunidad" y no da segunda oportunidad: sé estricto y nunca escribas en reason que algo fue aprobado o rechazado por la plataforma. Devuelve SOLO JSON.';

/** 打分所需的商机字段（few-shot 样例同样适用） */
export type ScoreOpportunity = Pick<
  OpportunityBrief,
  'title' | 'keywords' | 'cat' | 'requiredCat' | 'brand'
>;

/** 商机信息块 */
export function buildOpportunityBlock(opp: ScoreOpportunity): string {
  const lines = ['OPORTUNIDAD', `- Título: ${opp.title}`];
  if (opp.keywords) lines.push(`- Palabras clave: ${opp.keywords}`);
  if (opp.cat) lines.push(`- Categoría: ${opp.cat}`);
  if (opp.requiredCat) lines.push(`- Categoría exigida: ${opp.requiredCat}`);
  if (opp.brand) lines.push(`- Marca exigida: ${opp.brand}`);
  return lines.join('\n');
}

/**
 * 单批打分提示词（四步：类型 → 三布尔 → 硬落分 → evidence 原文）
 */
export function buildScorePrompt(opp: ScoreOpportunity, candidates: { title: string }[]): string {
  return `${buildOpportunityBlock(opp)}

PRODUCTOS DE LA TIENDA (índice. título):
${candidates.map((p, i) => `${i + 1}. ${p.title}`).join('\n')}

PASO 1 — escribe en "requiredType" el TIPO DE PRODUCTO exacto que exige la oportunidad:
- Toma el sustantivo de producto del título aunque venga con tema o modificadores: "centro de mesa baby shower" exige CENTRO DE MESA; "piñata navideña" exige PIÑATA; "Luces LED Gotas Doradas" exige LUCES LED; "Falda Base Árbol Navideña Roja" exige FALDA PARA ÁRBOL; "Ramas Bayas Rojas" exige RAMAS/BAYAS artificiales; "Adorno Madera" exige ADORNOS DE MADERA; "10pz Adorno Colgante" exige ADORNOS COLGANTES de 10 piezas.
- Si el título NO nombra producto sino solo un tema ("christmas decoration", "adornos navideños"), requiredType = "decoración temática".
- En "requiredAttrs" anota los atributos exigidos: festividad (Navidad, Halloween, Día de Muertos, San Valentín, baby shower...), material, cantidad/medida (10pz, 2 metros, 24 piezas) y función (USB, control remoto, 8 modos, colgante, para exteriores).
- Cempasúchil, calavera, catrina, papel picado => Día de Muertos. Fantasma, calabaza => Halloween.

PASO 2 — para cada producto rellena tres comprobaciones:
- "sameType": true solo si el producto es del mismo tipo concreto exigido, o si requiredType="decoración temática" y el producto es un adorno/luz/textil decorativo del tema.
- "festivalOk": true si la festividad coincide; si el título de la oportunidad menciona una festividad, la decoración neutra NO vale; si no menciona ninguna festividad, true.
- "attrsOk": true si cumple material, cantidad/medida y función pedidos; false si el título muestra otro material, otra cantidad o le falta la función.

PASO 3 — puntúa con estas reglas obligatorias:
- Si sameType=false => score <= 29 (aunque sea del mismo tema).
- Si festivalOk=false o attrsOk=false => score <= 55.
- 90-100: sameType + festivalOk + attrsOk y sustituye directamente al producto de la oportunidad.
- 70-89: mismo tipo con variación menor de estilo/color/material.
- 60-69: requiredType="decoración temática" y el producto es un adorno del tema sin conflicto.

PASO 4 — "evidence": copia un fragmento LITERAL de 2 a 6 palabras del título del producto que demuestre el tipo y los atributos exigidos (por ejemplo "luces LED de cobre con control remoto"). Si el título no contiene ese fragmento porque el producto no cumple, deja evidence="" y puntúa <= 55. No inventes palabras.

Responde {"requiredType":"...","requiredAttrs":"...","scores":[{"i":1,"sameType":true,"festivalOk":true,"attrsOk":true,"score":0,"evidence":"fragmento literal","reason":"máx 12 palabras"}]} con TODOS los índices (${candidates.length}).`;
}

/**
 * 构造打分消息：system + 4 组 few-shot 往返 + 本批用户消息
 */
export function buildScoreMessages(
  opp: OpportunityBrief,
  candidates: { title: string }[],
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: SCORE_SYSTEM_PROMPT }];
  for (const shot of OPPORTUNITY_SHOTS) {
    messages.push({ role: 'user', content: buildScorePrompt(shot.opp, shot.items) });
    messages.push({
      role: 'assistant',
      content: JSON.stringify({
        requiredType: shot.requiredType,
        requiredAttrs: shot.requiredAttrs,
        scores: shot.items.map((item, i) => ({
          i: i + 1,
          sameType: item.score >= 60,
          festivalOk: item.score >= 60,
          attrsOk: item.score >= 60,
          score: item.score,
          evidence: item.score >= 60 ? item.title.split(/\s+/).slice(0, 5).join(' ') : '',
          reason: item.reason,
        })),
      }),
    });
  }
  messages.push({ role: 'user', content: buildScorePrompt(opp, candidates) });
  return messages;
}

/** 单条打分项 */
export interface ParsedScoreItem {
  score: number;
  sameType: boolean;
  festivalOk: boolean;
  attrsOk: boolean;
  evidence: string;
  reason: string;
}

/** 解析后的打分结果 */
export interface ParsedScorePayload {
  requiredType: string;
  requiredAttrs: string;
  items: Map<number, ParsedScoreItem>;
}

/**
 * 解析打分响应：score 截断 0–100，缺项按 0 分，索引越界丢弃
 * @param payload 模型 JSON
 * @param batchSize 本批候选数
 */
export function parseScorePayload(payload: unknown, batchSize: number): ParsedScorePayload {
  const obj = Array.isArray(payload) ? { scores: payload } : (payload ?? {}) as Record<string, unknown>;
  const items = new Map<number, ParsedScoreItem>();
  const rawScores = Array.isArray(obj.scores) ? (obj.scores as Record<string, unknown>[]) : [];
  for (const raw of rawScores) {
    const index = Number(raw.i);
    if (!Number.isInteger(index) || index < 1 || index > batchSize) continue;
    const score = Math.max(0, Math.min(100, Math.round(Number(raw.score) || 0)));
    items.set(index, {
      score,
      sameType: raw.sameType !== false,
      festivalOk: raw.festivalOk !== false,
      attrsOk: raw.attrsOk !== false,
      evidence: String(raw.evidence ?? ''),
      reason: String(raw.reason ?? '').slice(0, 80),
    });
  }
  return {
    requiredType: String(obj.requiredType ?? ''),
    requiredAttrs: String(obj.requiredAttrs ?? ''),
    items,
  };
}

/**
 * 确定性校验：evidence 必须字面命中标题；跨节庆直接压到 55
 * @param score 原始分
 * @param evidence LLM 依据
 * @param title 商品标题
 * @param oppText 商机标题 + 商机词
 */
export function guardScore(
  score: number,
  evidence: string,
  title: string,
  oppText: string,
  minScore = DEFAULT_MIN_SCORE,
): { score: number; note: string } {
  if (score < minScore) return { score, note: '' };
  if (!evidenceValid(evidence, title)) return { score: 55, note: 'evidence无效' };
  if (festivalMismatch(oppText, title)) return { score: 55, note: '节庆不符' };
  return { score, note: '' };
}

/**
 * 二段复核提示词：只对 ≥60 的候选做「类型 + 属性」严格二分类
 */
export function buildVerifyPrompt(
  opp: ScoreOpportunity,
  requiredType: string,
  requiredAttrs: string,
  items: { title: string }[],
): string {
  return `REQUISITO DE LA OPORTUNIDAD
- Título: ${opp.title}
- Tipo producto exigido: ${requiredType || '(deducir del título)'}
- Atributos exigidos: ${requiredAttrs || '(deducir del título)'}

CANDIDATOS YA PUNTUADOS (índice. título):
${items.map((p, i) => `${i + 1}. ${p.title}`).join('\n')}

Para cada candidato responde si el TÍTULO demuestra explícitamente que es del tipo exigido y que cumple TODOS los atributos exigidos (festividad, material, función, cantidad). Si falta un atributo o el tipo es distinto, ok=false.
Responde {"checks":[{"i":1,"ok":true,"missing":"vacío si ok"}]} con TODOS los índices (${items.length}).`;
}

/**
 * 解析复核响应
 * @param payload 模型 JSON
 * @param count 候选数
 */
export function parseVerifyPayload(
  payload: unknown,
  count: number,
): Map<number, { ok: boolean; missing: string }> {
  const obj = (payload ?? {}) as Record<string, unknown>;
  const out = new Map<number, { ok: boolean; missing: string }>();
  const checks = Array.isArray(obj.checks) ? (obj.checks as Record<string, unknown>[]) : [];
  for (const raw of checks) {
    const index = Number(raw.i);
    if (!Number.isInteger(index) || index < 1 || index > count) continue;
    out.set(index, { ok: raw.ok === true, missing: String(raw.missing ?? '').slice(0, 60) });
  }
  return out;
}

/**
 * 向量召回：商机文本 vs 候选标题，取 top-k；向量失败时按词法分兜底
 */
export async function prefilterCandidates(
  opp: OpportunityBrief,
  candidates: MatchCandidate[],
  config: LlmConfig,
  topK = PREFILTER_TOP_K,
): Promise<MatchCandidate[]> {
  if (candidates.length <= topK) return candidates;
  try {
    const query = `${opp.title} ${opp.keywords} ${opp.cat}`.trim();
    const vectors = await embedTexts(config, [query, ...candidates.map((c) => c.title)]);
    const q = vectors[0];
    const scored = candidates.map((candidate, i) => ({
      candidate,
      sim: cosine(q, vectors[i + 1]),
    }));
    scored.sort((a, b) => b.sim - a.sim);
    return scored.slice(0, topK).map((s) => s.candidate);
  } catch {
    return [...candidates]
      .map((candidate) => ({
        candidate,
        score: lexicalScore(`${opp.title} ${opp.keywords}`, candidate.title),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((s) => s.candidate);
  }
}

/** 打分选项 */
export interface ScoreAndPickOptions {
  minScore: number;
  pick: number;
  prefilterTopK?: number;
  onProgress?: (message: string) => void;
}

/**
 * 完整打分链路：召回 → 分批打分 → 确定性校验 → 二段复核 → 排序取 topN
 * @param opp 商机
 * @param candidates 候选商品
 * @param config LLM 配置
 * @param options 门槛/条数/进度
 */
export async function scoreAndPick(
  opp: OpportunityBrief,
  candidates: MatchCandidate[],
  config: LlmConfig,
  options: ScoreAndPickOptions,
): Promise<ScoreResult> {
  const started = Date.now();
  if (!candidates.length) {
    return { requiredType: '', requiredAttrs: '', scores: [], degraded: false, ms: 0 };
  }
  const pre = await prefilterCandidates(
    opp,
    candidates,
    config,
    options.prefilterTopK ?? PREFILTER_TOP_K,
  );
  const oppText = `${opp.title} ${opp.keywords}`;
  const scored: ScoredCandidate[] = [];
  let requiredType = '';
  let requiredAttrs = '';
  let degraded = false;

  for (let start = 0; start < pre.length; start += SCORE_BATCH_SIZE) {
    const batch = pre.slice(start, start + SCORE_BATCH_SIZE);
    try {
      const payload = await chatJson(config, buildScoreMessages(opp, batch), 1000);
      const parsed = parseScorePayload(payload, batch.length);
      requiredType = requiredType || parsed.requiredType;
      requiredAttrs = requiredAttrs || parsed.requiredAttrs;
      batch.forEach((candidate, index) => {
        const item = parsed.items.get(index + 1);
        if (!item) {
          // 缺项按 0 分（模型漏项时保守处理）
          scored.push({
            id: candidate.id,
            title: candidate.title,
            score: 0,
            evidence: '',
            reason: '模型未返回该项',
            highConfidence: false,
            tier: 'SKIPPED',
          });
          return;
        }
        const guarded = guardScore(item.score, item.evidence, candidate.title, oppText, options.minScore);
        scored.push({
          id: candidate.id,
          title: candidate.title,
          score: guarded.score,
          evidence: item.evidence,
          reason: `${item.reason}${guarded.note ? ` | ${guarded.note}` : ''}`,
          highConfidence: guarded.score >= 80,
          tier: 'SKIPPED',
        });
      });
    } catch {
      // 单批失败：本批降级为词法分
      degraded = true;
      batch.forEach((candidate) => {
        const score = lexicalScore(oppText, candidate.title);
        scored.push({
          id: candidate.id,
          title: candidate.title,
          score,
          evidence: '',
          reason: 'LLM 不可用，词法降级',
          highConfidence: false,
          tier: 'SKIPPED',
        });
      });
    }
  }

  // 二段复核：仅 ≥ 门槛的候选；分批请求，缺项不压分（避免截断误杀高分）
  scored.sort((a, b) => b.score - a.score);
  const above = scored.filter((s) => s.score >= options.minScore);
  if (above.length && requiredType) {
    for (let start = 0; start < above.length; start += VERIFY_BATCH_SIZE) {
      const chunk = above.slice(start, start + VERIFY_BATCH_SIZE);
      try {
        const payload = await chatJson(
          config,
          [
            {
              role: 'system',
              content:
                'Eres verificador estricto de coincidencia producto-oportunidad en TikTok Shop. Ante la duda, ok=false. Devuelve SOLO JSON.',
            },
            { role: 'user', content: buildVerifyPrompt(opp, requiredType, requiredAttrs, chunk) },
          ],
          Math.min(1600, 320 + chunk.length * 80),
        );
        const checks = parseVerifyPayload(payload, chunk.length);
        chunk.forEach((item, index) => {
          const check = checks.get(index + 1);
          if (!check) {
            // 模型漏项/输出截断：视为「未复核」，保留原分而不是压到 55
            item.reason = `${item.reason} | 复核缺项(保留原分)`;
            return;
          }
          if (!check.ok) {
            item.score = Math.min(item.score, 55);
            item.highConfidence = false;
            item.reason = `${item.reason} | 复核未通过${check.missing ? `:${check.missing}` : ''}`;
          }
        });
      } catch {
        // 复核失败不阻断，保留原分并标记降级
        degraded = true;
      }
    }
  }

  for (const item of scored) {
    if (item.score >= 90) item.tier = 'SAME_PRODUCT';
    else if (item.score >= options.minScore) item.tier = 'SAME_TYPE';
    else item.tier = 'SKIPPED';
    item.highConfidence = item.score >= 80;
  }
  scored.sort((a, b) => b.score - a.score);
  // 多样性：跳过与已选标题相似度 > 0.85 的近似同款
  const picked = pickDiverse(
    scored.filter((s) => s.score >= options.minScore),
    Math.max(1, options.pick),
  );
  const pickedIds = new Set(picked.map((p) => p.id));
  // 返回：选中的排前（保持降序），其余高分候选附后供 UI 展示
  const ordered = [
    ...picked,
    ...scored.filter((s) => !pickedIds.has(s.id)),
  ];
  options.onProgress?.(
    `打分完成：${pre.length} 条召回，${picked.length} 条入选（${Math.round((Date.now() - started) / 1000)}s）`,
  );
  return {
    requiredType,
    requiredAttrs,
    scores: ordered,
    degraded,
    ms: Date.now() - started,
  };
}
