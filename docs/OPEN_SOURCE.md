# 组件来源与复用边界

核对日期 2026-12-18。下表记录候选仓库的上游标示和本次采用范围，未下载或安装组件。确切的二进制、模型权重、依赖与源码文件需按实际采用版本登记，仓库主页的标识不能代替逐项检查。

| 来源与许可证入口 | 本项目拟复用部分 | 当前结论或下一步 |
|---|---|---|
| [FFmpeg](https://ffmpeg.org/legal.html) · 默认 LGPL 2.1 或更高，构建选项可改变适用条款 | ffprobe 读时长，ffmpeg 取选段和抽帧 | 现有 local_media.py 调用线索。核对实际二进制编译选项与版本。只处理选段 |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) · MIT，[Whisper](https://github.com/openai/whisper) · MIT | 本地带时间戳转写 | 代码找 whisper-cli。先核实实际程序来源和模型文件。不要重复引入两种引擎 |
| [Label Studio](https://github.com/HumanSignal/label-studio) · Apache-2.0 | 候选结果与人工决定分开，复核队列 | 首选交互借鉴。若抽取单个组件，先查版本与依赖，不整体启动另一服务 |
| [ELAN](https://archive.mpi.nl/tla/elan) · 具体版本许可待核 | 分轨时间轴、区间联动 | 仅供交互参考，不直接移植实现 |
| [QualCoder](https://github.com/ccbogel/QualCoder) · LGPL-3.0 | 编码树、证据定位 | 对照当前 Excel 映射与编码层级，不复制完整桌面界面 |
| [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) · Apache-2.0 | 屏幕文字提取 | 后备方案。先测现有本机 Vision 路径。文字重复、滚动与遮挡用同一合成样本对照 |
| [NVIDIA Video Search and Summarization](https://github.com/NVIDIA-AI-Blueprints/video-search-and-summarization) · 仓库列有 Apache-2.0 及第三方许可 | 分片、视频理解、证据检索的组织方式 | 只参考架构。当前 Mac 首版不加入 GPU 集群或额外常驻服务要求 |

## 从旧系统迁移

- 录屏分析台的本机裁片、字幕解析和校订保留在统一服务内。先核查 backend/local_media.py 和 backend/recognize.py。
- 行迹沿用 React 页面、播放器、项目与会话状态。旧端口和 iframe 不承担页面整合。
- 人机协同过程编码台的检索和存档能力由兼容层承接。backend/legacy_import.py 先预览再导入副本，原存档只读。旧用例 E12 仍待复核。

## 每次真正引入组件前填写

| 组件与来源 | 版本及文件 | 许可和署名 | 选用理由 | 受影响位置 | 替代方式与证据 |
|---|---|---|---|---|---|
| 待登记 | 精确版本或提交号 | LICENSE、NOTICE、第三方目录 | 解决哪个任务号 | 模块、构建与平台 | 替换前后同一材料结果 |

模型服务商、操作系统内置能力与开源库分开登记。对外部模型记录能力、服务地址配置方式、可接受的媒体类型和处理范围，不把密钥写在此处。

W8 以 [BORIS 用户指南](https://www.boris.unito.it/user_guide/coding/) 为核心交互参考，借鉴观察对象、事件时间、行为和可编辑记录的组织，仅参考概念，未复制代码或素材。

<a id="w22"></a>
## W22 · 长录屏工作流对照（2026-12-19）

本次查阅官方操作文档。仅比较具体操作，未安装、移植或实机测评以下软件。

| 参照 | 官方文档中的操作 | 行迹拟采用及限制 |
|---|---|---|
| [BORIS 行为观察与编码](https://www.boris.unito.it/user_guide/coding/) | 从事件行定位视频，编辑已记录事件的时间、主体、代码和备注，检查持续行为的起止 | 在播放器旁补遗漏，在已有记录上修正。保留人工修订和原始证据，时间修订继续受研究规则约束 |
| [Final Cut Pro 选区](https://support.apple.com/en-lamr/guide/final-cut-pro/ver28cca92/mac) 与 [多个范围](https://support.apple.com/en-ca/guide/final-cut-pro/veradbf2dce/mac) | 播放时用 I/O 标起止，拖动两端调整。可区分保留的区间与当前生效的选择 | 允许跨原批次选区。历史范围、当前复核范围和本次发送范围要分清。首版只需一个活动选区 |
| [CVAT 任务分段](https://docs.cvat.ai/docs/workspace/tasks-page/) 与 [作业状态](https://docs.cvat.ai/docs/workspace/jobs-page/) | 任务可分段并设置重叠，作业列表可查看阶段和状态、筛选定位 | 批次可定位、可续做，重叠秒数可见。行为可能并发，不能照搬目标框合并规则。模型处理进度与人工判断分开计算 |

设计取舍。以回放和定码为主，批次作为执行与检查单位。模型发送仍需独立预览和确认。产品效果以研究者不记时间、不跳页也能连续工作来验收。

## W25 · 单人编码工作台（2026-12-19）

以研究者的三个动作检验设计，先看证据，再定码，最后核对本段是否遗漏。只参考交互，不复制代码或素材。

| 官方资料 | 观察 | 本轮决定 |
|---|---|---|
| [BORIS · Coding](https://www.boris.unito.it/user_guide/coding/) | 事件表分别提供新增、编辑已选事件和修改时间 | 错判直接改当前行。新增行为靠近播放器，边界与拆分折叠在所选事件下 |
| [ELAN · Playing a selection](https://www.mpi.nl/corpus/html/elan/ch04s07s02.html) | 选中注释后可只回放其时间区间 | 当前行为旁保留回放，改变待分析区间不改事件起止 |
| [MAXQDA · Code videos](https://www.maxqda.com/help-mx22/analyzing-videos/code-videos) | 点编码条选区，双击可回放，低频操作在上下文菜单 | 点击记录定位，显式回放，不强迫记双击。草稿和历史沿用更多菜单 |
| [NVivo 15 · Audio and video](https://community.lumivero.com/s/article/NV15Win-Content-files-audio-and-videos?language=en_US) | 录像可按区间编码，文字稿可选 | 优先保留原片，长证据和定义按需展开，文字材料仍可单独复核 |

取舍。四款软件都无法替本项目定义 AI 记录的效力。保留人工决定、未审与暂缓分流、重分析不覆盖人工成果的原有规则。
