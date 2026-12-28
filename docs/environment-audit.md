# Video Reader 环境审计

## 范围与结论

本报告记录 2026-12-28 对当前工作区、插件包和运行中 DSH 的只读检查。目标仓库为本工作区下的 `dsh-video-read`，不是 DSH 源码 checkout。当前改动尚未安装到运行中的 Profile，因此本报告不把单测称为“已在 DSH 页面验证”。

## 本机与 DSH

| 项目 | 已验证事实 |
| --- | --- |
| 操作系统 | Windows 10/11 系列；Git Bash 标识 `MSYS_NT-10.0-26300` |
| 工作区 | 当前任务工作区（绝对路径不随报告发布） |
| 插件仓库 | 工作区下的 `dsh-video-read/` |
| DSH 运行时版本 | `0.4.0-rc.1`（通过 live `Runtime.getVersion`） |
| DSH 安装形态 | Desktop ASAR；运行时清单位于安装目录内嵌的 `dsh/package.json` |
| Node.js | `v24.19.0`（满足包声明的 `>=22`） |
| ffmpeg / ffprobe | `8.1.2`，两者均可执行 |
| Tesseract | 未安装/不在 PATH；插件若需要本地 OCR 应使用配置的视觉回退，否则明确标明不可用 |
| Python | `3.12.14`（DSH 随附 bundled Python）；标准库用于运行独立的形状检查脚本，不作为插件运行时依赖 |
| 插件当前 Profile 状态 | `Config.listConfigs` 返回 `include:dsh-video-read` / `status: absent`，当前运行时没有加载本工作区插件 |

## 插件如何搭建

这是一个 Node ESM 的 DSH bundle：`package.json` 声明 `dsh.bundle.patch` 指向 `cordis.patch.yml`，patch 插入 `dsh-video-read` Host entry；根 `index.js` 导出 `apply` 注册工具，`lib/client.js` 是浏览器设置页 bundle，Host 路由/进度/媒体模块放在 `lib/`。包不需要构建步骤；检查脚本直接由 Node 执行。配置页面可切换默认精简 / 完整工具面，调整帧预算、文本通道、下载画质与缓存阈值。

本机仓库建议的本地安装路径是 DSH 的 **Plugins → Add plugin** 选择 checkout 目录，或由有权限的 Plugin Manager 安装；本次没有修改 Profile、安装插件或切换启用状态。包使用 `%LOCALAPPDATA%`/工作区缓存与插件 settings 路径，不应把机器专属 cookie、token、缓存或 ASR 资产加入 Git。

## 依赖与风险边界

- Bilibili 公开元数据与取流在匿名访问下可用，但部分字幕或清晰度可能需要权限；无 cookie 不应被伪装成已登录或被建议绕过平台限制。
- 读视频可能触发下载、ffmpeg 抽帧与本地 ASR；大模型缺失时应明确失败或降级，不能把视觉抽样说成完整观看。
- 禁止提交 `.video-read/`、`.video-read-test/`、用户设置、cookies/headers、私有视频与密钥。仓库 `.gitignore` 已忽略两类缓存目录；报告只记录公开测试链接与脱敏状态。
- 本次对 B 站课程的实测使用了匿名访问和已有本地缓存，不要求登录、没有付费模型调用，也没有执行视频中的 notebook 代码。

## 现场/未覆盖项

本次运行 `Config.listConfigs` 证实当前 Profile 中 entry 缺失；因此无法安全地从正在运行的 DSH UI 实测设置页面、Host 路由或 HMR。未在此环境重新安装插件，因为那会改变用户 Profile。ffmpeg 和合成视频自测可验证本地媒体路径，但不能代替实时页面验证。Tesseract 缺失意味着本地 OCR backend 未验证；视觉 OCR 路由的 probe readiness 也不等同于付费/真实 OCR 请求已经成功。
