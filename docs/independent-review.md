# Independent Security / Reliability Review

**Reviewed workspace:** `dsh-video-read/` (repository-relative; machine paths omitted)
**Review scope:** current working-tree state, especially `index.js`, `lib/progress.js`, `lib/panel.js`, `lib/client.js`, and `scripts/m15-test.mjs`. This repository already contained extensive unrelated and historical uncommitted changes. No reset, cleanup of existing cache paths, commit, push, real Bilibili/account access, or paid-model call was performed. The only temporary data created by the successful isolated integration test was removed from its own temporary directory.

## Executive result

The requested changes improve agent-facing diagnostics: transcript-tool failures are represented in a structured result, progress/log persistence failures can produce warning diagnostics, selected error codes are allowlisted, and the panel renders available diagnostics. The synthetic integration and targeted suites passed. The review is **not a clean security sign-off**: default reader-mode ASR still lacks the transcript tool's explicit timeout and its failure status is not exposed as a structured field; run-status availability/history and log retention have material limitations. No issue was directly tested against a live DSH host or network service.

## Findings

| ID | Severity | Location | Finding / impact |
|---|---|---|---|
| R1 | **P1 – reliability** | `index.js:703-748` (especially `714-722`, `745-750`) | The reader's optional auto-ASR records `readerTextStatus` internally (`failed`, `empty`, `aborted`, etc.), adds a note, then continues to frame extraction. That status is not included in the returned structured reader value. An agent can therefore receive a successful-looking frame result without a machine-readable indication that the requested text channel failed. Unlike `transcriptTool`, this call also does not pass an explicit deadline/timeout to `transcribeWithEngine`; a stalled ASR operation can outlive the transcript tool's finite budget (subject to cancellation from the execution signal). **Recommendation:** return a stable reader text-channel status/error object and apply a bounded timeout to this ASR path. |
| R2 | **P2 – agent observability** | `index.js:2583-2594` | `video_run_status` is registered only when `toolSurface === 'full'`. The default surface registers only `video_cache`, `video_probe`, and `video_read` (also verified by the self-test). Agents using the default reader surface cannot query the progress/status tool. **Recommendation:** expose the status tool on the default surface or make its unavailability explicit in the user-facing configuration/tool guidance. |
| R3 | **P2 – status semantics** | `index.js:2522-2538` | A requested `run_id` does not recover a historical progress snapshot: the code selects no snapshot when an ID is requested and can only return whatever log path handling supports. Since persisted progress keeps the latest snapshot rather than a per-run snapshot index, callers must not interpret this as historical run-state lookup. **Recommendation:** document the distinction or persist/index bounded per-run snapshots. |
| R4 | **P2 – resource exhaustion** | `lib/progress.js:126-145`, `151-172` | Run-log writes append without an evident byte/age cap; log reading loads the file before returning its tail. Repeated or long runs can grow disk use and cause large transient memory reads. **Recommendation:** cap/rotate logs and read only the required tail from disk. |
| R5 | **P2 – privacy boundary** | `lib/progress.js:151-172`; UI rendering at `lib/client.js:683` | Snapshot sanitization covers selected fields, but the returned object still spreads persisted fields such as `title`, `artifactsDir`, and `logPath` without the same field-by-field redaction. The panel also deliberately displays `artifactsDir`. This can reveal local path/title data to callers with access to run status or the panel. No secret was observed in tests; the concern is residual exposure, especially if status is surfaced beyond the local user. **Recommendation:** define an explicit status response schema and sanitize every user/agent-visible field; make raw local paths opt-in if needed. |

### Validated behavior / mitigations in the current state

- `transcriptTool` has a finite ASR/OCR budget, attempts channel-specific error reporting, and returns structured `error`/`channels`/`timedOut` information when no selected text channel succeeds (`index.js:2126-2157`, `2159-2243`, `2245-2360`). This does not close R1 for the separate reader auto-ASR path.
- Progress/log write failures have warning-diagnostic coverage in the targeted tests; the panel displays `diagnostics.warnings` when present (`lib/client.js:678-683`).
- Error-code handling uses a safe allowlist in `lib/progress.js`; `E_SHERPA_MISSING` is included. Redaction tests cover signed URL credentials and local paths. These checks reduce exposure but do not address the unfiltered snapshot fields in R5.
- The current worktree also includes reader-surface recommendation adjustments in `index.js`. A focused runtime attempt for those recommendations did **not** produce a product verdict: the temporary harness used a Windows drive path as an ESM URL and failed with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. Do not count that as a passing test.

## Verification evidence

All successful commands below were run from the repository root with Node `v24.19.0`. The synthetic self-test was run from a fresh temporary working directory so it did not write under the repository's pre-existing `.video-read` / `.video-read-test` paths.

| Validation command / check | Result |
|---|---|
| JavaScript/MJS syntax check over 20 files (one validation loop) | Passed: `SYNTAX_OK files=20`. |
| Import check for `index.js` and its DSH tool registrations | Passed: `LOADED dsh-video-read function tools,fs,attachments,workingDirectory,llm`. |
| `node scripts/m15-test.mjs` | **167/167 passed.** |
| `node scripts/panel-test.mjs` | **67/67 passed.** |
| `node scripts/client-test.mjs` | **46/46 passed.** |
| Isolated `node scripts/self-test.mjs` (command below) | **59/59 passed**, including synthetic media extraction, scripted OCR, clip modes, transcript exports, tool-surface checks, text-only fallback, and local/unsupported-source errors. |

Successful isolated self-test invocation (with `<plugin-root>` and `<temp-dir>` substituted for local absolute paths):

```sh
tmp="<fresh-temp-dir>" && (cd "$tmp" && node '<plugin-root>/scripts/self-test.mjs'); code=$?; rm -rf "$tmp"; exit $code
```

**Count:** 6 successful validation invocations (one 20-file syntax loop, one import check, and four test-script invocations), with **371/371 test assertions** across the four test scripts. There were also three unsuccessful exploratory attempts that do not constitute product failures: two self-test setup/temporary-path attempts and the recommendation harness ESM-path attempt described above. No build command was run because the project verification recipe specifies the checks above and does not specify a build step.

## Changes included in the reviewed working-tree scope

- `lib/progress.js`: progress/log persistence diagnostics and safe-field/error-code handling, including `E_SHERPA_MISSING`.
- `lib/client.js`: rendering of persisted progress diagnostics warnings.
- `index.js`: transcript structured failure reporting and reader-surface recommendation adjustments.
- `scripts/m15-test.mjs`: coverage for redaction and progress/log failure diagnostics.
- Existing worktree changes outside the narrow review files were left as found; this report does not attribute all repository changes to this review.

## Residual limitations / not verified

- No live DSH UI/browser or actual host run was exercised; no real Bilibili, account, network subtitle retrieval, or paid model was used.
- The reader-mode recommendation runtime check remains unverified because its test harness import failed before exercising plugin code.
- The pre-existing repository cache/data directories were intentionally preserved and not audited or cleaned.
- R1–R5 remain recommendations/findings; this audit pass did not change implementation code after the parent requested report-only completion.

## 修复闭环（主代理在独立复核之后追加）

以上是独立复核对**复核当时**工作树的报告，保留其原始发现与计数，不把它改写成复核代理已在修复后复测。主代理随后完成以下修改并自行验证：

- **R1：** `video_read` 自动 ASR 新增有界 deadline（默认随片长增长，120–480 秒，可由预算配置覆盖但封顶 480 秒）；返回机器可读的 `reader.status` / `reader.partial` / `reader.error`，超时或失败仍保留画面但不再只是成功外形加备注。超时回归与错误摘要脱敏断言通过。
- **R2：** `video_run_status` 现在默认 `reader` 工具面常驻；默认面共四个工具，另三个是 `video_read`、`video_probe`、`video_cache`。推荐动作不再指向默认不可见的工具。
- **R3：** 状态工具说明明确“只保留最近一次进度快照；指定旧 run_id 仅返回该运行的日志尾，不返回历史快照”。不把日志尾包装成历史状态。
- **R4：** 运行日志有界轮转（单文件 256 KiB、最多 30 个、总量 8 MiB），尾读只读取受限字节；边界回归通过。主代理末轮另修正了轮转后边界的识别。
- **R5：** `video_run_status` 改为显式白名单字段输出，不再展开原始持久化对象的本地 `artifactsDir` / `logPath`；run_id 拒绝路径式输入，错误摘要不回显原始本地路径或带凭据 URL。面板自身仍是本机设置页，其必要路径展示不等于返回给 Agent 的状态对象。

最终回归的版本、命令和计数见 `docs/plugin-changes.md`。R1–R5 的修复是主代理实现的，独立复核代理没有做第二次安全签核；真实安装后的 DSH 页面仍未验证。
