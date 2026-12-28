# Video Reader 插件改动、审计与验证记录

## 变更摘要

### 本轮实测驱动的变更

- **覆盖度保守化**（`lib/frames.js`、`lib/client.js`、`README.md`）：默认警告阈值由 90 秒降至 30 秒；平均间隔超阈值，或最大间隔超阈值两倍，均判为 sparse。警告明确说明抽样是稀疏 spot check，不是连续或完整内容覆盖。用户设置帮助文案同步。
- **回归测试**（`scripts/m15-test.mjs`、`scripts/client-test.mjs`）：构造持续 19:14.6、20 帧间最大 gap 约 61 秒的全跨度样本，要求 `sparse` 和覆盖局限警告；客户端检测阈值与文案。
- **默认诊断入口**（`index.js`、`scripts/self-test.mjs`、`README.md`）：`video_run_status` 常驻 reader surface，超时/部分结果的下一步不会再指向默认隐藏的工具。
- **避免 ASR 静默降级**（`index.js`、`scripts/self-test.mjs`）：auto-ASR 设了 120 秒至 480 秒的有界预算（可用配置覆盖，且同样受 480 秒封顶）；结果 `reader.status/partial/error` 机器可读，超时与失败不再只藏在 notes。错误摘要不回显原始路径/URL。
- **运行状态资源与隐私边界**（`lib/progress.js`、`index.js`、`scripts/m15-test.mjs`）：run log 单文件最大 256 KiB、最多 30 个/8 MiB；尾读只从文件读限定字节；状态工具拒绝路径式 run ID，输出显式字段且不返回本地 artifact/cache 路径。只保留 latest progress snapshot，历史 ID 仅有 log tail。
- **学习项目与交付文档**：`docs/environment-audit.md`、`docs/video-summary.md`、`docs/transformer-mini-project.md` 记录本机边界与真实使用证据。根目录 `shape_contract.py` 是纯 Python/标准库、独立编写的形状和 causal-mask 负例检查，不执行下载课程代码。

### 接手前工作区已有的未提交改动

检查开始时工作区不是干净状态；已有 `0.9.0` Reader surface、自动转写/章节/覆盖、缓存治理及多份核心代码和脚本修改。`README.md` 与 client bundle 已有整块版本说明等更改；不能将这些全部冒认成本次新写。本轮只在这个既存 worktree 上增量编辑，不做全仓重置。

## 审计检查单

| 检查项 | 结果与证据边界 |
| --- | --- |
| 视频获取和字幕/ASR/画面分层 | 实测无字幕与 whisper timeout 时仍返回帧；最终实现增加有界 ASR deadline 和结构化 `reader.status/partial/error`，并通过本地合成媒体回归验证契约。真实网络 ASR timeout 场景未重复收费调用。 |
| 画面证据覆盖 | 初始行为可把全跨度稀疏取帧报成 adequate；本轮阈值与最大间距判定已修复并加 regression。它仍是采样，不等于连续观看。 |
| reader surface 工具文案 | reader-only 推荐重写为 `video_read` 的 `start/end/max_frames`，精确 `times` 仅适用于 full surface；`video_run_status` 现常驻默认面，便于追查降级结果。 |
| URL/错误/进度隐私 | 独立复核提出的路径输出、run_id traversal 和无上限日志问题已由显式 run-status schema、run ID 格式校验、256 KiB/30 files/8 MiB 上限及有界尾读处理；URL/UNC/local path redaction 有专项回归。 |
| Tesseract/视觉 OCR | 本机 tesseract 不可用；只能由配置和 readiness 声明提示视觉回退，不代表实际视觉模型调用已测。 |
| 安装后 DSH UI/Host | 当前 Profile 对应插件 `absent`，没有进行安装/启用，故未声称真实页面/HMR 完成验收。 |

## 验证矩阵

下表为最终代码状态的实际命令与结果。测试目录为仓库根；自测从新建的隔离临时目录运行并在结束后仅删除该目录。报告不记录机器专属绝对路径。

| 验证 | 证据 | 状态 |
| --- | --- | --- |
| 全部改动 JS/MJS 与入口 import | `node --check` 逐文件通过；真实 ESM import 退出 0：`LOADED dsh-video-read function tools,fs,attachments,workingDirectory,llm` | 通过 |
| `node scripts/m15-test.mjs` | `ALL OK 170/170`，退出 0 | 通过 |
| `node scripts/panel-test.mjs` | `ALL OK 67/67`，退出 0 | 通过 |
| `node scripts/client-test.mjs` | `ALL OK 46/46`，退出 0 | 通过 |
| 隔离目录 `node scripts/self-test.mjs` | `62/62 checks passed`，退出 0；日志目录已清理 | 通过 |
| Bundled Python `shape_contract.py` 含负例 | `shape and causal-mask checks passed`，退出 0 | 通过 |
| Git diff whitespace/secret scope | `git diff --check` 退出 0（仅行尾提示）；对仓库文本做凭据模式扫描无命中，对报告做本机路径/凭据复查；精确暂存并确认无缓存/设置/模型 | 通过 |
| Runtime DSH UI | 插件未安装，Profile config 缺失 | 不可在当前状态验证 |

## 最终版本与发布记录

- 被测代码提交：`fede1a70ba6a0435ae776a04e1c9a7c3dc617270`（`feat(0.9.0): make video reading honest and observable`）；提交树 `b1b9137b32d52d0f06c50caee88b7a2fd7b75736`。测试之后只调整了验证报告文字与空白，未改产品代码。
- 推送：`main -> main`，远端从 `7793025d42f5e23b93ae4ac9e639c2766270e1f3` 更新到 `fede1a7`，Git 退出码 0（非强制推送）。提交仅包含 29 个源码、测试、skill 与报告文件；未包含 `.video-read/`、模型、设置、cookie、密钥或本机绝对路径。后续只含验证记录的文字提交不改动被测代码。

## 当前限制

本机全仓已有改动，不能假定每个 Git diff 都来自本轮；接手时已有 0.9.0 未提交工作，本轮增量修复、补回归和文档，提交时按文件级路径审阅。以上 345 项断言均由本地确定性夹具/合成媒体驱动；它们不等价于真实 DSH Profile 安装、浏览器面板/HMR、真实网络 ASR 超时、付费视觉 OCR 的成功验证。安装与真实云端路径保持 `BLOCKED/未验证`，不声称已做。Git 发布状态以仓库实际提交为准，只有 `git push` 成功才报告已上传。
