# 参考：接口、命令与坑

## 脚本清单

| 脚本 | 作用 | 实测 |
| --- | --- | --- |
| `scripts/gen_voice.py` | 逐句 TTS → 裁首尾 → 解句间停顿 → 样本级拼接，出 WAV + timeline | 3 句 4.441 s 语音，目标 5.3 s 解出 g=0.229 |
| `scripts/timeline_to_srt.py` | timeline → SRT（整数毫秒判定，最短 1.2 s，不重叠） | 3 cue，审计 PASS |
| `scripts/build_vertical.py` | 探测裁切 + 竖版重构 + 烧字幕 + 混音，一条命令出片 | 5.3 s 片源 0.85 s |
| `scripts/build_ass.py` | SRT → 竖屏 ASS，按安全宽度自动换行 | 54 px / 30 字符/行 |
| `scripts/audit_srt.py` | 字幕时间轴审计（silencedetect 口径） | 7 条全 PASS |
| `scripts/check_safe_area.py` | ASS 渲染在黑底上，测字幕包围盒是否进遮挡区 | 3 帧 0.7 s |
| `scripts/verify_deliverable.py` | 分辨率/时长/音轨/峰值/解码/抽帧 | PASS |
| `scripts/build_batch.py` | 目录级批量出片 + 验收 + 失败汇总 | 2 成功 1 缺失，退出码 1 |
| `scripts/fetch_bgm.py` | Freesound CC0 选曲，只下音频 | 8 首 |
| `scripts/make_font.py` | 可变字体 → 静态字重，落到稳定目录 | cmap 1312 |

**Python 版本坑**：系统 `python3` 是 3.9，不支持 `str | None` 这类注解，脚本里统一加 `from __future__ import annotations`。`fontTools` 不必全局装，`make_font.py` 检测缺失时会自动用 `uv run --with fonttools` 重跑自己。

## VoxCPM2 本地服务（实测 0.1.x）

基址 `http://127.0.0.1:8766`，无需 API Key。

| 用途 | 端点 |
| --- | --- |
| 健康检查 | `GET /health` |
| 设备与引擎 | `GET /v1/system` |
| 参数范围 | `GET /v1/config` |
| 模型信息 | `GET /v1/models` |
| 音色列表 | `GET /v1/voices` |
| 普通合成 | `POST /v1/tts/generate` |
| 声音克隆 | `POST /v1/tts/clone`（multipart，含参考音频） |
| 声音设计 | `POST /v1/tts/design` |
| 长文本异步 | `POST /v1/tts/batch` |
| 任务状态 | `GET /v1/jobs/{id}` |
| 任务音频 | `GET /v1/jobs/{id}/audio` |

要点：

- `POST /v1/tts/clone` 返回的是**任务信封**而不是音频字节：
  `{"job_id":"...","type":"clone","status":"completed","params":{...},"audio":{"url":"/v1/jobs/<id>/audio","format":"wav","sample_rate":48000,"audio_seconds":1.12,"rtf":2.15}}`
  → 先看 `status`，未完成则轮询 `GET /v1/jobs/{id}`，完成后从 `audio.url` 取 WAV。`gen_voice.py` 已封装这条链路。
- `params.silence_ms`（默认 180）是服务端在**内部**分段时插入的静音，逐句合成时会被裁掉，不影响拼接节奏。
- `params.max_segment_chars`（默认 120）会把长句再切开；一句超过这个长度时，句内停顿会混进同一段音频。
- 克隆请求在长文本下 HTTP 响应可能超时但任务已入队 → 提交后轮询 `GET /v1/jobs/{id}`。
- 返回音频为模型原生采样率（本项目 48 kHz mono WAV），下游不要降采样。
- 用 `cfg_value` / `inference_timesteps` 微调自然度；**不要**靠播放速度制造「活泼感」。

## OpenChatCut MCP

- 端口：`~/.openchatcut/mcp-port`；主界面 `http://127.0.0.1:<port>/`
- MCP：`POST http://127.0.0.1:<port>/api/external-mcp/mcp`，`Authorization: Bearer <~/.openchatcut/mcp-token>`
- 仅当编辑器页面已连接时才注册 render/export 类工具（工具数会从 44 涨到 131）。
- 编辑流程：`target_project` → `begin_edit_session` → `edit_track` / `edit_item` → `review_edit_session` → 导出。
- `import_asset` 需要服务端 `AGENT_IMPORT_ROOTS` 白名单；未配置时改用 `import_media` 上传握手。
- `download_media` 对非标准端口 URL 只登记远程引用（`local:false`），不会落盘。
- `edit_captions` 依赖先对源轨建转写；MCP 传输重启后旧草稿会绑定失效（报 `does not belong to this MCP transport and editor binding`），此时改用 libass 硬烧 SRT。

## Freesound（CC0 免版权 BGM）

- key 文件：`~/.freesound_key`（600，脚本读取，不要出现在命令行或报告里）
- 检索：`GET https://freesound.org/apiv2/search/text/?query=...&token=...`
- 许可过滤必须写全称：`filter=license:"Creative Commons 0" duration:[12 TO 45]`
- `sort=rating_desc` + `fields=id,name,duration,license,username,tags,previews,avg_rating,num_ratings`
- 下载 `previews.preview-hq-mp3`（约 128 kbps）。原始 WAV 需 OAuth2，一般不必。
- 无鉴权额度：约 60 req/min、2000 req/day，8 次检索远低于上限。

实测的检索产出（说明 CC0 目录之小）：

| query | hits |
| --- | --- |
| `upbeat background music` | 8 |
| `energetic drums loop` | 6 |
| `happy acoustic guitar loop` | 2 |
| `corporate pop upbeat` | 1 |
| `tropical pop instrumental` | 0 |
| `latin percussion groove` | 0 |

排序公式：`avg_rating × min(num_ratings, 20)^0.5`，避免 1 个五星压过 73 个四星。

## OpenChatCut 内置曲库

- 曲目在应用 bundle 的 `/audio/track-N.mp3`（如 `Upbeat Drive`、`Spy vs. Spy`）。
- 项目实际引用路径可从 `~/.openchatcut/project-store-v1.sqlite3` 的 `kv` 表查出，比猜文件名可靠。
- 内置曲库一般只有 2–3 首，且 `search_stock_media` 在 MCP 通道里常为门禁状态（binding offline），别指望它。

## ffmpeg 能力自查

```bash
ffmpeg -filters | grep -E " (ass|subtitles|drawtext) "
```

- Homebrew 的 ffmpeg 9.x 常未编译 libass → `No such filter: 'ass'`。
- 可用替代：OpenChatCut 自带 `ffmpeg-static`
  `/Applications/OpenChatCut.app/Contents/Resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg`
- 该构建缺 fontconfig 时 `drawtext` 会失败，但 `ass` + `fontsdir` 正常（走 coretext provider）。

## 字体：可变字体 → 静态字重

本机未安装目标字体时，不要退化成默认字体（会失去设计感），按下面实例化：

```python
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

f = TTFont("Montserrat[wght].ttf")
inst = instantiateVariableFont(f, {"wght": 800}, updateFontNames=False)
for nid, val in ((1, "MSBlack"), (2, "Regular"), (4, "MSBlack Regular"),
                 (6, "MSBlack-Regular"), (16, "MSBlack"), (17, "Regular")):
    inst["name"].setName(val, nid, 3, 1, 0x409)
    inst["name"].setName(val, nid, 1, 0, 0)
inst["OS/2"].usWeightClass = 800
inst.save("MSBlack.ttf")
```

- 族名改成唯一名字，避免和系统里的可变字体族冲突，导致 libass 选错文件。
- 渲染时带 `fontsdir=/path/to/dir`，日志里确认命中：
  `fontselect: (MSBlack, 700, 0) -> MSBlack-Regular`。
- 校验字形覆盖：`cmap` 中必须含 `áéíóúüñ ÁÉÍÓÚÜÑ¿¡`。

实测：Montserrat 官方可变字体实例化为 `wght=800` 后族名改 `MSBlack`，cmap 1312 项，`á é í ó ú ü ñ Á É Í Ó Ú Ü Ñ ¿ ¡` 全覆盖，48/54 px 渲染无缺字；Arial Bold 同样覆盖完整，两者都不存在「西语字体缺失」问题。

字体来源：`https://raw.githubusercontent.com/google/fonts/main/ofl/<family>/<Family>%5Bwght%5D.ttf`

## 时长对齐的求解思路

1. `silencedetect=noise=-40dB:d=0.1` 输出每段语音的 `silence_start/end`。
2. 取停顿中点切片，得到 N 段语音（保持原顺序）。
3. 设头留白 `h`、句间停 `g`、尾留白 `t`，满足 `h + Σ语音 + (N-1)g + t = 目标时长`。
4. 常规取 `h=0.15`、`g=0.20`、`t=0.25`，再按差额微调（优先动 `g`，幅度 ≤ 0.1 s 不易听出）。
5. 拼接用 `concat` 滤镜或 `sox`，**不要** `atempo`。

### 逐句合成（句间停顿检不出时的正解）

多句整段合成时，模型会把句子连读，`silencedetect` 只找到部分边界，切片重排就不可靠。改为：

1. 每条文案单独 `POST /v1/tts/clone`，得到 N 个独立 WAV。
2. 逐个 `silencedetect` 求真实首尾，裁掉前后空白。
3. 按 `h + Σ语音 + (N-1)g + t = 目标` 解 `g`：

```
g = (目标 - h - t - Σ语音) / (N-1)
```

4. 用 `concat` 拼接，解出的 `g` 通常落在 0.15–0.25 s，听感自然。

实测同一 7 句文案：整段合成 22.40 s（无法压回 18 s），逐句合成语音合计 16.53 s，`g=0.191` 正好凑满 18.000 s。逐句还附带好处——每句自带句末降调，字幕边界天然对齐。

文案长度经验：es-MX 约 55 词 ≈ 16.5 s 语音；47 词偏短、69 词偏长。

## 混音参数参考

| 场景 | 参数 |
| --- | --- |
| 人声 | 原始电平 |
| BGM | 线性增益 **0.22**（比人声低 12–13 dB），淡入 0.6 s / 淡出 1.2 s |
| BGM 太短 | `-stream_loop -1` + `atrim=0:18` |
| 无原声轨 | `volumedetect` mean < −60 dB 视为无有效音轨，直接铺配音 |
| 响度链 | `amix=inputs=2:normalize=0` → `loudnorm=I=-14.5:TP=-1.5` → `alimiter=limit=0.891` → `volume=-1.5dB` |
| 最终天花板 | **−2.0 dBTP**（只到 −1.5 时 AAC 后可能摸到 −0.5 dBFS） |

增益实测（同一条 18 s 人声）：

| 增益 | 句间空隙电平 | 结论 |
| --- | --- | --- |
| 0.14 | −42 dB | 几乎听不见 |
| 0.22 | −23 ~ −35 dB | 有律动不抢戏（推荐） |
| 0.28 | −19 dB | 空隙里明显顶出来 |

## 字幕时间轴审计

`scripts/audit_srt.py` 的做法与判据：

1. 用 `silencedetect=noise=-40dB:d=0.08` 拿到静音区间，取补集为语音段（与建时间轴时同一检测器，口径一致）。
2. 每个语音段归属到「重叠最多」的那条字幕——这样句中的逗号停顿不会被误判成字幕间隙。
3. 每条字幕的发声区间 = 归属到它的所有语音段的并集（min start / max end）。
4. 判据：`-0.10 ≤ start_delta ≤ +0.25`、`-0.12 ≤ end_delta ≤ +0.35`、显示 ≥ 1.2 s、不重叠。

实测这条 18 s 七句音频修正后：起点统一 −0.03 s、终点 +0.08 s，句间距 0.13–0.32 s。

常见误判：若按 RMS 阈值直接分组，句尾衰减会让相邻句在 −35 dB 附近粘连成一段，终点被拉长 0.3–0.6 s，看起来像「字幕提前结束」。用 `silencedetect` + 归属法可避免。

## 逐句合成的样本级拼接

`gen_voice.py` 不用 `concat` 滤镜，而是直接操作 PCM，原因有二：帧数可以精确等于 `round(目标 × 采样率)`，并且句间停顿可以被逐帧分配。

1. 每句单独请求 TTS，落成独立 WAV。
2. 对每个文件跑 `silencedetect=noise=-40dB:d=0.08`，取「首段静音结束 = 语音起点」「末段静音开始 = 语音终点」，再各留 30 ms guard 后裁切。
3. 按 16-bit PCM 读取，用帧号切（`f0 = round(start × sr)`），避免秒→样本的二次舍入。
4. 解 `g = (目标 − 头 − 尾 − Σ语音) / (N−1)`，向下取整到帧；除不尽的余帧全部并入尾留白，保证总和精确等于目标。
5. 写出：`头静音 + 句1 + g + 句2 + ... + 尾静音`。

实测：3 句 4.441 s 语音、目标 5.3 s、头 0.15 / 尾 0.25 → `g = 0.2293`，输出 254400 帧（254400/48000 = 5.300 s 精确）。同一文案目标 4.9 s 时 `g` 只剩 0.029 s，脚本报 `[WARN]`——这就是「文案太长」的量化信号。

同义反复的坑：给 `g` 解出 0.55 s 这类值不是脚本出错，而是文案太短；拉长文案比拉长停顿自然得多。

## 竖屏安全区

TikTok 自己的 UI 会盖住固定区域，字幕进去就等于没写。按比例定义（1080×1920 时括号内为像素）：

| 区域 | 比例 | 1080×1920 |
| --- | --- | --- |
| 顶部栏（用户名、搜索） | y < 6.8% | y 0–130 |
| 底部（文案、CTA、音乐条） | y > 88.5% | y 1699–1919 |
| 右侧按钮列（赞/评/藏/享） | x > 83.3% 且 43% < y < 86% | x 899–1079, y 825–1651 |

`check_safe_area.py` 的测法：把 ASS 单独渲染在**纯黑**背景上（`color=black` + `-ss` 放 `-i` 之后），统计亮像素包围盒，再叠加 `--pad 12` 近似底板余量。渲染字幕本身而不是对比两版视频，避免白色商品造成误报。

- 每帧渲染 ~0.08 s，按 cue 中点采样一般 1 s 内跑完。
- 默认 `--margin-v 290`（1080×1920）时，两行字幕落在 y≈1520–1630，距底部遮挡区还有约 70 px。
- `--margin-v 90` 会让字幕落到 y≈1720–1826，直接命中底部遮挡区并 `FAIL`——这条负例已实测。

## 批量出片

`build_batch.py` 按目录约定跑，不引入清单文件：

- 顺序：`sorted(os.listdir)`，串行执行。
- 目标时长：默认取该 job 配音时长；`--dur` 统一覆盖。
- BGM：job 目录内 `bgm.*` > `--bgm-shared` > 无。
- 缺 wav/srt 的目录只记失败并继续；`--verify` 追加 `verify_deliverable.py`，日志写 `output/batch/<name>.verify.txt`。
- 任一 job 失败 → 退出码 1；`--dry-run` 只打印将要执行的命令。
- 命名坑：同一目录里若同时有 `bgm.wav` 和 `voz.wav`，朴素取「第一个 wav」会选错；脚本按 `voz/voice/audio` 前缀优先并排除 `bgm/music` 前缀。
