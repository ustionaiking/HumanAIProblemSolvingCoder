# 行迹 Xingji

**人机协同问题解决过程编码工作台**<br>
A research workbench for coding how students solve problems with AI

[中文](#中文) · [English](#english) · [本地运行 / Quick start](#quick-start) · [环境配置与更新 / Setup and updates](docs/环境配置与更新.md) · [示例编码表 / Sample codebook](backend/fixtures/book.csv)

**AI 列出了两种方案，就能说学生比较过它们吗？**<br>
**If AI offers two options, has the student actually compared them?**

行迹把录屏、口述和人机对话放在同一条时间轴上。教师和研究者可以回到学生做决定的那一刻，核对谁说了什么、做了什么，再给这段行为标上研究标签。

Xingji aligns screen recordings, spoken explanations and chat messages on a timeline. Researchers can replay a decision, identify who acted and link each behavioral code to the evidence behind it.

## Quick start

**macOS · Python 3.11 · FFmpeg / ffprobe**

已有安装请先看[更新步骤](docs/环境配置与更新.md#4-更新已有安装)，备份工作区后再拉取新版。首次试用可直接执行下方命令。

已下载 ZIP 的用户先解压，在含 `main.py` 的目录打开终端，跳过前两行。安装依赖时通常需要联网。前端已构建，无需另启前端服务器或安装 Node.js。导入音视频前请确认 `ffmpeg` 和 `ffprobe` 可用。<br>
Already downloaded the ZIP? Open a terminal in the extracted folder containing `main.py` and skip the first two lines. The UI is prebuilt. Install FFmpeg for recordings.

```bash
git clone https://github.com/ustionaiking/HumanAIProblemSolvingCoder.git
cd HumanAIProblemSolvingCoder
python3.11 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
bash scripts/start.sh
```

默认打开 [http://127.0.0.1:18779](http://127.0.0.1:18779)。以后在同一目录运行 `bash scripts/start.sh`，也可双击 `启动行迹.command`。按 `Ctrl+C` 停止服务。<br>
The app opens on the local address above. On later runs, double-click `启动行迹.command`. Press `Ctrl+C` to stop the server.

**第一次打开**，在「项目管理」点「查看示例」（已有项目时从「更多」进入），进入工作台选一条行为，核对原始证据和编码。示例采用虚构记录，不含可播放的实验原片。要导入自己的文件，请返回「项目管理」新建项目。

| 我想做什么 | 需要自己准备什么 | 在哪里操作 |
| --- | --- | --- |
| 先看编码过程 | 无需录屏或 API Key | 项目管理 → 查看示例 |
| 用自己的录屏人工编码 | FFmpeg、MP4、编码表，可先用[示例表](backend/fixtures/book.csv) | 新建项目 → 添加学生和录制 → 研究材料 → 视频分析 → 完全人工编码 |
| 让模型提取行为或建议编码 | 支持相应输入的模型、服务地址、模型 ID、自己的 API Key | 模型设置 → 添加模型 → 测试并保存 → 设为当前 |
| 在本机转写或识别文字 | 转写用 whisper-cli 和本地模型，屏幕识别用 macOS Vision | 视频分析 → 自定义时间段 → 本机处理工具 |

**接入自己的模型**　选择接口预设，按服务商控制台填写 Base URL 和模型 ID，在密码框输入密钥。使用视频抽帧时启用图片输入。测试会向所填地址发送测试内容，可能计费，成功后密钥存入本机 macOS 钥匙串。确认「当前使用」后，在「视频分析」先预览选段和原声设置，获得授权后再发送。**人工主导编码也会调用模型**，只想本机操作请选择「完全人工编码」。

**本机保存**　默认在 `data/` 创建数据库并保存导入副本。引用模式下请保留原文件。仓库不提供实验数据、密钥或模型权重。换电脑时请单独迁移研究资料并重新配置自己的模型。详见[启动与排错](docs/启动说明.md)。

**First run** · Choose 项目管理 → 查看示例 for a fictional offline session. Create a separate project for your own recordings. For cloud analysis, open 模型设置 → 添加模型, enter your provider URL, model ID and API key, then choose 测试并保存 and 设为当前. The test contacts the provider and may incur charges. Keys stay in the macOS Keychain. Only 完全人工编码 skips model calls when coding your own video.

<details>
<summary>前端构建与可选工具 / Frontend build and optional tools</summary>

若缺少 `frontend/dist/index.html`，或修改了前端源码，请安装 Node.js 和 npm，在项目根目录运行以下命令后再启动。<br>
If the frontend build is missing or you have changed the UI, install Node.js and npm, then run the following from the repository root before starting the app.

```bash
(cd frontend && npm install && npm run build)
```

本地转写需要 `whisper-cli` 和本机模型，屏幕文字识别使用 macOS Vision。端口、数据目录和可选模型配置见[启动说明](docs/启动说明.md)。<br>
Local transcription requires `whisper-cli` and a local model. Screen text recognition uses macOS Vision. See the [setup guide in Chinese](docs/启动说明.md) for port, storage and optional model settings.

</details>

### 让 AI 帮你在本机启动

可以把下面这段话连同仓库地址交给你的 AI 助手。

> 请先读 README、AGENTS.md 和 docs/启动说明.md。行迹用于对照录屏和人机对话，复核学生行为并导出编码。请检查本机 Python 3.11、FFmpeg 和前端成品，缺少什么先告诉我。用项目虚拟环境启动服务，检查 /api/health，在空白工作区用「查看示例」验证。保留已有数据，不读取我的密钥和实验文件，不调用云模型。完成后告诉我访问地址、停止方式，以及在哪里导入自己的材料和配置模型。

![行迹编码工作台设计稿，左侧回放学生录屏并显示证据时间轴，右侧核对行为主体与编码。Xingji mockup showing playback, evidence and coding decisions.](docs/界面稿/05_编码工作台.png)

*工作台设计稿 · 虚构案例，图中 06:02 的建议仍待复核。下表展示最终判断。*<br>
*Design mockup with fictional data. The suggestion at 06:02 is pending review. See the [final decisions](#english).*

## 中文

### 同一段录屏，为什么只计入两次学生行为？

一名学生正在和 AI 一起开发「期末学习管家」。老师想知道，学生有没有比较不同的展示方案，又有没有实际测试自己提出的功能。

| 录屏时间 | 可以核对的证据 | 研究者的判断 |
| --- | --- | --- |
| 06:02–06:07 | AI 提议用列表或日历展示复习任务。 | **排除**。提出两个选项的是 AI，此时还看不到学生的取舍。 |
| 06:12–06:20 | 学生口述“列表要逐条翻，我想一眼看出考试冲突。”随后向 AI 发送“用日历吧，同一天有两门就标红。” | **C02 方案比较**。学生说明了列表的局限，也给出了选择日历的理由。 |
| 07:35–07:54 | 学生在同一天录入两门考试，画面出现红色提醒。学生说“确实标红了，我再看一眼两门课的时间。” | **C03 测试验证**。录屏显示实际操作，口述表明学生检查了结果。 |

这段虚构示例有 **6 条证据、3 个候选事件、2 条确认记录**。按事件编号可以从[预期结果](backend/fixtures/expected.csv)查回[原始证据与复核决定](backend/fixtures/session.json)。[示例编码表](backend/fixtures/book.csv)还列出了每项指标的定义、纳入条件、排除条件和正反例。

### 怎样用自己的材料做研究

1. **准备材料。** 在「项目管理」新建项目，粘贴学生编号，或导入含「姓名」「学号」的 .xlsx 名单，可附「专业」「批次」「分组」。为学生添加录制，在「研究材料」拖入 MP4。录音、字幕、对话和操作日志可以按需补充。
2. **明确判断标准。** 在「编码体系」导入 Excel 或 CSV，核对编号、名称和定义后点击「导入并应用」。可以先用上面的示例编码表试做。
3. **确定分析范围。** 在「视频分析」选择完整视频或自定义时间段，再选择编码方式。想独立判断时，可先让 AI 只提取行为和时间，也可以全程手工记录。
4. **回看并定码。** 在「编码工作台」点击行为记录，回放对应片段，核对主体、时间和证据。可以采纳或修改建议、排除无关记录、暂缓判断，也可以补录遗漏的行为。

| 视频分析方式 | AI 做什么 | 研究者做什么 |
| --- | --- | --- |
| 完全人工编码 | 不调用模型 | 自己定位、记录行为并选码 |
| 人工主导编码 | 提取行为和起止时间，不推荐编码 | 回看证据，独立选码 |
| AI 辅助编码 | 提取行为，按编码表推荐候选编码 | 核对依据，决定是否采纳或修改 |

### 能导出什么

- **单次录制**用于逐条核查。在「数据导出」选择「完整研究数据」，可得到含编码结果、原始证据、编码体系、待复核记录和项目信息的五表 Excel。也可单独导出编码结果或待复核清单，另有 CSV、JSON 格式。
- **项目分析**用于查看同一项目中的学生、分组和指标汇总。只有已确认的有效学生行为进入统计。同一事件有多个标签时，编码结果按标签分行，统计行为次数时按事件编号去重。

### 试用与数据保护

[在本机启动行迹](#quick-start)后，导入一段不含个人信息的短录屏和示例编码表，选择「完全人工编码」进入工作台。播放到目标位置，点击「新增行为」，填写行为和时间，保存后核对证据并确认编码。**这条路径无需模型密钥。**

使用云模型前，请确认研究授权覆盖所选材料，核对所用模型、发送时段、画面、原声和预计调用次数。已发出的请求无法撤回。公开分享前请检查截图和导出表，勿提交真实名单、录屏、数据库、备份或密钥。

### 什么时候用时间轴

视频工作台左侧是录屏和时间轴，右侧点一条行为就能在原处复核。点行为色块回看，拖动轨道浏览前后时段。太短或重叠的行为，可点「选择行为」按时间定位。放大和缩小只改变可见时段，分析选段另行核对。

勾选「隐藏 AI 建议」后，原辅助草稿会保留，取消隐藏可找回。重新定码时需手动确认替换原稿。模型记录按提交时的表单区分独立判断和辅助复核。这个标记不能证明研究者一直没看过建议。

### 改完后怎么保存

在「视频分析」点「编码体系」，选中指标后点「编辑」和「保存修改」。同一模板在选择框里只有一个位置，旧版收在「历史版本」。要移除整套可点「删除模板」或「批量删除模板」，误删可在「恢复模板」找回。已有录制仍保留原定义。只改几项时用「新增指标」「再加一项」或「批量删除指标」。

| 正在做什么 | 什么时候保存 |
| --- | --- |
| 调整本条时间 | 先处理已有草稿，再调整起止。点「保存时间」填写原因，新记录需要重新复核。点「恢复原时间」可取消调整 |
| 修改已有行为的复核内容 | 通常停笔约 1 秒存草稿。需手动通过复核才计入正式结果。修改已通过的记录只存草稿时，原结论仍有效 |
| 文字校对 | 停笔约半秒存草稿。提交校订后才更新正式内容 |
| 系统设置 | 修改后约 0.8 秒开始保存，也可点「立即保存」 |
| 新增行为、选段、模板 | 分别点「保存补录」、确认选段、点「创建并启用」或「保存修改」。仅预览不会发送视频 |
| 模型配置、提示词 | 分别点「测试并保存」和「生成新版本」。测试会连接模型服务，密钥不自动存草稿 |

复核和文字校对都可点「保存草稿」或按 **⌘S / Ctrl+S**。看到已保存提示再关页。如果复核草稿写入失败，自动保存会暂停。请保留页面，先把未保存的研究文本复制到受保护的本机位置，确认本机服务恢复后重试。遇到版本冲突先核对新旧内容。强制退出可能丢失尚未写入的输入。

在「系统设置 → 存储与备份」点「创建备份」。备份只包含已写入的数据，项目内媒体副本按设置选带。外部引用的录屏和导出文件请单独保管。

**验证范围**　合成录屏和模拟模型已用于检查复核与导出流程。真实学生录屏上的自动识别准确率仍待评估，研究者需回看证据。[查看验收记录](docs/TESTING.md)

## English

### Three events, two confirmed observations

A student is building a study planner with AI. The teacher wants to know whether the student weighed alternative designs and tested the feature they requested.

| Recording time | Observable evidence | Review decision |
| --- | --- | --- |
| 06:02–06:07 | AI suggests a list or a calendar for revision tasks. | **Exclude.** The options came from AI. There is no evidence yet that the student compared them. |
| 06:12–06:20 | The student explains that a list requires scrolling and that exam conflicts should be visible at a glance. They choose a calendar and request a red alert for two exams on the same day. | **C02 · Comparing alternatives.** The student gives a reason for choosing one design over the other. |
| 07:35–07:54 | The student enters two exams on the same date. A red alert appears, and the student says they see it. | **C03 · Testing and verification.** The student runs a test and checks its outcome. |

The fictional example contains **6 pieces of evidence, 3 candidate events and 2 confirmed observations**. Match the event IDs in the [expected output](backend/fixtures/expected.csv) to the [evidence and review decisions](backend/fixtures/session.json). The [sample codebook](backend/fixtures/book.csv) includes definitions, inclusion and exclusion criteria, examples and counterexamples.

### Working with your own recordings

The interface is in Chinese. The labels below match the controls in the app.

1. **Prepare a session.** Create a project in 项目管理. Paste participant IDs or import an Excel roster. Add a recording for one student and drop an MP4 into 研究材料. You can also add audio, subtitles, chat transcripts and activity logs.
2. **Define the codes.** In 编码体系, import an Excel or CSV codebook. Check the IDs, labels and definitions, then select 导入并应用 to apply it.
3. **Select the scope.** In 视频分析, choose the full recording or a custom interval, then pick a mode below.
4. **Review the evidence.** In 编码工作台, select an event to replay it. Check the actor, timing and supporting evidence. Accept or revise a suggestion, exclude the event, defer the decision or add a missed event.

| Mode | Model contribution | Researcher’s role |
| --- | --- | --- |
| Manual · 完全人工编码 | No model calls | Locate events, describe them and assign codes |
| Researcher-led · 人工主导编码 | Identify events and timestamps without suggesting codes | Review the evidence and code independently |
| AI-assisted · AI 辅助编码 | Identify events and suggest codes from the codebook | Verify each suggestion and make the final decision |

### Research outputs

- **One recording.** In 数据导出, choose 完整研究数据 for an Excel workbook with five sheets covering confirmed codes, source evidence, the codebook, pending decisions and project metadata. You can also export just the results or review queue. CSV and JSON are available.
- **One project.** 项目分析 summarizes confirmed student behavior by participant, group and indicator. An event with several codes produces one row per code. Count distinct event IDs to measure how often a behavior occurred.

### First trial and privacy

Follow the [quick start](#quick-start) and use a short recording without personal information. Import the recording and the sample codebook as described above. Choose 完全人工编码, open the workbench and pause at an action of interest. Select 新增行为 to add the event, save it, review the evidence and confirm the code. **No API key is required for this workflow.**

Before using a cloud model, check that your research permissions cover the selected material. Review the provider, time ranges, frames, audio setting and estimated request count. Sent requests cannot be recalled. Check screenshots and exports before sharing. Keep participant rosters, recordings, databases, backups and credentials out of public repositories.

**Validation status** · Workflow checks used synthetic recordings and simulated model responses. Recognition accuracy on real student recordings remains unverified. Researchers should review the source evidence. [Validation notes in Chinese](docs/TESTING.md)

## 项目资料 / Project resources

| 主题 / Topic | 入口 / Links |
| --- | --- |
| 研究设计 / Research design | [需求与字段](docs/REQUIREMENTS.md) · [界面流程](docs/UI_DESIGN.md) |
| 技术实现 / Implementation | [React + TypeScript](frontend/src/) · [FastAPI](backend/app.py) · [业务逻辑](backend/services/) · [架构](docs/ARCHITECTURE.md) · [第三方组件](docs/OPEN_SOURCE.md) |
| 验证 / Validation | [联调测试](tests/integration/) · [验收记录](docs/TESTING.md) · [变更记录](docs/CHANGELOG.md) |
| 参与开发 / Development | [工程规范](AGENTS.md) · [开发分工](docs/开发任务.md) · [交接说明](docs/AGENTS.md) · [当前进度](docs/PROGRESS.md) · [任务清单](docs/TASKS.md) |
