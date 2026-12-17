# 路径、版本与源码索引

## 本书依据

| 书中标记 | 本机位置或来源 | 角色 |
|---|---|---|
| S | `/data/algorithm_warehouse/pplcore-rs-std`，pplcore-std 0.6.65，提交 1a34e1a | 主要讲解对象 |
| C | `/data/algorithm_warehouse/megflow-city-std`，提交 c51b030 | v4.0.1/T4 杂物堆放真实案例 |
| V | `~/.cargo/registry/src/*/pplcore-std-0.6.50` | 城管仓锁定的标准库版本，仅用于案例对照 |
| R | `~/.cargo/registry/src/*/flow-rs-0.8.42` | 城管仓锁定的图引擎 |
| A | `~/.cargo/registry/src/*/pplcore-rs-1.7.91` | 按城管仓 Cargo.lock 找到的报警库源码 |
| M | `~/.cargo/registry/src/*/flow-message-0.8.42` | 按标准库 Cargo.lock 找到的帧与结果类型 |

本机还有 `/data/algorithm_warehouse/pplcore-rs`，其 Cargo.toml 标为 1.7.103。它适合查另一个版本的公共能力。分析城管锁定版本的具体分支时，本书优先用上表 A。实际部署若使用其他依赖补丁、特性或重新生成的图，以实际构建为准。

前置知识来自 `/data/code/code/mini-flow/engine/graph-guide.md`。第 6 章讲信封，对应本书[帧结构](frame.md)；第 7 章讲 Actor，对应[同步节点](sync.md)；第 8 章讲注册和接线，对应[四种名字](registry.md)和[业务图](city.md)；第 9 章讲任务与等待，对应[拆分节点](async.md)和[组批](batch.md)。本书按算法仓开发流程把配置、图、实现与接口交叉核对，未把教学引擎当作生产引擎的源码。

## 除了主线，还能在哪里继续读

| 路径（相对 S） | 什么时候读 |
|---|---|
| src/core/algo_base_ext.rs、mpp_ext.rs、matrix.rs | 类型上某个方法找不到、Blob 与 MPP 互转、几何矩阵 |
| src/hook/mod.rs | 目标平台 mips、uclibc 的兼容条件 |
| src/image_ops/cv.rs、mean_lmk.rs | 图像后端与对齐参考点 |
| src/image_ops/crop_resize_model.rs、crop_resize_model_bs.rs | 预处理本身借助模型时，再查 proc 和 proc_batch 的具体实现 |
| src/models/binding_old.rs、keypointer.rs | 旧协议与另一种关键点输出 |
| src/utils/anchor.rs、binding.rs、math.rs、nms.rs | 锚点文件、绑定、几何和去重工具 |
| src/utils/tracker/ | 配对代价、匈牙利分配和预测优化 |
| src/resources/、src/utils/memoize.rs | 资源、内存与复用 |
| src/utils/parse/、compress.rs、find_lib.rs | 参数转换、压缩与库定位 |
| src/utils/profile/、qpsprofiler.rs、timeout_scaler.rs | 性能采样和等待调节 |
| src/utils/inference_dump.rs、docs/inference_image_dump_code_walkthrough.md | 存图条件、样本配对、图像和 JSON 生成 |
| examples/、tests/、benches/ | 独立程序、测试场景和性能用例 |
| project.toml、repacker.toml、Cross.toml、ci/ | 工程规格、平台资源和构建环境 |

## 注册名速查

下表按本地标准库源码中直接出现的注册宏生成。它说明代码声明了哪些名字，实际可用性还取决于构建特性、依赖和目标设备。

| 类别 | 注册名 | 源文件 |
|---|---|---|
| ImageOpRegistry | `CropResize` | `src/image_ops/crop_resize.rs:422` |
| ImageOpRegistry | `CropResizeAlign` | `src/image_ops/crop_resize_align.rs:169` |
| ImageOpRegistry | `CropResizeBatch` | `src/image_ops/crop_resize_batch.rs:345` |
| ImageOpRegistry | `CropResizeModel` | `src/image_ops/crop_resize_model.rs:193` |
| ImageOpRegistry | `CropResizeModelBS` | `src/image_ops/crop_resize_model_bs.rs:387` |
| FillerRegistry | `GeneralBindingDet` | `src/models/binding.rs:790` |
| FillerRegistry | `GeneralBinding` | `src/models/binding.rs:792` |
| FillerRegistry | `GeneralBindingDetOld` | `src/models/binding_old.rs:1385` |
| FillerRegistry | `ClassifierWithReg` | `src/models/classifier_with_reg.rs:301` |
| FillerRegistry | `Classifier` | `src/models/classifier_with_reg.rs:303` |
| FillerRegistry | `RegressionModel` | `src/models/classifier_with_reg.rs:305` |
| FillerRegistry | `Regressor` | `src/models/classifier_with_reg.rs:307` |
| FillerRegistry | `DetectorAnchorBaseWithAnchorFile` | `src/models/detector/detector_with_anchor_file.rs:798` |
| FillerRegistry | `DetectorAnchorBaseWithoutAnchorFile` | `src/models/detector/detector_without_anchor_file.rs:182` |
| FillerRegistry | `IndividualDetectorAnchorBase` | `src/models/detector/individual_detector_anchor_base.rs:432` |
| FillerRegistry | `DetectorAnchorBase` | `src/models/detector/mod.rs:48` |
| FillerRegistry | `KeypointsDetector` | `src/models/keypointer.rs:107` |
| FillerRegistry | `KeypointsDetectorHeatmap` | `src/models/keypoints/heatmap.rs:457` |
| FillerRegistry | `KeypointsDetectorRegression` | `src/models/keypoints/regression.rs:96` |
| FillerRegistry | `OcrRec` | `src/models/ocr.rs:249` |
| FillerRegistry | `SegmentationModel` | `src/models/segmentation/mod.rs:40` |
| FillerRegistry | `SoloSemantic` | `src/models/segmentation/solo_semantic.rs:401` |
| FillerRegistry | `SEMANTIC` | `src/models/segmentation/solo_semantic.rs:404` |
| 节点 | `pplcore_std::AsyncInference` | `src/nodes/async_inference.rs:279` |
| 节点 | `pplcore_std::Encode` | `src/nodes/encode.rs:149` |
| 节点 | `pplcore_std::MainGraphPreprocess` | `src/nodes/graph_preprocess.rs:244` |
| 节点 | `pplcore_std::ImageProcess` | `src/nodes/image_process.rs:184` |
| 节点 | `pplcore_std::ImageProcessBatch` | `src/nodes/image_process_batch.rs:377` |
| 节点 | `pplcore_std::MockInference` | `src/nodes/mock_inference.rs:61` |
| 节点 | `pplcore_std::Reorder` | `src/nodes/reorder.rs:101` |
| 节点 | `pplcore_std::SyncInference` | `src/nodes/sync_inference.rs:365` |
| 节点 | `pplcore_std::IoUTracker` | `src/nodes/trackers/iou_tracker.rs:255` |

## 阅读边界

书中折叠源码为本次阅读时截取的静态片段，可能从函数内部开始，不能当成独立程序编译。更新源码后可按文件名、函数名和注册名重新定位。图例和互动实验采用教学数据，只有配置与源码摘录、静态核对和独立测试可以在没有模型设备的情况下复现。阅读真实业务代码时，最后请用你自己的目标平台、模型版本和运行日志验证推论。
