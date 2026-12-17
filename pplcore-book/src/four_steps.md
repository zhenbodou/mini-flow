# 四道工序：前处理、推理、后处理、报警过滤

> **🎯 本章目标**  
> 把"一帧数据到底经过了哪些人、每个人负责什么"一次讲清楚。读完你应该能回答：  
> 1. 前处理、推理、后处理、报警过滤分别在做什么？  
> 2. 每个阶段由哪个类/节点执行，配置藏在哪个文件？  
> 3. 为什么代码里会有**两个 preprocess** 和**两个 postprocess**？  
> 4. 出错时，应该先去哪一层找？

![四道工序](pipeline.svg)

## 1. 先看成一道菜

| 做菜的步骤 | 算法里的对应 | 干的事 | 出了问题会怎样 |
|---|---|---|---|
| 备菜：洗、切、配盘 | **前处理** | 把原料变成锅里能炒的形状 | 菜切错大小/配错料 → 后面全歪 |
| 下锅炒 | **推理** | 机器按固定配方加热 | 火候（设备/模型）问题 → 输出异常 |
| 装盘、撒调料 | **后处理** | 把锅里的东西变成能吃的一盘菜 | 认错菜色/位置 → 框错、属性错 |
| 品控、按单上菜 | **报警过滤** | 按顾客要求（区域、口味、时间）筛选 | 菜没错，但不符合订单 → 不报警或报错 |

**核心区别一句话：**

- 前处理关心 **"给模型看什么"**；
- 推理关心 **"模型算出了什么数字"**；
- 后处理关心 **"这些数字代表哪个目标、什么属性"**；
- 报警过滤关心 **"这个目标此刻是否满足业务规则"**。

## 2. 四道工序总表

| 工序 | 输入 | 输出 | 谁执行（标准库/报警库） | 配置写在哪 | 代码在哪 |
|---|---|---|---|---|---|
| ① 前处理 | 原图 `Image` + 目标框 `Rect` | 统一尺寸/颜色/布局的裁剪图 + 坐标矩阵 `mat` + `item_idx` | `MainGraphPreprocess`、`ImageOp`（如 `CropResize`），在 `SyncInference` / `ImageProcess` 内被调用 | 图节点 `params.image_process`（`op_type`、`width`、`height`、`pixel_format`、`pad_mode`）或 `param.json` 的 `preprocess` | `src/nodes/graph_preprocess.rs`、`src/nodes/image_process.rs`、`src/image_ops/` |
| ② 推理 | 四维张量 `Tensor`（可能是一批） | 若干输出张量（`ResultView`，一堆数字） | `Model` → `ModelSession` → `MPP` 后端 | `param.json` / 节点 `model_params`：`model_path`、`model_framework`、`device`、`batch_size` | `src/models/model/mod.rs`、`model/batch_input.rs`、`model/data_cache.rs` |
| ③ 后处理（模型） | 输出张量 + `mat` + 原图宽高 + 来源 `item_idx` | 新增 `ItemResult`（检测框）或给已有 `ItemResult` 写属性/关键点 | **Filler**：`fill_frame`（新增目标）/ `fill_item`（补充属性） | `param.json` / 节点 `model_params`：`model_type`、`output_infos`、`anchor_file_infos`、`score_thresh`、`nms_thresh` | `src/models/mod.rs`（trait）、`src/models/detector/`、`classifier_with_reg.rs`、`binding.rs`、`keypoints/`、`ocr.rs`、`segmentation/` |
| ④ 报警过滤 | 共享帧 `FrameResult` + 平台动态规则 `AlarmRule` | 通过/拒绝的候选目标，最终报警事件写入 item 或 frame | `AlarmV2` 节点 + 内部一串 `FilterBase`（`run`）+ `postprocess` | 图节点 `event_config_path`、`alert_kind`；报警 JSON 的 `alarms` / `preprocess` / `filters` / `postprocess`；平台下发布控规则 | `pplcore-rs` 的 `src/nodes/alarm_v2.rs`、`general_alarm_v2/v2/filters/`、业务仓 `src/filters/` |

> **💡 一句话记住：**  
> **前处理/推理/后处理解决"模型的问题"；报警过滤解决"业务的问题"。模型后处理把数字变成框，报警过滤决定这个框要不要报。**

## 3. 用一个具体例子走完四步

假设摄像头送来一帧 1920×1080 的图，任务是检测画面里的火焰，再判断是否需要报警。

### 第 1 步：前处理（备料）

配置要求模型输入 1280×768、BGR、NHWC。`MainGraphPreprocess` 先在帧里放一个 `IMAGE` 目标（整张图的范围），`SyncInference` 选到它后调用 `CropResize`：

```text
原图 1920×1080（IMAGE 目标框 = 整图）
   │  按比例缩到 1280×768：缩放比例 2/3，得到 1280×720 有效内容，下方补 48 行
   ▼
模型输入 1280×768 + 坐标矩阵 mat（原图 → 模型图）
   │
   └─ Image 上记着：item_idx.idx = 10（我来自目标 10），width=1280, height=768
```

### 第 2 步：推理（加工）

`Model.exec` 把这张图放进模型的输入张量，调用后端算一次。假设模型输出一个形状 `[20460, 5]` 的表：

```text
每一行 = [fire_score, x1修正, y1修正, x2修正, y2修正]
20460 = P3~P7 五个特征层的位置总数
```

推理层只给数字，它不知道"fire"是什么，也不知道框在图的哪里。

### 第 3 步：后处理（翻译）

`DetectorAnchorBase`（Filler）拿到这张表：

1. 第 0 列 0.82 ≥ 阈值 0.5 → 这个位置值得变成框；
2. 找到这一行对应的锚点 `(104, 97, 194, 191)`；
3. 加上修正量 `(-4, +3, +6, +9)` → 模型图上的框 `(100, 100, 200, 200)`；
4. 用 `mat` 的逆矩阵搬回原图 → 缩放比例 2/3，乘 1.5 → `(150, 150, 300, 300)`；
5. 同类框做 NMS，去重；
6. 调用 `frame.add_normed_item("fire", rect, normed_rect)` → 分配 `item_id = 57`，写进 `frame.items[57]`。

到这里，帧里终于有一个**业务能看懂的目标**了。但还**没有报警**。

### 第 4 步：报警过滤（质检）

`AlarmV2` 节点收到这帧，读取平台的动态规则（比如只在某个多边形区域内、分数 ≥ 0.6、持续 1 秒才报），然后依次运行过滤器链：

```text
候选 items → itemresult_filter（类别）→ rect_size_filter（大小）
→ threshold_filter（分数）→ roi_filter（区域）→ mask_filter（屏蔽区）
→ window_duration_filter（持续）→ cooldown_filter（冷却）
→ [业务自定义过滤器] → postprocess 写报警
```

假设这个框在区域外：`roi_filter` 返回 false，候选列表里就没它了。**模型检测没错、框也对，但业务规则不通过，所以不报警。**

## 4. 为什么会有"两个 preprocess、两个 postprocess"

这是读代码时最容易被名字骗到的地方。

| 你看到的词 | 出现在哪 | 它实际做的事 | **不是**什么 |
|---|---|---|---|
| 模型 `preprocess` / `image_process` | `param.json` 或节点 `params.image_process` | 裁图、缩放、补边、换色、排版成张量 | 不是报警前的准备 |
| 报警 JSON 的 `preprocess[]`（`process_type: "preprocess"`） | 报警配置 | 给 `AlarmIntermediateInfo` 填字段：`set_frame_id`（帧号）、`set_pts`（时间）、`set_binds`（绑定关系）、`set_finished_track_ids`（结束轨迹）、`set_event_and_target` 等 | **完全不碰像素**，不负责 BGR/RGB |
| 模型后处理 / `Filler` | `src/models/` | 把模型输出张量解码成框、属性、关键点 | 不是"报警 postprocess" |
| 报警 JSON 的 `postprocess[]` | 报警配置 | 把通过过滤器的候选与规则、区域、事件组织成输出（`ruleId`、`areaIds`、`targets` 等）；省略时补 `default_postprocess` | 不解码模型输出 |

> **⚠️ 小白避坑：**  
> 看到 `preprocess` 先问一句：**是给模型喂图的那个，还是给报警准备帧信息的那个？**  
> 看到 `postprocess` 先问一句：**是 Filler 翻译模型输出，还是把报警结果写进协议？**  
> 看到 JSON 里 `preprocess[]` 有 `process_type: "filter"`，它其实是"映射前过滤器"，不是预处理设置。

## 5. 它们是怎么串起来的：一次调用的层级

```text
图引擎调度节点
  │
  ├─ SyncInference::exec（节点）
  │    ├─ 选目标、凑批（Batching）
  │    ├─ ImageOp.proc（前处理：CropResize）
  │    │     └─ 读 target_shape / 算矩阵 / 写 cache → Image（带 mat 和 item_idx）
  │    ├─ BatchInput::to_tensor → DataCache.convert（排版成张量）
  │    ├─ Model::exec（管理者）
  │    │     ├─ 按 batch_size 选 ModelSession（执行会话）
  │    │     ├─ ModelSession::exec → Tensor 输入 → MPP 执行 → 输出 Tensor
  │    │     └─ Filler::fill（后处理：解码 → 写 frame.items）
  │    └─ 把完整帧发到 out
  │
  └─ AlarmV2::exec（节点）
       ├─ 读取帧上的动态布控规则
       ├─ 对每条匹配的事件/规则调用 inner.run
       │    ├─ 报警 preprocess（填帧号/时间/绑定/结束轨迹等）
       │    ├─ filter_before_mapping（preprocess 中 process_type=filter 的）
       │    ├─ target_mapping_filters（alarms[].filters）
       │    ├─ filter_after_mapping（根级 filters[]，按顺序执行）
       │    └─ postprocess（写报警结果）
       └─ 把帧发到 out
```

> **💡 对照记忆：**  
> - **ImageOp** 管"图怎么切、怎么缩"（前处理算子）；  
> - **Filler** 管"模型数字怎么解"（模型后处理）；  
> - **FilterBase** 管"这个目标留不留"（报警过滤）；  
> - **Postprocess（报警）** 管"通过的怎么写成协议"；  
> - **Node** 才是图上的工位，以上这些名字都可能在某个节点内部被调用。

## 6. 配置分别在哪：一张"改哪里"速查表

| 你想改的效果 | 先看哪个文件 | 关键字段 | 改完还要做什么 |
|---|---|---|---|
| 模型输入尺寸/颜色/补边方式 | 图生成器或生成 TOML 的 `image_process` | `op_type`、`width`、`height`、`pixel_format`、`pad_mode` | 重新生成图 → 重新打包 |
| 模型文件/框架/设备 | `param.json` 或生成 TOML 的 `model_params` | `model_path`、`model_framework`、`device` | 重新生成图 → 确认路径/哈希 → 打包 |
| 模型输出怎么解释（框/属性/关键点） | `param.json` | `model_type`、`output_infos`、`output_mapping_table`、`anchor_file_infos`、`score_norm`、`offset_norm` | 确认注册名存在；重新生成图 |
| 哪些候选能成为框 | 生成 TOML `model_params` | `score_thresh`、`nms_thresh` | 重新生成图 |
| 属性结果写到哪个域 | 属性模型的 `param.json` | `domain_name` / 输出域配置 | 和读它的过滤器参数保持一致 |
| 报警过滤器链顺序/开关 | `configs/.../<事件>.json` | `alarms[].filters`、根级 `filters` | 重新生成图（图里 `alert_kind` 等也由它生成） |
| 报警默认阈值 | 报警 JSON 的 `threshold_filter.params.default_threshold` | `事件__类别` 键 | 与 schema/defaults 保持一致 |
| 区域/持续时间/冷却/大小范围 | 平台下发布控规则（`AlarmRule`）或默认配置 | ROI 多边形、`duration`、`cooldown_duration`、`target_min/max` | 无需重新编译；核对实际下发值 |
| 新增一个业务过滤逻辑 | 业务仓 `src/filters/*.rs` + 报警 JSON | `register_filter_v2!` 名字 ↔ JSON `process_name` | 编译进 `.so` → 重新打包 → 更新测试镜像 tag |

## 7. 三个最容易搞混的问题

### 问题一：为什么模型分数提高了，还是没报警？

因为分数门槛有**好几个**，不在同一层：

```text
模型解码 stage：score_thresh（param.json / 生成 TOML）→ 决定能不能生成框
NMS stage：nms_thresh → 决定重叠框留不留
报警 stage：threshold_filter（报警 JSON / 平台动态阈值）→ 决定已有框要不要继续
```

如果框在**第一道**就被删了，后面调报警阈值到 0.01 也找不回来。反过来，如果框已经生成，卡在报警过滤器，调模型阈值也没用。详见 [threshold.md](threshold.md)。

### 问题二：为什么调了模型配置没变化？

因为 `param_json_to_args` 在节点构造时，如果图里已经展开了 `params.model_params`（或拆分路径有 `params.model_path`），会**直接使用图里的参数**，不再去读磁盘上的 `param.json`。所以改完源 `param.json` 后必须重新运行图生成器，生成新的 TOML，再重新打包。见 [delivery.md](delivery.md)。

### 问题三：模型、过滤器、节点，谁调谁？

```text
节点（图引擎调度）
  ├─ 调 ImageOp：前处理（方法 proc）
  ├─ 调 Model：推理+后处理
  │    └─ Model 调 Filler：把输出变成 ItemResult
  └─ AlarmV2 节点调 FilterBase：业务筛选
       └─ 全部通过后调 Postprocess：写报警
```

它们不是平级的图节点。只有最外层有端口的才是图节点；其余都是被节点内部调用的对象。

## 8. 自测

1. 一张检测模型的输出张量 `[20460, 6]` 是谁变成 `frame.items[57]` 的？属于四道工序里的哪一步？
2. 报警 JSON 里的 `preprocess: [{process_type: "preprocess", process_name: "set_pts"}]` 会把图像转换成 RGB 吗？
3. 同一个“分数 ≥ 0.5”的门槛，可能出现在哪两个完全不同的阶段？各自影响什么？
4. 如果发现模型输入图被拉伸变形了，应该先看前处理还是后处理？哪个字段？

<details><summary>参考答案</summary>

1. Model 的 Filler（`fill_frame`）解码并调用 `add_normed_item`，把目标写进 `frame.items`；属于后处理。
2. 不会。报警 preprocess 只是给 `AlarmIntermediateInfo` 填帧号/时间/绑定等字段；颜色转换属于模型前处理。
3. 模型解码阶段 `score_thresh`（决定能否生成框）和报警阶段 `threshold_filter`（决定已有框能否通过）；模型侧删掉的候选报警侧救不回来。
4. 前处理。看 `image_process.pad_mode` 是否用了 `Distortion`（分别缩放导致变形），以及 `width`/`height`/`op_type`。

</details>
