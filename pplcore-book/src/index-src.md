# 路径、版本与源码索引

> **🎯 这一页怎么用**  
> 忘了某个文件在哪、某个注册名对应什么、某章对应图引擎教程的哪一节，就来这里查。

## 1. 本书依据

各章内的硬件、内存说明与跨帧裁图加餐按本机 `pplcore-std 0.6.69`（提交 `17b5298`）核对。内存池底层依赖为 `blob-proxy 2.0.2`。下表 S 指原书摘录的历史版本，行号可能变化，优先搜索函数名。

| 书中标记 | 本机位置或来源 | 角色 |
|---|---|---|
| **S** | `/data/algorithm_warehouse/pplcore-rs-std`，crate `pplcore-std` 0.6.65，提交 `1a34e1a` | 主要讲解对象（视觉标准库） |
| **C** | `/data/algorithm_warehouse/megflow-city-std`，原摘录 `c51b030`，本次复核 `ff141c4` | v4.0.1 / T4 杂物堆放真实案例 |
| **V** | `~/.cargo/registry/src/*/pplcore-std-0.6.50` | 城管仓锁定的标准库版本，仅用于案例对照 |
| **R** | `~/.cargo/registry/src/*/flow-rs-0.8.42` | 城管仓锁定的图引擎 |
| **A** | `~/.cargo/registry/src/*/pplcore-rs-1.7.91` | 按城管仓 Cargo.lock 找到的报警库源码 |
| **M** | `~/.cargo/registry/src/*/flow-message-0.8.42` | 按标准库 Cargo.lock 找到的帧与结果类型 |

本机还有 `/data/algorithm_warehouse/pplcore-rs`，其 `Cargo.toml` 标为 1.7.103，适合查另一个版本的公共能力。分析城管锁定版本的具体分支时，本书优先用上表 **A**。实际部署若使用其他依赖补丁、特性或重新生成的图，以实际构建为准。

**怎样判断你眼前的源文件是否适合解释这个现象？** 城管仓这两次提交之间的文件差异只有 BW10 的项目配置。本书对照的是 T4，复核时该平台的图、报警 JSON 和锁定版本没有随之改变。视觉标准库从 0.6.65 到 0.6.69 则有代码变化，例如批量同步推理节点、检测输出布局处理和编码监控。对照代码先看摘录上方的版本，再按文件名和函数名找。不要只靠行号。

下面三条命令只读本机源码。第一条输出当前提交的短编号。第二条若输出文件名，表示本机还有未提交或未跟踪的内容。第三条列出两个提交之间改过哪些文件。若使用不含旧提交的浅克隆，第三条可能找不到历史对象。

```bash
cd /data/algorithm_warehouse/pplcore-rs-std
git rev-parse --short HEAD
git status --short
git diff --name-only 1a34e1a 17b5298
```

这些命令回答“正在读哪一份源码”。要回答“哪份代码实际跑过”，还要继续核对构建记录、镜像标识和任务。

## 2. 与前置资料、开发技能的关系

### 2.1 图引擎教程（`mini-flow/engine/graph-guide.md`）

| 图引擎教程 | 对应本书 | 说明 |
|---|---|---|
| 第 1～4 章（先看结果、配置、程序、退出） | [start.md](start.md)、[zero.md](zero.md) | 用同样的"箭头 + 队列"直觉进入真实流水线 |
| 第 5 章（源码文件） | [map.md](map.md) | 真实工程有更多 crate：pplcore-std/pplcore-rs/flow-rs/MPP |
| 第 6 章（Envelope 信封） | [frame.md](frame.md) | 信封里装的不再是 `u64`，而是 `ArcFrameResult` |
| 第 7 章（Actor 执行规则） | [sync.md](sync.md)、[async.md](async.md) | `#[derive(Node)]` + `#[methods]`；`exec` 反复调用 |
| 第 8 章（注册与接线） | [registry.md](registry.md)、[city.md](city.md) | 四本注册表；子图当节点；`related_nodes` |
| 第 9 章（任务与等待） | [async.md](async.md)、[batch.md](batch.md) | 异步等待、channel、`Batching` 的 `get_batch`/`pop` |
| 第 10～12 章（测试、实验、讲给别人） | [lab.md](lab.md)、[custom.md](custom.md) | 自己动手推演和写过滤器 |

本书按算法仓开发流程把配置、图、实现与接口交叉核对，**未把教学引擎当作生产引擎的源码**；相同名字（如 `Reorder`）也要按完整注册名区分实现。

### 2.2 算法仓开发技能参考（`megflow-dev`）

| 开发技能主题 | 对应本书 |
|---|---|
| 依赖栈、消息类型、端到端数据流、子图与共享 | [map.md](map.md)、[skill.md](skill.md) |
| 三层配置平面、`project.toml` / `graph.py` / 报警 JSON / `param.json` | [four_steps.md](four_steps.md)、[skill.md](skill.md)、[city.md](city.md) |
| 节点/过滤器目录、写自定义过滤器、写 Filler | [alarm.md](alarm.md)、[custom.md](custom.md)、[filler.md](filler.md)、[skill.md](skill.md) |
| 模型契约、两个注册表、绑定模型、事件重命名、filter describe | [registry.md](registry.md)、[decode.md](decode.md)、[binding.md](binding.md)、[threshold.md](threshold.md)、[debug.md](debug.md) |
| 打包/运行/测试、`pplinf`、镜像 tag | [skill.md](skill.md)、[delivery.md](delivery.md)、[debug.md](debug.md) |
| 运行时排障、日志、artifacts、常见错误 | [debug.md](debug.md)、[case.md](case.md)、[skill.md](skill.md) |
| 嵌入式/性能/NCHW 零点拷贝优化 | [layouts.md](layouts.md)、[session.md](session.md)、[debug.md](debug.md) |

## 3. 除了主线，还能在哪里继续读

| 路径（相对 S） | 什么时候读 |
|---|---|
| `src/core/algo_base_ext.rs`、`mpp_ext.rs`、`matrix.rs` | 某个类型的方法找不到、Blob 与 MPP 互转、几何矩阵细节 |
| `src/hook/mod.rs` | 目标平台 mips、uclibc 的兼容条件 |
| `src/image_ops/cv.rs`、`mean_lmk.rs` | 图像后端与对齐参考点 |
| `src/image_ops/crop_resize_model.rs`、`crop_resize_model_bs.rs` | 预处理本身借助模型时，再查 `proc` 和 `proc_batch` |
| `src/models/binding_old.rs`、`keypointer.rs` | 旧协议与另一种关键点输出 |
| `src/utils/anchor.rs`、`binding.rs`、`math.rs`、`nms.rs` | 锚点文件、绑定、几何和去重工具 |
| `src/utils/tracker/` | 配对代价、匈牙利分配和预测优化 |
| `src/resources/`、`src/utils/memoize.rs` | 资源、内存池与复用 |
| `src/utils/parse/`、`compress.rs`、`find_lib.rs` | 参数展开、压缩与库定位 |
| `src/utils/profile/`、`qpsprofiler.rs`、`timeout_scaler.rs` | 性能采样和等待调节 |
| `src/utils/inference_dump.rs`、`docs/inference_image_dump_code_walkthrough.md` | 存图条件、样本配对、图像和 JSON 生成 |
| `examples/`、`tests/`、`benches/` | 独立程序、测试场景和性能用例 |
| `project.toml`、`repacker.toml`、`Cross.toml`、`ci/` | 工程规格、平台资源和构建环境 |

## 4. 注册名速查（原摘录 0.6.65，另标当前版本）

下表按本地标准库源码中直接出现的注册宏生成。**它说明代码声明了哪些名字，实际可用性还取决于构建特性、依赖和目标设备。**

### 4.1 图像算子 `ImageOpRegistry`

| 注册名 | 源文件 |
|---|---|
| `CropResize` | `src/image_ops/crop_resize.rs:422` |
| `CropResizeAlign` | `src/image_ops/crop_resize_align.rs:169` |
| `CropResizeBatch` | `src/image_ops/crop_resize_batch.rs:345` |
| `CropResizeModel` | `src/image_ops/crop_resize_model.rs:193` |
| `CropResizeModelBS` | `src/image_ops/crop_resize_model_bs.rs:387` |

### 4.2 模型后处理 `FillerRegistry`

| 注册名 | 源文件 | 一句话 |
|---|---|---|
| `DetectorAnchorBase` | `src/models/detector/mod.rs:48` | 检测路由：有 anchor 去 WithAnchorFile，否则 Without |
| `DetectorAnchorBaseWithAnchorFile` | `src/models/detector/detector_with_anchor_file.rs:798` | 有锚点检测解码 |
| `DetectorAnchorBaseWithoutAnchorFile` | `src/models/detector/detector_without_anchor_file.rs:182` | 无锚点（模型直接给框） |
| `IndividualDetectorAnchorBase` | `src/models/detector/individual_detector_anchor_base.rs:432` | 分数/框分离输出 |
| `GeneralBindingDet` / `GeneralBinding` | `src/models/binding.rs:790,792` | 绑定检测（人-脸等） |
| `GeneralBindingDetOld` | `src/models/binding_old.rs:1385` | 旧绑定协议 |
| `ClassifierWithReg` / `Classifier` / `RegressionModel` / `Regressor` | `src/models/classifier_with_reg.rs:301,303,305,307` | 分类/回归属性（同一实现，四个名字） |
| `KeypointsDetector` | `src/models/keypointer.rs:107` | 关键点（另一套实现） |
| `KeypointsDetectorHeatmap` | `src/models/keypoints/heatmap.rs:457` | 热力图关键点 |
| `KeypointsDetectorRegression` | `src/models/keypoints/regression.rs:96` | 回归关键点 |
| `OcrRec` | `src/models/ocr.rs:249` | 文字识别 |
| `SegmentationModel` | `src/models/segmentation/mod.rs:40` | 分割路由 |
| `SoloSemantic` / `SEMANTIC` | `src/models/segmentation/solo_semantic.rs:401,404` | 语义分割 |

### 4.3 节点（`pplcore_std::` 前缀）

| 注册名 | 源文件 | 一句话 |
|---|---|---|
| `pplcore_std::MainGraphPreprocess` | `src/nodes/graph_preprocess.rs:244` | 搬内存/转颜色 + 塞入整图 `IMAGE` 目标 |
| `pplcore_std::SyncInference` | `src/nodes/sync_inference.rs:365` | 选目标 + 组批 + 前处理 + 推理 + 后处理一体 |
| `pplcore_std::SyncInferenceBatch` | `src/nodes/sync_inference_batch.rs` | [0.6.69 跨帧裁图与推理](batch-local.md) |
| `pplcore_std::AsyncInference` | `src/nodes/async_inference.rs:279` | 接收已处理的图像，执行模型及回填 |
| `pplcore_std::ImageProcess` | `src/nodes/image_process.rs:184` | 独立前处理节点 |
| `pplcore_std::ImageProcessBatch` | `src/nodes/image_process_batch.rs:377` | 跨帧组批的前处理 |
| `pplcore_std::IoUTracker` | `src/nodes/trackers/iou_tracker.rs:255` | IoU 跟踪 |
| `pplcore_std::Reorder` | `src/nodes/reorder.rs:101` | 按 `partial_id` 重排 |
| `pplcore_std::Encode` | `src/nodes/encode.rs:149` | 报警画面/目标 JPEG 编码 |
| `pplcore_std::MockInference` | `src/nodes/mock_inference.rs:61` | 测试用假推理（只计数转发） |

资源注册：`MemoryPool`（`src/resources/memory_pool.rs:86`）。

### 4.4 报警过滤器（`pplcore-rs` 1.7.91 实际注册）

| 注册名 | 源文件 |
|---|---|
| `itemresult_filter` | `src/general_alarm_v2/v2/filters/without_status/itemresult_filter.rs:97` |
| `rect_size_filter` | `.../without_status/rect_size_filter.rs:65` |
| `rect_hw_ratio_filter` | `.../without_status/hw_ratio_filter.rs:78` |
| `rect_edge_filter` | `.../without_status/edge_filter.rs:98` |
| `threshold_filter` | `.../without_status/threshold_filter.rs:1347` |
| `roi_filter` | `.../without_status/roi_filter.rs:86` |
| `mask_filter` | `.../without_status/mask_filter.rs:97` |
| `obj_count_filter` | `.../without_status/obj_count_filter.rs:143` |
| `best_rect_filter` | `.../without_status/best_rect_filter.rs:68` |
| `combination_filter` | `.../without_status/combination_filter.rs:112` |
| `ir_filter` | `.../without_status/ir_filter.rs:54` |
| `window_duration_filter` | `.../with_status/window_duration_filter.rs:327` |
| `cooldown_filter` | `.../with_status/cooldown_filter.rs:164` |
| `static_fp_box_filter` | `.../with_status/static_fp_box_filter.rs:265` |
| `static_fp_frame_filter` | `.../with_status/static_fp_frame_filter.rs:166` |
| `model_relation_filter` | `.../with_status/model_relation_filter.rs:210` |
| `template_relation_filter` | `.../with_status/template_relation_filter.rs:336` |
| `sql_filter` | `.../with_status/sql_filter.rs:488` |

业务仓可以注册带前缀的名字（如城管仓 `[megcity]combination_filter`、`[megcity]event_duplicate_filter`）；**前缀属于注册名的一部分**。

## 5. 阅读边界

- 书中折叠源码为本次阅读时截取的静态片段，可能从函数内部开始，**不能当成独立程序编译**。更新源码后可按文件名、函数名和注册名重新定位。
- 图例和互动实验采用教学数据；只有配置与源码摘录、静态核对和独立测试可以在没有模型设备的情况下复现。
- 阅读真实业务代码时，最后请用**你自己的目标平台、模型版本和运行日志**验证推论。
- 本书是静态教程，没有修改任何算法仓、模型或打包产物。
