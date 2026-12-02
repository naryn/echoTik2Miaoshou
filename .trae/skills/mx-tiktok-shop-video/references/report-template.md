# 交付报告模板（generation_report.md）

按下面结构写，实测值优先于预期值；不确定的项写「未测量」而不是估算。

```markdown
# <产品> es-MX 带货视频生成报告

生成时间：YYYY-MM-DD HH:MM（Asia/Shanghai）

## 1. 环境与接口
- TTS 模型：VoxCPM2（<模型目录>）
- 服务地址：http://127.0.0.1:8766（本机，无 API Key）
- 实际推理设备：mps（来自 `GET /v1/system`，非预期值）
- 使用接口：POST /v1/tts/clone（multipart，参考音色 <voice_id> <音色名>）
- 参数：cfg_value=2.0 / inference_timesteps=10 / language=es
- ffmpeg：<路径>（含 libass）

## 2. 文案
（原文逐句列出，标注词数与是否改动）

## 3. 音频
- 合成耗时：<s>（含 N 次迭代）
- 时长：18.000 s
- 采样率/声道/位深：48000 Hz / mono / 16-bit
- 响度：mean <dB> dB，peak <dBFS>
- 时长对齐手段：<停顿重排 / 逐句合成>，未使用 atempo 或变速
- 迭代记录：第 1 版 <时长> → 原因 → 第 2 版 ...

## 4. 字幕
- 时间轴来源：voz_<lang>_<dur>s.json（`gen_voice.py` 输出的逐句真实起止）
- 文件：voz_<lang>_<dur>s.srt（UTF-8 无 BOM）
- 条数：N
- 审计：`audit_srt.py` 结果（起点/终点偏差、最小句间距、最短显示时长）
- 安全区：`check_safe_area.py` 结果（字幕包围盒范围、是否命中遮挡区）
- 样式：<字体> <字号>px，左右 <px>，底部 <px>，<行数上限> 行

## 5. 视频
- 源：<路径>，<宽>x<高> <fps>，时长 <s>
- 内容矩形（cropdetect）：<w:h:x:y>，据此裁切而非模糊占位
- 输出：1080x1920 / <fps> / 18.000 s / <MB>
- 编码：libx264 crf 18，AAC 192k 48k
- 放大倍数：<x>（说明是否插值、细节是否偏软）

## 6. 混音
- BGM：<曲名>（<来源/许可>），增益 <0.22>，淡入 0.6 s / 淡出 1.2 s
- 链路：amix(normalize=0) → loudnorm I=-14.5 TP=-1.5 → alimiter → −1.5 dB
- 实测：Integrated <LUFS> LUFS，True peak <dBTP>，无削波

## 7. 验收
| 项 | 结果 |
| --- | --- |
| 分辨率/帧率 | |
| 时长 | |
| 音轨 | |
| 峰值 | |
| 解码 | |
| 字幕时间轴审计 | |
| 竖屏安全区 | |
| 字幕抽帧 | |
| ASR 回读 | |

## 8. 已知限制
（插值放大、CC0 曲库有限、方言只能人工确认等，逐条写清楚）

## 9. 失败信息
（若某步失败，记录原始报错与绕过方式；无则写「无」）
```

## 写作要求

- 「实际推理设备」「实际时长」「实际峰值」必须来自命令输出，不能照抄计划值。
- 每次返工都记一行「原因 → 处理」，便于复现。
- 涉及密钥（Freesound token 等）只写「存于 ~/.freesound_key」，不写明文。
