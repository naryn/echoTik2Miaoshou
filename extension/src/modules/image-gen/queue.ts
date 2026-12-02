/**
 * 商品图生成任务队列（background 内运行）。
 *
 * 生命周期：submit → queued → running → done/failed。
 * MV3 Service Worker 可能在生成途中被回收，因此：
 * - 任务状态全部持久化在 chrome.storage.local；
 * - 每次 alarm（1 分钟）和提交后都会 pump 一次；
 * - running 超过 STALE_RUNNING_MS 未更新的任务视为僵死，放回队列重试（最多 MAX_ATTEMPTS 次）。
 *
 * 图片字节存 IndexedDB（base64 很大），任务元数据只留体积与 mime。
 */
import { idbDelete, idbGet, idbPut, loadImageGenConfig, storageGet, storageSet } from '@/modules/storage';
import type { ImageGenResult, ImageGenSlotKind, ImageGenTask } from '@/shared/types/image-gen';
import { fetchImageReference, generateImage } from './providers';

/** 最多保留的任务条数（超出后丢弃最旧的终态任务） */
const MAX_TASKS = 40;
/** 同时生成的最大张数 */
const MAX_CONCURRENCY = 2;
/** running 超过该时长未更新视为僵死（SW 被回收） */
const STALE_RUNNING_MS = 100_000;
/** Flow 桥接单张要好几分钟，僵死阈值放宽到桥接超时之后 */
const FLOW_STALE_RUNNING_MS = 420_000;
/** 单任务最多尝试次数 */
const MAX_ATTEMPTS = 3;

/** 同一次生成请求的入参 */
export interface SubmitImageGenInput {
  prompt: string;
  ref_url: string;
  slot_kind?: ImageGenSlotKind;
  slot_index: number;
  page_url: string;
  aspect_ratio?: string;
}

/** 任务元数据读写串行化，避免并发 pump 互相覆盖 */
let stateLock: Promise<unknown> = Promise.resolve();
/** pump 是否在运行，避免重入 */
let pumping = false;

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = stateLock.then(fn, fn);
  stateLock = run.catch(() => undefined);
  return run;
}

/** 读-改-写任务列表（mutator 直接改传入数组） */
function updateTasks<T>(mutator: (tasks: ImageGenTask[]) => T): Promise<T> {
  return withLock(async () => {
    const tasks = await storageGet('image_gen_tasks');
    const result = mutator(tasks);
    await storageSet('image_gen_tasks', tasks);
    return result;
  });
}

/** 终态任务（不再变化） */
function isTerminal(status: ImageGenTask['status']): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled';
}

/** 丢最旧的非 pending 任务，保证列表不会无限增长 */
function prune(tasks: ImageGenTask[]): void {
  if (tasks.length <= MAX_TASKS) return;
  const removable = tasks
    .filter((t) => isTerminal(t.status))
    .sort((a, b) => a.updated_at - b.updated_at);
  while (tasks.length > MAX_TASKS && removable.length) {
    const victim = removable.shift()!;
    const index = tasks.indexOf(victim);
    if (index >= 0) tasks.splice(index, 1);
  }
}

/**
 * 提交一条生成任务
 * @param input 文案、原图 URL、槽位
 */
export async function submitImageGenTask(input: SubmitImageGenInput): Promise<ImageGenTask> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('生成文案不能为空');
  const config = await loadImageGenConfig();
  if (!config.api_key.trim()) throw new Error('未配置图片生成 API Key，请先在「AI 图片生成」面板里填写');

  const now = Date.now();
  const task: ImageGenTask = {
    id: crypto.randomUUID(),
    model: config.model,
    prompt,
    aspect_ratio: input.aspect_ratio || config.aspect_ratio,
    ref_url: input.ref_url,
    slot_kind: input.slot_kind,
    slot_index: Math.max(0, Math.floor(input.slot_index)),
    page_url: input.page_url,
    status: 'queued',
    created_at: now,
    updated_at: now,
    attempts: 0,
  };
  await updateTasks((tasks) => {
    // 同一槽位只保留最新一次生成排队，旧任务直接置为 cancelled，避免重复出图
    for (const old of tasks) {
      if (isTerminal(old.status)) continue;
      const sameSlot =
        old.slot_kind !== undefined
          ? old.slot_kind === task.slot_kind && old.slot_index === task.slot_index
          : old.ref_url === task.ref_url; // 旧任务没有 slot_kind，退回按原图 URL 判断
      if (sameSlot) {
        old.status = 'cancelled';
        old.updated_at = now;
      }
    }
    tasks.push(task);
    prune(tasks);
  });
  void pumpImageGenQueue();
  return task;
}

/**
 * 读取任务列表（按创建时间倒序）
 * @param pageUrl 仅返回该页面发起的任务
 */
export async function listImageGenTasks(pageUrl?: string): Promise<ImageGenTask[]> {
  const tasks = await storageGet('image_gen_tasks');
  const scoped = pageUrl ? tasks.filter((t) => t.page_url === pageUrl) : tasks;
  return [...scoped].sort((a, b) => b.created_at - a.created_at);
}

/** 读取生成结果（图片字节） */
export async function getImageGenResult(id: string): Promise<ImageGenResult | null> {
  const record = await idbGet<ImageGenResult>('image_gen_results', id);
  return record ?? null;
}

/** 用户放弃任务：置为 cancelled 并清理结果 */
export async function cancelImageGenTask(id: string): Promise<void> {
  await updateTasks((tasks) => {
    const task = tasks.find((t) => t.id === id);
    if (task && !isTerminal(task.status)) {
      task.status = 'cancelled';
      task.updated_at = Date.now();
    }
  });
  await idbDelete('image_gen_results', id).catch(() => undefined);
}

/** 彻底删除任务与结果 */
export async function removeImageGenTask(id: string): Promise<void> {
  await updateTasks((tasks) => {
    const index = tasks.findIndex((t) => t.id === id);
    if (index >= 0) tasks.splice(index, 1);
  });
  await idbDelete('image_gen_results', id).catch(() => undefined);
}

/** 启动/定时补偿：把僵死任务放回队列并继续推进 */
export async function resumeImageGenQueue(): Promise<void> {
  const config = await loadImageGenConfig();
  const staleMs = config.api_mode === 'flow-web' ? FLOW_STALE_RUNNING_MS : STALE_RUNNING_MS;
  const changed = await updateTasks((tasks) => {
    const now = Date.now();
    let dirty = false;
    for (const task of tasks) {
      if (task.status !== 'running') continue;
      if (now - task.updated_at < staleMs) continue;
      dirty = true;
      task.attempts += 1;
      if (task.attempts >= MAX_ATTEMPTS) {
        task.status = 'failed';
        task.error = task.error || '生成超时（浏览器后台被回收），请重试';
      } else {
        task.status = 'queued';
      }
      task.updated_at = now;
    }
    return dirty;
  });
  if (changed) void pumpImageGenQueue();
}

/**
 * 推进队列：取 queued 任务生成图片，最多 MAX_CONCURRENCY 张并行
 */
export async function pumpImageGenQueue(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const config = await loadImageGenConfig();
      // Flow 桥接是单会话浏览器自动化，并发会互相抢页面，只能串行
      const maxParallel = config.api_mode === 'flow-web' ? 1 : MAX_CONCURRENCY;
      const task = await updateTasks((tasks) => {
        const running = tasks.filter((t) => t.status === 'running');
        if (running.length >= maxParallel) return null;
        const next = tasks
          .filter((t) => t.status === 'queued')
          .sort((a, b) => a.created_at - b.created_at)[0];
        if (!next) return null;
        next.status = 'running';
        next.attempts += 1;
        next.updated_at = Date.now();
        next.model = config.model;
        return next;
      });
      if (!task) break;
      // 不 await：让多张图并发生成；单任务内部自行落库状态
      void runTask(task).catch(() => undefined);
    }
  } finally {
    pumping = false;
  }
}

/** 执行单条任务并落库结果 */
async function runTask(task: ImageGenTask): Promise<void> {
  const config = await loadImageGenConfig();
  try {
    const references = task.ref_url ? [await fetchImageReference(task.ref_url)] : [];
    const output = await generateImage(config, {
      prompt: task.prompt,
      aspectRatio: task.aspect_ratio,
      references,
    });
    await idbPut<ImageGenResult>('image_gen_results', {
      id: task.id,
      mime: output.mime,
      base64: output.base64,
    });
    await updateTasks((tasks) => {
      const current = tasks.find((t) => t.id === task.id);
      if (!current || current.status === 'cancelled') return;
      current.status = 'done';
      current.result = { mime: output.mime, bytes: output.base64.length };
      current.error = undefined;
      current.updated_at = Date.now();
    });
  } catch (e) {
    const message = (e as Error).message || '生成失败';
    await updateTasks((tasks) => {
      const current = tasks.find((t) => t.id === task.id);
      if (!current || current.status === 'cancelled') return;
      // 配置错误与上游额度类错误重试没有意义，直接落失败让用户看到原因
      const permanent = /Key|文案|额度|可用账号|限流|未开启|未配置/.test(message);
      if (current.attempts < MAX_ATTEMPTS && !permanent) {
        current.status = 'queued';
      } else {
        current.status = 'failed';
      }
      current.error = message;
      current.updated_at = Date.now();
    });
  } finally {
    // 腾出并发额度，继续排下一张
    void pumpImageGenQueue();
  }
}
