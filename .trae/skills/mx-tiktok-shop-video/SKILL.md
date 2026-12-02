---
name: mx-tiktok-shop-video
description: 墨西哥跨境 TikTok 店铺带货短视频全流程（es-MX 配音、9:16 重构、硬字幕、ffmpeg 合成）。当用户要配音/加字幕/改竖屏/合成带货短视频时使用；不用于纯剪辑软件操作教学。
---

# 墨西哥 TikTok 带货短视频

把一条竖版产品实拍（常被包在 16:9 容器里）做成可直接发布的 es-MX TikTok 成片：本地 TTS 配音 → 精确对时 → 9:16 重构 → 硬字幕 → 混音 → 验收。

## 0. 先探测环境，不要假设

```bash
curl -s -m 5 http://127.0.0.1:8766/health
curl -s -m 5 http://127.0.0.1:8766/openapi.json | head -c 400
curl -s -m 5 http://127.0.0.1:8766/v1/config
curl -s -m 5 http://127.0.0.1:8766/v1/voices
```

- 只有 `/health` 通、但 `/openapi.json` 里没有你要的路径 → 不要猜参数，先读 schema。
- 记录实际设备（`/v1/system` 的 `device`），报告里写真实值，不要照抄期待值。
- 本地有 `~/.openchatcut/mcp-port` 且端口可连，才用 OpenChatCut；否则直接用 ffmpeg。

接口细节、可用端点、OpenChatCut MCP 连接方式见 `references/pipeline.md`。

## 1. 配音：优先授权音色，其次内置音色

- `GET /v1/voices` 里若存在目标语种/口音的参考音色 → 走 `POST /v1/tts/clone`（多段表单，附参考音频）。
- 没有参考音频 → 用模型内置音色，**不要伪造克隆**，报告里说明用的是内置音色。
- 长任务改用「提交 + 轮询 `GET /v1/jobs/{id}`」，不要靠单次长超时。
- 输出保留模型原生采样率（本项目 48 kHz mono），不要为了「统一」降采样。
- **整段合成后句间停顿检不出来**（多句连读、`silencedetect` 只找到部分边界）→ 改成**逐句合成**再用停顿拼接：每句时间精确可控、句末自带自然降调，字幕也能一一对应。实测同一文案整段合成 22.4 s、逐句合成 16.5 s，只有逐句版能压到 18 s。
- 先定文案再定长度：词数决定成败。约 55 词西语 → 逐句 16–17 s，正好填 18 s；47 词偏短（要靠拉长停顿，听感拖沓），69 词偏长（删停顿也压不回来）。

### 1.1 一条命令做完逐句配音（推荐路径）

```bash
python3 scripts/gen_voice.py --text script.txt --out output/voz_es_mx_18s.wav \
  --voice-id <id> --dur 18 --lang es --timeline output/voz_es_mx_18s.json
```

`script.txt` 一行一句，`#` 开头为注释。脚本自动完成：逐句 `POST /v1/tts/clone` → `silencedetect` 求每句真实首尾并裁掉前后空白 → 解 `g=(目标−头−尾−Σ语音)/(N−1)` → 用 `wave` 模块按**样本**拼接 → 输出 WAV 与 timeline JSON。

- 时长按帧精确：目标 18 s 就是 864000 帧，没有 `-t` 截断带来的 ±1 帧漂移。
- 解出的 `g` 落在 0.10–0.45 s 之外会打 `[WARN]`——文案与目标时长不匹配，去改文案，不要变速。
- 反复迭代时固定 `--seed`，否则每次合成都不同，无法比较。
- `clone` 端点返回的是**任务信封**（`{"job_id","status","audio":{"url":"/v1/jobs/<id>/audio"}}`），不是 WAV 字节。脚本已处理轮询与取流；自己写 curl 时别把这段 JSON 当音频存盘。

## 2. 时长对齐：改停顿，不改语速

目标时长（如 18 s）与实际合成长度差 1–2 s 时：

1. `ffmpeg -af silencedetect=noise=-40dB:d=0.1` 找自然句间停顿。
2. 在停顿中点切分语音片段，重排为 `头留白 + 各段语音 + 句间停顿`。
3. 求解停顿长度使总和精确等于目标（如 `0.15 + 5段 + 4×0.20 + 0.25 = 18.000`）。
4. **禁止** `atempo` / 变速 / 变调做时长补偿——会破坏音色并产生机械感。语速确实不对时，改 TTS 参数重新合成。

合成后必须验证：`silencedetect` 无意外静音段，`volumedetect` max ≥ −3 dBFS 且 < 0 dBFS。

## 3. 字幕时间轴取自音频，不套用预设

用最终 WAV 的语音边界反推 SRT 时间，而不是机械沿用原计划的秒数。每行控制在 2 行以内（竖屏 3 行内），切换间隔 ≥ 1.2 s。

有 timeline 时不要手写时间，直接生成：

```bash
python3 scripts/timeline_to_srt.py output/voz_es_mx_18s.json output/voz_es_mx_18s.srt
```

规则：起点 = 语音起点 −0 s（`gen_voice.py` 已经留了 30 ms guard，再叠 lead 就会显得字幕抢跑），终点 = 语音终点 +0.08 s；显示不足 1.2 s 的向下延到 1.2 s，但不许碰到下一条。全部换算成**整数毫秒**再判定——用浮点算完再格式化会生成「打印 1.20 s、实际 1.199 s」的 cue，被审计判成过短。

**生成后必须跑一次审计**（脚本已内置，用 `silencedetect` 同一检测器，结果与混音口径一致）：

```bash
python3 scripts/audit_srt.py voz_es_mx_18s.wav voz_es_mx_18s.srt
```

判据：每条字幕的起点比发声早 0–0.25 s（提前出现），终点比发声晚 0–0.35 s（不切断），且不重叠、显示时长 ≥ 1.2 s。不达标时打印 `FAIL` 并返回 1。

不审计会出现系统性偏差：按「裁剪块长度」算终点时，句尾衰减会让字幕**整体晚 0.10–0.23 s**（语音停了字幕还挂着）。修正后统一为「−0.03 s 提前、+0.08 s 延后」，这才是可读的留白。

有本地 ASR（如 faster-whisper）时，对**最终成片的音轨**做一次回读，逐句比对文案；差异只在缺少 `¿ ¡` 等标点属正常。

## 4. 9:16 重构：先量真实内容，再裁切

横版容器里常是竖版内容加黑边，压扁或模糊背景都是错的处理。

```bash
ffmpeg -hide_banner -i in.mp4 -vf cropdetect=limit=24:round=2:reset=0 -t <dur> -f null - 2>&1 \
  | grep -o "crop=[0-9:]*" | sort | uniq -c | sort -rn | head -3
```

得到内容矩形（如 `404:720:438:0`）后：

```
crop=<w>:<h>:<x>:<y> → scale=1080:1920:flags=lanczos → unsharp=5:5:0.6 → ass=字幕
```

- 内容宽度远小于目标宽度时要主动说明这是插值放大、细节偏软，别承诺「高清」。
- 音频用 `-map <音频输入>:a -c:a copy` 复用已有混音，不做二次编码。
- 若源画面已带硬字幕，**必须换回原始无字幕素材**，否则出现双层重影。

### 4.1 一键构建（推荐路径）

`build_vertical.py` 把「探测裁切 → 竖版重构 → 烧字幕 → 混音 → 编码」串成一条命令，实测 18 s 片源约 3.5 s 完成：

```bash
python3 scripts/build_vertical.py \
  --video 123.mp4 --audio output/voz_es_mx_18s.wav --srt output/voz_es_mx_18s.srt \
  --out output/video_es_mx_18s_9x16.mp4 --dur 18 \
  --bgm output/bgm_candidates/01_xxx.mp3 --bgm-gain 0.22
```

它自动做对这些事：`cropdetect` 取众数矩形、cover 缩放不压扁、`unsharp` 轻锐化、ASS 走 `fontsdir`、BGM 短于成片自动 loop、`loudnorm`+limiter 后压到 −2 dBTP、保留源帧率。不想用 BGM 就省略 `--bgm`。

### 4.2 多条素材批量出片

一条素材一个子目录，文件名按约定放，不需要额外清单：

```
jobs/
  cocina-01/  video.mp4  voz.wav  voz.srt  [bgm.mp3]
  cocina-02/  video.mp4  voz.wav  voz.srt
```

```bash
python3 scripts/build_batch.py --jobs jobs --out output/batch --verify
```

- 目标时长默认取该目录里配音自身的长度，所以目录里不用写时长文件；`--dur` 可统一覆盖。
- 子目录里的 `bgm.*` 优先，其次 `--bgm-shared`；都没有就纯人声。
- 缺 wav/srt 的目录会被跳过并计入失败，**不中断**其余任务；`--verify` 会顺带跑 `verify_deliverable.py` 并把日志落到 `output/batch/<name>.verify.txt`。
- 串行执行：x264 已能吃满机器，并行只会让单条耗时失去参考意义。任何一条失败时退出码为 1。

## 5. 字幕烧录

- 用 ASS 而不是 SRT，才能固定字号、边距、底色框。
- 字体要用支持 `á é í ó ú ü ñ ¿ ¡` 的拉丁字体；浅色、花哨背景上必须加深色底框或描边。
- 系统 ffmpeg 常常没编进 libass：先 `ffmpeg -filters | grep -E " (ass|subtitles) "`，没有就换自带 libass 的构建（如 OpenChatCut 的 `ffmpeg-static`）。
- 用 libass 截单帧核对时必须把 `-ss` 放在 `-i` **之后**，输入侧 seek 会让 PTS 归零、字幕不出。
- 判定「字幕真的画上去了」用逐像素比对：同帧加/不加字幕两次渲染，md5 相同说明没画上。

生成 ASS：

```bash
python3 scripts/build_ass.py voz.srt out.ass --width 1080 --height 1920 \
  --font MSBlack --size 54 --margin-lr 90 --margin-v 290
```

**字体名必须与磁盘上的族名一致**。装了可变字体 `Montserrat` 时，实例化出来的静态字重族名已被改成 `MSBlack`，写 `--font Montserrat` 会让 libass 回退到默认字体。字体缺失时用脚本固化到稳定目录（不要放 `/tmp`，重启就没）：

```bash
python3 scripts/make_font.py            # 下载 + 实例化 wght=800 + 校验重音字符
# -> ~/.local/share/mx-tiktok-fonts/MSBlack.ttf
```

然后 `ass=filename=...:fontsdir=~/.local/share/mx-tiktok-fonts`，日志里应出现
`fontselect: (MSBlack, 700, 0) -> MSBlack-Regular`。

## 6. BGM：先挑曲，再混音

### 6.1 选曲：三级优先，别硬凑

1. 用户指定本地文件 → 直接用。
2. 剪辑软件内置曲库（OpenChatCut 的 `/audio/track-N.mp3`，可从 `~/.openchatcut/project-store-v1.sqlite3` 的 `kv` 表查到项目实际引用的路径）。
3. 都没有 → 用 `scripts/fetch_bgm.py` 从 Freesound 取 **CC0** 曲目：

```bash
python3 scripts/fetch_bgm.py --out output/bgm_candidates --limit 8
```

关键约束：

- 只搜 **CC0**（`license:"Creative Commons 0"`）。`CC-BY` 需署名、`CC-BY-NC` 禁商用，带货视频两条都不能用。
- CC0 曲库很小：`tropical pop instrumental`、`latin percussion groove` 这类精确词 **0 命中**，必须用通用词（`upbeat background music`、`energetic drums loop`）才能凑到候选。
- API key 存 `~/.freesound_key`（600），脚本自己读，**不要**写进命令行、报告或代码。
- 无 OAuth2 时只能下 `preview-hq-mp3`。作为垫底 BGM 够用；要原始 WAV 才需另接 OAuth2。

**试听只交付音频，不要渲染带 BGM 的预览视频**。用户要在剪辑里对比曲子，视频文件又大又要重复编码，纯 mp3 双击就能连听。挑定之后才混进成片。

### 6.2 混音参数

- 人声为主轨，BGM 线性增益 **0.22**（约低 12–13 dB）。0.14 会听不见，0.28 在句间空隙会顶到 −19 dB 抢戏。
- BGM 淡入 0.6 s、淡出 1.2 s；短于成片时用 `-stream_loop -1` 再 `atrim=0:<dur>`。
- 整片 `loudnorm=I=-14.5:TP=-1.5` 后**再压 1.5 dB**，让天花板落在 **−2.0 dBTP**。只到 −1.5 时 AAC 编码后峰值会摸到 −0.5 dBFS，有削波风险。
- 原片无有效音轨（`volumedetect` mean < −60 dB）时直接用配音，不要凭空造 BGM 除非用户要求。
- 有旋律的曲子容易和人声抢频段；纯节奏（鼓组）更稳，但用户嫌单调时优先换曲而不是硬压音量。

## 7. 验收（缺一不可）

```bash
python3 scripts/audit_srt.py output/voz_es_mx_18s.wav output/voz_es_mx_18s.srt
python3 scripts/check_safe_area.py output/captions.ass --srt output/voz_es_mx_18s.srt --preview /tmp/safe
python3 scripts/verify_deliverable.py output/video_es_mx_18s_9x16.mp4 --expect-dur 18 --expect-size 1080x1920
```

`verify_deliverable.py` 给出：分辨率/帧率/时长、音轨是否存在、响度峰值（默认天花板 −2.0 dBFS，与混音链一致）、完整解码结果、抽帧路径。

`check_safe_area.py` 把 ASS 单独渲染在黑底上测字幕包围盒，不是靠肉眼估：TikTok 的顶部栏、底部文案/CTA、右侧按钮列都是固定遮挡区，任何一条 cue 的文本（含 12 px 底板余量）进入遮挡区或贴边即 `FAIL`，并可用 `--preview` 输出带红框的帧。

再人工看 3–5 帧确认文案逐字正确、没有双重字幕。

字幕必须用 `audit_srt.py` 过一遍，不要靠肉眼估。混音后的成片再查一次 `peak`：`≤ −2.0 dBFS` 才算安全（`volumedetect` 只到 0.1 dB 精度，正好压线时脚本按 `−2.0 +0.1` 容差放行）。

## 8. 交付

```
output/
├── voz_<lang>_<dur>s.wav
├── voz_<lang>_<dur>s.json       （timeline：每句真实起止，返工时靠它复现）
├── voz_<lang>_<dur>s.srt
├── captions.ass                 （可留，便于复现字幕样式与安全区检查）
├── video_<lang>_<dur>s_9x16.mp4
├── bgm_candidates/             （只在用户还没选曲时保留，纯音频）
└── generation_report.md
```

报告必须写：模型、接口、**实际推理设备**、耗时、音频时长/采样率、视频时长/分辨率/帧率、混音参数（BGM 曲名 + 增益 + 响度/峰值）、验收结果、失败信息。所有路径给绝对路径。结构照 `references/report-template.md`，实测值优先于计划值。

清理中间版本前先确认哪些是交付物，删除操作走废纸篓。**调试图、试听预览视频、临时切片一律删**；BGM 候选若要留就留在 `bgm_candidates/` 且只留音频。

## 常见坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 字幕在画面外/被裁 | 按 16:9 排版后直接缩放 | 按目标分辨率重新排版，重新分句 |
| 双层字幕重影 | 源画面已带硬字幕 | 换原始素材重出画面；音轨用 `-map 1:a -c:a copy` 从旧成片复用 |
| 字幕不出现 | 输入侧 `-ss`、缺 libass、字体未命中 | 改输出侧 `-ss`，换带 libass 的 ffmpeg，加 `fontsdir` |
| 字幕整体偏晚 | 用裁剪块长度当终点 | 跑 `audit_srt.py`，改成提前 0.03 s / 延后 0.08 s |
| 字幕抢跑 | 既留了 30 ms guard 又加 `lead` | `timeline_to_srt.py --lead` 保持 0 |
| 审计报「显示 1.20s 却不足 1.2s」 | 浮点算完再格式化，实为 1.199 s | 时间轴按整数毫秒生成；审计带 1e-6 容差 |
| 配音返回 JSON 不是 WAV | `clone` 是异步任务信封 | 轮询 `GET /v1/jobs/{id}`，再从 `audio.url` 取流 |
| 字幕比语音早结束 | 句中有逗号停顿，检测器把一句切成两段 | 审计脚本按「重叠最多」归属，同一 cue 的多段会合并 |
| 口型/节奏被拉快 | 用变速补时长 | 改停顿分布，不动语速 |
| 字幕时间对不上 | 沿用预设时间轴 | 从最终音频的语音边界反推 |
| 句间停顿检不出 | 多句整段合成，停顿太短 | 改逐句合成再拼接 |
| 混音后爆音 | 只压到 −1.5 dBTP 就编 AAC | 再降 1.5 dB，天花板 −2.0 dBTP |
| BGM 听不见 / 抢人声 | 增益 0.14 太低、0.28 太高 | 用 0.22，并实测句间空隙电平 |
| 曲库搜不到 | CC0 目录小、检索词太精确 | 换通用词；仍不够则回到内置曲库或用户素材 |
| 字幕压在点赞按钮/底部文案上 | 只按 16:9 习惯排版 | 跑 `check_safe_area.py`，必要时加大 `--margin-v` / `--margin-lr` |
| 换国家后重音全丢 | 实例化字体的 cmap 只覆盖了西语重音 | 换市场时重新核对 `áéíóúüñ¿¡` 之外的字符，必要时换字体族 |

## 9. 换成其他市场时要改什么

本 skill 的所有实测数值都是 es-MX 的，直接套用到别处会静默失效。切换市场时逐项确认：

| 项 | 现状（es-MX） | 换市场要做什么 |
| --- | --- | --- |
| TTS 音色 | `/v1/voices` 里的 `Español MX·*` | 先确认目标语言有内置音色，没有就提供参考音频走克隆 |
| `--lang` | `es` | 传目标语言代码（如 `pt`）；服务端只当提示用，会自动识别 |
| 文案长度系数 | 55 词 ≈ 16.5 s | 重新实测一次：葡语/西语语速接近，英语同词数更短，需重测 |
| 重音与特殊字符 | `áéíóúüñ¿¡` | 葡语要 `ã õ ç`，法语要 `œ à è`；`make_font.py` 的字形校验只覆盖西语集合 |
| 安全区 | 顶部 6.8% / 底部 11.5% / 右侧 16.7% | 各国 TikTok 的 CTA 与文案栏高度略有差异，改动后重新跑 `check_safe_area.py` |
