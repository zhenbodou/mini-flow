# 从一张杂物堆放卡倒查整张图

想直接核对本机文件，可以先运行[只读查图脚本](workshop.md)，把打印出的五条连线放在旁边。

> **🎯 本章目标**  
> 前面讲的都是通用零件。这一章用一个真实业务——城管仓的"杂物堆放"卡——把配置串起来，学会**倒查**：  
> 1. 从 `project.toml` 找到真正用到的图和生成器（别被相似文件名骗了）；  
> 2. 从生成好的 TOML 里读出视频分支的节点、连接和参数；  
> 3. 从模型的两类输出里追出"为什么这张卡只关心杂物"；  
> 4. 知道案例仓库和本书分析的标准库版本不同，哪些结论不能直接套用。

## 1. 先理解"卡"和"图"的关系

这里的"卡"（也常叫事件、能力）是**对外可选择的一项业务能力**，比如"判断指定区域是否存在杂物堆放"。注意：

- **卡片、模型、图节点不一定一一对应**；
- 多个卡可以共享同一个检测器（比如"杂物堆放"和"暴露垃圾"都用杂物检测模型）；
- 同一张卡也可能依赖多个模型（检测 + 属性/分类）。

本章案例来自本机 `/data/algorithm_warehouse/megflow-city-std`，v4.0.1、T4 平台。

## 2. 第一步：从 `project.toml` 找到确切的图

<details class="source"><summary>读源码 · 流水线、生成器和模型目录</summary>

**C · megflow-city-std**　`specs/v4.0.1/t4/project.toml` 第 61～71 行

```toml
[pipelines.city_image_with_video_all]
# megflow 计算图路径，如果配置 definition 则指计算图生成器输出路径
# 如配置 definition 且不配置 path，则存放在 definition 同目录的 {graph_name}.toml
path = "ppls/v4.0.1/t4/city_video_all.toml"
# megflow-compile 计算图生成器路径
definition = "ppls/v4.0.1/city_image_with_video.graph.py"

[pipelines.city_image_with_video_all.params]
graph_type = "server"
configs_path = "configs/v4.0.1/t4"
models_path = "models/t4"
```

</details>

先把名字一个一个对上：

| 配置键 | 值 | 说明 |
|---|---|---|
| 流水线键 | `city_image_with_video_all` | 这条流水线的名字（同时包含 image 和 video 两个子图） |
| `definition` | `ppls/v4.0.1/city_image_with_video.graph.py` | **作图脚本**（生成器） |
| `path` | `ppls/v4.0.1/t4/city_video_all.toml` | **生成结果**（真正被加载的图） |
| `configs_path` | `configs/v4.0.1/t4` | 报警 JSON 所在目录 |
| `models_path` | `models/t4` | 模型目录 |

> **⚠️ 小白避坑：** 同目录下还有文件名很像的 `city_video_all.graph.py`。**不要凭"输出文件名"猜生成器是谁**——要以 `project.toml` 里的 `definition` 为准。猜错脚本，就会在 sundry 的类别列表和跟踪参数上走错路。

### 2.1 找到 sundry 的模型和跟踪配置

<details class="source"><summary>读源码 · sundry 使用的参数文件和跟踪配置</summary>

**C · megflow-city-std**　`ppls/v4.0.1/city_image_with_video.graph.py` 第 183～194 行

```python
"sundry": {
    "params_dir": f"{models_path}/sundry",
    "params_filename": "param.json",
    "track_params": dict(
        max_history_len=6,
        min_boxes=1,
        miss_tolerance=8,
        sigma_h=0.0,
        sigma_iou=0.05,
        class_names=["urban_sundry"],
    ),
    "parallelism": 4,
```

</details>

<details class="source"><summary>读源码 · 从参数生成 Detector</summary>

**C · megflow-city-std**　`ppls/v4.0.1/city_image_with_video.graph.py` 第 213～240 行

```python
        "stem": None,
    }
    continue

with open(params_path) as params_file:
    model_params = json.load(params_file)

det = Detector(
    name,
    det_params_path=params_path,
    preprocess_name="main_image_preprocess",
    preprocess_op_type=(
        "CropResizeBatch" if model_params["device"] == "BW10" else "CropResize"
    ),
    node_type="pplcore-std",
    insert_workspace=True,
    sync_inference=True,
    parallelism=stem_config.get("parallelism"),
)
```

</details>

这两段说明了：

- sundry 这个"检测 stem"从 `models/t4/sundry/param.json` 读模型参数；
- 跟踪参数只处理 `urban_sundry` 这一类（**不是模型认识的所有类别**）；
- `parallelism = 4` 对应生成图里的 `cloned = 4`（4 个工作实例）；
- `Detector(...)` 是 `pplcore-template` 的图构建 DSL：`node_type="pplcore-std"`、`sync_inference=True` 生成一个 `pplcore_std::SyncInference` 节点；`preprocess_name="main_image_preprocess"` 表示它复用主图预处理节点已生成的图和 Image。

### 2.2 找到 sundry 的报警配置和前置子图

<details class="source"><summary>读源码 · 选择 sundry.json 和前置子图</summary>

**C · megflow-city-std**　`ppls/v4.0.1/city_image_with_video.graph.py` 第 380～384 行

```python
"sundry": {
    "params_dir": configs_path,
    "params_filename": "sundry.json",
    "stem_graph": stem_graph_dict["sundry"]["stem"],
},
```

</details>

这说明事件 `sundry` 的报警 JSON 是 `configs/v4.0.1/t4/.../sundry.json`，它挂在 `sundry` 这个检测 stem 后面。

> **💡 记住这个关系：** 模型 `param.json` 决定"模型怎么跑"，报警 `sundry.json` 决定"哪些结果要报"，`graph.py` 决定"它们怎么连起来"。三者分别在不同文件，改错地方就会"改了没效果"。

**四个长得相似的名字分开记。** 在这一条业务里，city_image_with_video_all 是流水线键，video 是要跟的子图，sundry_det_sync_inf 是其中用到的检测实例，SUNDRYSTACK 是对外事件名。模型内部识别的类别还叫 urban_sundry。它们回答的问题依次是“启动哪一套”“走哪条路”“找哪一个计算位置”“给用户报什么事”“模型认出了什么”。

例如只在 Rust 中搜索 SUNDRYSTACK，可能找不到做检测的地方，因为同一份检测代码可以被多个事件复用。先由事件找到报警配置，再由连接退回检测实例，最后用实例的 ty 和 model_type 找通用实现。反过来，只搜索 urban_sundry 也不能直接判断用户打开的是哪一项事件。

## 3. 第二步：先找视频的连接，再看节点参数

项目里同时存在：Python 的作图脚本、生成后的 TOML、磁盘上的模型资源、运行包里实际携带的文件。改第一份通常还要重新生成后面的内容。下面以**当前磁盘上的生成图**为准；**不能用它证明某台机器正在运行这一版**。

先画清两条分支：

```text
图像分支     检测 → 排序 ─────────→ sundry_alert → skip_exporter
视频分支     检测 → 排序 → 跟踪 ──→ sundry_alert → skip_exporter
                         ↑
                 按 urban_sundry 跟踪
```

### 3.1 图像分支的连接（没有跟踪）

<details class="source"><summary>读源码 · 图像分支的三段连接</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 587～595 行

```toml
ports = [ "sundry_alert:out", "skip_exporter:inp",]

[[graphs.connections]]
cap = 16
ports = [ "sundry_det_sync_inf:out", "sundry_det_reorder:inp",]

[[graphs.connections]]
cap = 16
ports = [ "sundry_det_reorder:out", "sundry_alert:inp",]
```

</details>

### 3.2 视频分支的连接（多一个跟踪节点）

<details class="source"><summary>读源码 · 视频分支的四段连接</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 1516～1528 行

```toml
ports = [ "sundry_alert:out", "skip_exporter:inp",]

[[graphs.connections]]
cap = 16
ports = [ "sundry_track:out", "sundry_alert:inp",]

[[graphs.connections]]
cap = 16
ports = [ "sundry_det_sync_inf:out", "sundry_det_reorder:inp",]

[[graphs.connections]]
cap = 16
ports = [ "sundry_det_reorder:out", "sundry_track:inp",]
```

</details>

对比两张分支：

| | 图像分支 | 视频分支 |
|---|---|---|
| 检测输出 → | `sundry_det_reorder` | `sundry_det_reorder` |
| 重排输出 → | `sundry_alert` | `sundry_track` |
| 跟踪输出 → | （无跟踪） | `sundry_alert` |
| 报警输出 → | `skip_exporter` | `skip_exporter` |

> **📌 读法提醒：** 图里有**两处** `sundry_det_sync_inf`（图像分支和视频分支各一个或共享同一个顶层节点），**不要搜到第一处就停止**。看到 `sundry_alert` 先看它的 `event_config_path` 是 `image/` 还是 `video/`。

### 3.3 三个关键节点的参数

<details class="source"><summary>读源码 · 视频报警、跟踪和重排节点</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 1104～1130 行

```toml
name = "sundry_alert"
ty = "AlarmV2"
event_config_path = "{{WORKSPACE}}/configs/v4.0.1/t4/video/sundry.json"

[graphs.nodes.params]
fps = 0.5
alert_api_version = "ai-paas"
[graphs.nodes.params.alert_kind]
ai-paas = "SUNDRYSTACK"
legacy = "sundrystack"
limbo = "sundrystack"
[[graphs.nodes]]
name = "sundry_track"
ty = "pplcore_std::IoUTracker"
process_class_names = [ "urban_sundry",]
related_nodes = [ "MainGraphInference::sundry_alert",]

[graphs.nodes.params]
max_history_len = 6
min_boxes = 1
miss_tolerance = 8
sigma_h = 0.0
sigma_iou = 0.05
[[graphs.nodes]]
name = "sundry_det_reorder"
ty = "Reorder"
related_nodes = [ "MainGraphInference::sundry_alert", "MainGraphInference::sundry_track",]
```

</details>

用大白话读每个字段：

- `sundry_alert`：
  - `ty = "AlarmV2"`：报警节点；
  - `event_config_path`：用哪份报警 JSON（这里是 `video/` 版）；
  - `fps = 0.5`：报警节点的处理帧率配置（注意：窗口看的是全局 `get_fps().video_fps`，不是这个 0.5，见 [time.md](time.md)）；
  - `alert_api_version = "ai-paas"`：选哪套事件名映射（对应 `alert_kind` 的 `ai-paas` 键 → `"SUNDRYSTACK"`）。
- `sundry_track`：
  - 只跟踪 `urban_sundry`；
  - `related_nodes` 指向报警节点名字（注意前缀 `MainGraphInference::` 就是代码里计算的 `server_node_id` 那种形式）；
  - 若轨迹被过滤，会把该名字写进 `filtered_nodes`，报警节点就跳过。
- `sundry_det_reorder`：
  - `ty = "Reorder"`（裸名，flow-rs 的实现）；
  - `related_nodes` 里有报警和跟踪节点。

### 3.4 检测器节点

<details class="source"><summary>读源码 · 视频检测器的输入和模型</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 6687～6712 行

```toml
name = "sundry_det_sync_inf"
ty = "pplcore_std::SyncInference"
cloned = 4
related_nodes = [ "MainGraphInference::sundry_alert", "MainGraphInference::sundry_track", "MainGraphInference::sundry_det_reorder",]

[nodes.params]
batch_size = 8
timeout = 1000
device = "cuda"
[nodes.params.image_process]
class_names = [ "IMAGE",]
device = "cuda"
height = 768
width = 1280
op_type = "CropResize"
pixel_format = "BGR"
[nodes.params.model_params]
anchor_num = 20460
class_names = [ "urban_building_garbage", "urban_sundry",]
axes_order = "NHWC"
device = "lite_cuda"
model_framework = "mge"
model_path = "{{WORKSPACE}}/models/t4/sundry/convert_res/247aca5a-62ec-4607-8bc0-57d3cf4d11d2/root.mge"
model_type = "DetectorAnchorBase"
filter_mode = false
postprocess_device = "host"
```

</details>

把参数分组看：

| 分组 | 参数 | 白话 |
|---|---|---|
| 调度 | `cloned = 4` | 4 个工作实例（吞吐；不要和 `batch_size` 相乘断言必须等满 32 帧） |
| 调度 | `batch_size = 8`, `timeout = 1000` | 每批最多 8 个样本，最多等 1000ms |
| 前处理 | `op_type = "CropResize"`, `class_names = ["IMAGE"]`, `width/height = 1280×768`, `pixel_format = "BGR"` | 从 `IMAGE`（整图）裁图，输出 1280×768 BGR |
| 模型 | `model_type = "DetectorAnchorBase"`, `model_framework = "mge"`, `device = "lite_cuda"` | 用哪种 Filler、什么模型格式、在哪个设备执行 |
| 模型 | `class_names = ["urban_building_garbage", "urban_sundry"]` | 模型认识两类目标（**注意不止杂物**） |
| 模型 | `anchor_num = 20460`, `filter_mode = false`, `postprocess_device = "host"` | 锚点数、不用过滤模式、后处理在 host |
| 模型 | `model_path = "{{WORKSPACE}}/models/t4/sundry/.../root.mge"` | `{{WORKSPACE}}` 在启动时由 `app/server.py` 替换成实际工作目录 |

> **设备名各有归属：** 节点 `device = "cuda"`、前处理 `device = "cuda"`、模型 `device = "lite_cuda"`、后处理 `postprocess_device = "host"` 分别在不同位置被消费，不能只看一个就推断全部。

## 4. 第三步：从两列分数走到一个事件

### 4.1 模型输出表：哪一列是什么

<details class="source"><summary>读源码 · 视频第一层输出表</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 6757～6785 行

```toml
[[nodes.params.model_params.output_infos]]
tensor_name = "post_process_out"
class_names_enum = [ "urban_building_garbage", "urban_sundry",]
filter_mode = false
offset_reverse = false
offset_norm = "SMART_RELU"
[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "urban_building_garbage_score"
offset = 0

[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "urban_sundry_score"
offset = 1

[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "object_x1_offset"
offset = 2

[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "object_y1_offset"
offset = 3

[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "object_x2_offset"
offset = 4

[[nodes.params.model_params.output_infos.output_mapping_table]]
name = "object_y2_offset"
offset = 5
```

</details>

和火焰测试对比一下就明白为什么不能照抄：

| 列号 | 火焰测试第一层 | 杂物卡第一层 |
|---:|---|---|
| 0 | `fire_score` | `urban_building_garbage_score` |
| 1 | `x1_offset` | `urban_sundry_score` |
| 2 | `y1_offset` | `x1_offset` |
| 3 | `x2_offset` | `y1_offset` |
| 4 | `y2_offset` | `x2_offset` |
| 5 | 这张表无此列 | `y2_offset` |

如果复用火焰的映射表，杂物分数会被当成 `x1` 的位移——**程序可能不崩，但数值全错**。所以每个模型的 `output_mapping_table` 必须按那张表自己的列顺序核对。

### 4.2 模型解码阈值（两类的 `score_thresh` 都是 0.1）

<details class="source"><summary>读源码 · 检测分数与 NMS</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 6928～6934 行

```toml
name = "KeepRatio"
[nodes.params.model_params.score_thresh]
urban_building_garbage = 0.1
urban_sundry = 0.1
[nodes.params.model_params.nms_thresh]
urban_building_garbage = 0.3
urban_sundry = 0.3
```

</details>

### 4.3 事件只保留杂物

<details class="source"><summary>读源码 · 事件映射和目标条件</summary>

**C · megflow-city-std**　`configs/v4.0.1/t4/video/sundry.json` 第 1～24 行

```json
{
    "alarms": [
        {
            "event_type": {
                "ai-paas": "SUNDRYSTACK",
                "legacy": "sundrystack",
                "limbo": "sundrystack"
            },
            "target_type": {
                "ai-paas": "SUNDRYSTACK",
                "legacy": "sundrystack",
                "limbo": "sundrystack"
            },
            "filters": [
                {
                    "process_name": "itemresult_filter",
                    "params": {
                        "expression": "category == 'urban_sundry'"
                    }
                }
            ],
            "output_type": "item"
        }
    ],
```

</details>

三层"只关心杂物"：

1. **跟踪器**：`process_class_names = ["urban_sundry"]`，建筑垃圾不跟踪；
2. **事件过滤器**：`itemresult_filter` 的表达式 `category == 'urban_sundry'`，建筑垃圾在报警阶段被淘汰；
3. **报警输出**：`output_type = "item"`，报警写在目标上。

所以：**模型认识两类，但这张卡只关心杂物**。某个 `urban_building_garbage` 的框没被这张卡选中，**不能据此说模型没有检出它**——它可能已被模型检出、写进了 `frame.items`，只是被跟踪/过滤配置排除了。

## 5. 第四步：确认两个不同的库版本

<details class="source"><summary>读源码 · 应用锁定的报警库版本</summary>

**C · megflow-city-std**　`Cargo.lock` 第 2825～2827 行

```text
name = "pplcore-rs"
version = "1.7.91"
source = "registry+http://crates-git-server-core-hhb.mcd.megvii-inc.com/megvii-crates.io-index"
```

</details>

<details class="source"><summary>读源码 · 应用锁定的标准库版本</summary>

**C · megflow-city-std**　`Cargo.lock` 第 2871～2873 行

```text
name = "pplcore-std"
version = "0.6.50"
source = "registry+http://crates-git-server-core-hhb.mcd.megvii-inc.com/megvii-crates.io-index"
```

</details>

**书里逐行剖析的 `pplcore-rs-std` 是 0.6.65，城管仓锁定的是 0.6.50 + 1.7.91。** 后面讲公共报警过滤器时直接读本机 Cargo 缓存里对应的 `pplcore-rs` 1.7.91；而节点章节里 0.6.65 才有的特性（例如 `SyncInference` 检查三个节点 ID、新增的监控/调试分支）**不能自动推断到应用的 0.6.50**。

比如 [case.md](case.md) 会具体对比 0.6.50 与 0.6.65 在 `filtered_nodes` 检查上的差异。要验证正在运行的程序，需要继续核实构建实际用的 lockfile、patch、二进制和运行包。

## 6. 一张杂物卡全景图

```text
configs/.../video/sundry.json ──> AlarmV2 过滤链（只保留 urban_sundry）
models/t4/sundry/param.json ───> 模型契约（两类、列号、锚点）
graph.py ──────────────────────> 图：
  GliderServer → FrameConverterV2 → MainGraphPreprocess
    → sundry_det_sync_inf（cloned=4, batch=8, IMAGE→1280×768 推理）
    → sundry_det_reorder（按 partial_id）
    → sundry_track（只跟踪 urban_sundry）
    → sundry_alert（报警 JSON + 动态规则）
    → skip_exporter → 输出合并/协议/编码
```

## 7. 自测

1. `project.toml` 里 `definition` 和 `path` 分别是什么？为什么不能凭输出文件名猜生成器？
2. 图像分支和视频分支在 `sundry` 这条线上差哪个节点？它只处理哪个类别？
3. 模型认识两类目标，为什么这张卡只报杂物？说出至少两处限制。
4. 城管仓锁定的 `pplcore-std` 版本和本书分析的版本分别是多少？这会带来什么问题？

<details><summary>参考答案</summary>

1. `definition = ppls/v4.0.1/city_image_with_video.graph.py`（生成器），`path = ppls/v4.0.1/t4/city_video_all.toml`（生成图）。同目录有相似文件名的 `city_video_all.graph.py`，猜错会看到不同的类别/跟踪配置。
2. 差一个跟踪节点 `sundry_track`（`pplcore_std::IoUTracker`）；它只在 `process_class_names = ["urban_sundry"]` 上做跟踪。
3. 跟踪器只处理 `urban_sundry`；报警 JSON 的 `itemresult_filter` 表达式 `category == 'urban_sundry'` 也会把建筑垃圾删掉（输出类型 item；后续根级过滤器也会作用于它）。
4. 城管仓锁定 `pplcore-std 0.6.50` 和 `pplcore-rs 1.7.91`；本书分析 `pplcore-std 0.6.65`。0.6.65 新增的节点行为/调试特性在 0.6.50 里可能不存在，不能直接套用到应用的行为上。

</details>
