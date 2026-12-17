# 从一张杂物堆放卡倒查整张图

从这章开始，案例为本机 megflow-city-std 的 T4 版本。这里的「卡」是对外可选择的一项业务能力，例如判断指定区域是否存在杂物堆放。卡片、模型和图节点不一定一一对应。多个卡可共享检测器，同一张卡也可能依赖多个模型。

## 第一步，从 project.toml 找到确切的图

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


把名字一个一个对上。流水线键是 city_image_with_video_all，definition 是 `city_image_with_video.graph.py`，path 却是 `t4/city_video_all.toml`。同目录还有文件名很像的 city_video_all.graph.py。若凭输出文件名猜脚本，就会在 sundry 的类别列表和跟踪参数上走错路。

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

if wo_track:
    # 不添加 track 节点，如图片仓
    stem_graph_dict[name] = {
        "det": det,
        "stem": det,
    }
else:
    # 添加 track 节点
```

</details>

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


项目中同时有 Python 的计划、生成后的 TOML、磁盘上的模型资源、运行包里实际携带的文件。改第一份通常还要重新生成后面的内容。下面以**当前磁盘上的生成图**为准，不能用它证明某台机器正在运行这一版。

## 第二步，先找视频的连接，再看节点参数

```text
图像分支     检测 → 排序 ─────────→ sundry_alert → skip_exporter
视频分支     检测 → 排序 → 跟踪 ──→ sundry_alert → skip_exporter
                         ↑
                 按 urban_sundry 跟踪
```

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


对于同名的 sundry_alert，先看 event_config_path 里是 image 还是 video。对于同名的检测器，核对 related_nodes 是否包含 sundry_track。图里能找到两处 sundry_det_sync_inf，不要搜到第一处就停止。

视频这里读取 IMAGE，做 1280×768、BGR、KeepRatio；cloned=4、batch_size=8。前者关乎实例数，后者关乎每批能容纳的样本，不能相乘后断言每条流必须等满 32 帧。设备名、框架、实际路径、模型类型和后处理设备分别有自己的字段。

## 第三步，从两列分数走到一个事件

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


| 列号 | 火焰测试第一层 | 杂物卡第一层 |
|---:|---|---|
| 0 | fire_score | urban_building_garbage_score |
| 1 | x1 偏移 | urban_sundry_score |
| 2 | y1 偏移 | x1 偏移 |
| 3 | x2 偏移 | y1 偏移 |
| 4 | y2 偏移 | x2 偏移 |
| 5 | 这张表无此列 | y2 偏移 |

如果复用火焰的映射表，杂物分数会被当作 x1 的位移。即使程序没有崩溃，数值也完全错位。业务卡只关心 urban_sundry，但模型还认识 urban_building_garbage。跟踪配置只处理前者，事件级表达式也只保留前者。某个框没被这张卡选中，不能据此说模型没有检出它。

## 第四步，确认两个不同的库版本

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


本书逐行剖析的标准库为 0.6.65，城管仓锁定的是 0.6.50 和 1.7.91。后面的公共报警过程直接读本机 Cargo 缓存中对应的 1.7.91。节点章节里 0.6.65 的特性，尤其监控和调试分支，不能自动推断到应用的 0.6.50。若要验证运行程序，需要继续核实构建实际使用的 lockfile、patch、二进制和运行包。
