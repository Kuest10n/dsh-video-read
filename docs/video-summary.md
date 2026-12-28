# Transformer Decoder 代码课：真实插件使用总结

## 课程与证据

- 视频：[Bilibili BV1XMHDzvET7，第 12 P](https://www.bilibili.com/video/BV1XMHDzvET7/?p=12)
- 标题：`2-3 Transformer的Decoder代码解读`
- Probe 元数据：19:15（读取媒体时长 19:14.6），音视频流存在，852×480，官方字幕 0 条。
- 调用：先 `video_probe(source=...)`；再 `video_read(source=..., max_frames=20, transcribe="auto", include_timeline=true)`。实际在 Host 工具中完成；重复读取命中 24.2 MB 本地媒体缓存。
- ASR：`whisper.cpp` 超出 timeout budget，返回 `E_TRANSCRIPT_TIMEOUT`。结果说明继续返回 frames only、`Reader text: none`、无 cue、视觉证据-only；它没有提供可引用的口播逐字稿。
- Frames：20 张均匀样本，首帧约 00:00、末帧约 19:13；平均采样间隔约 58 秒，最大约 61 秒。输出原先误报 `(adequate)`；这是插件修复触发点。全片首尾都有样本，只证明时间跨度覆盖，不证明中间内容连续或完整覆盖。

## 可从画面观察的课程内容

取样帧显示课程使用 The Annotated Transformer notebook：EncoderLayer 结构后进入 Decoder；Decoder 是 N=6 个相同层的堆叠，forward 接收 `x, memory, src_mask, tgt_mask` 并逐层处理后做最终归一化。DecoderLayer 比 Encoder 多一条 encoder-memory attention 支路；画面中可见 self-attention、source-attention、feed-forward 三个子层与 residual / LayerNorm 组织。附近样本还展示 sinusoidal positional encoding、完整模型构造及训练章节标题。

这些是离散截图能证实的画面陈述；没有字幕或成功 ASR，不能声称覆盖课程完整讲解、准确逐行代码或给出未经画面核对的台词时间戳。Transformer 的张量形状是下方 mini-project 明确声明的学习契约，不是宣称视频逐项讲过的事实。

## 对工具的实际评价

1. **ASR 降级可见但不够突出**：工具 notes 中明确写出 `E_TRANSCRIPT_TIMEOUT`，并说“continuing with frames only”，不是完全静默失败。但成功返回的 20 张图让 Agent 容易把整个阅读误判为完成；结构化部分状态、重试建议与更靠前的失败摘要更利于可靠调用。
2. **稀疏抽样原先被叫作 adequate**：约一分钟才一帧无法可靠追踪代码滚动/口播变化。最终修复令阈值默认 30 秒，超过平均阈值或最大间隔超过两倍阈值均标记稀疏 spot check，并明说不是连续或完整覆盖。
3. **探测建议需匹配工具面**：实测时默认精简入口只有 `video_read`、`video_probe`、`video_cache`；通用建议中的 `video_frames mode="times"` 需要完整工具面，而 `video_read` 不接受 `times` 参数。最终修复后默认面保留这四个并新增常驻 `video_run_status`，建议文案引导在 `video_read` 中用 `start/end/max_frames` 重读窄时间段，精确 `times` 只在 full surface 暴露。
4. **预算与隐私**：本次匿名 B 站访问成功且本地已有缓存。Probe 曾显示 SenseVoice 与 whisper 均 ready，但实际走 whisper 后超时，说明“ready”不等于此片一定能在预算内完成；应把实际引擎与降级结果结构化显示。

## 结论限制

本次为真实插件工具读取，不是仅凭搜索结果写总结；但 ASR 失败、无字幕和 20 帧稀疏抽样意味着只能交付视觉观察层面的总结。没有执行视频附带 notebook 或下载配套工程，不能声称完成了教学代码原样复现；mini-project 是独立的安全教学检查器。

## 使用后的批评与修复验证

真实使用后由独立子代理追加批评：失败是可见的，但自动转写超时只在 notes 中，成功的 frames 返回容易让调用者忽略“文本通道失败”；稀疏样本被叫作 adequate 会误导为充分观看；默认面缺少进度入口，超时后无法追查；并且不能用视觉摘要冒充课程完整讲解。最终修复把失败变成 `reader.status/partial/error` 结构化字段、增加 480 秒上限、将覆盖度改判为 sparse 并附限制说明、常驻状态入口、限制日志资源与状态隐私。

这些是**修复后的自动化回归结果**，不是对真实课堂内容的重读：作者确认真实使用发生在修复之前，ASR 未产出可引用逐字稿；修复没有补造字幕、没有追加付费识别，也没有改变 20 张样本的视觉证据。`shape_contract.py` 是依据截图里的 Decoder 接口独立编写并由 bundled Python 实跑通过的形状/因果 mask 小项目，不是视频 notebook 原样执行。
