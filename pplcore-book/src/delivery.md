# 从卡片需求到能验证的工程变更

> **🎯 本章目标**  
> 用一个具体任务练习"工程师怎么改算法仓"：杂物检测图上已有明确目标，但产品希望**减少小块杂物误报**。读完你要能：  
> 1. 先把需求定位到正确的层（模型？配置？过滤器？节点？）；  
> 2. 用正确的文件串起证据，只读核对而不乱改；  
> 3. 针对不同改动类型（阈值/模型/过滤器/打包）做对应验证；  
> 4. 知道为什么"改了源文件"不等于"线上生效"。

## 1. 第一步：先给需求定位

"减少小块杂物误报"可能对应好几种完全不同的改法。先问清楚，再决定改哪里：

| 你观察到的事实 | 首先检查什么 | 可能的修改范围 |
|---|---|---|
| 原始输入就缺目标区域 | 上游裁剪、颜色、几何、图节点选择 | 前处理配置或已有 `ImageOp` |
| 输出列与模型不对应（框乱/分数错位） | `tensor_name`、`offset`、类别顺序和锚点 | 模型参数、专用 Filler |
| 目标已在 `frame.items`，只是不满足某卡规则 | 事件映射、默认规则、实际动态参数 | 现有公共过滤器或业务配置 |
| 需要跨帧历史且现有规则不够 | 状态归属、复位、失效轨迹 | 业务有状态 filter，必要时才设计图节点 |
| 需要一条独立输入输出边、并发或资源生命周期 | 图的端口、资源、数据类型、刷新条件 | 自定义节点及图生成器 |

把"减少小块误报"拆开看：

| 可能原因 | 改哪里 | 影响范围 |
|---|---|---|
| 碎片在合并前被单块面积门槛过滤 | `rect_size_filter` 的参数 / 规则 `target_min` | 只影响这张卡使用该规则的任务 |
| 小块和大块合并后仍然被当成独立碎片上报 | `[megcity]combination_filter` 的 `gap`/`iou` | 只影响这张卡的合并逻辑 |
| 目标只闪一下就被上报 | 持续时间 `duration` / `window_percentage` | 时间窗口逻辑 |
| 模型本身给小块高分 | 模型侧 `score_thresh` / 报警 `threshold` | 模型侧会影响**共享这个模型的所有卡** |

> **⚠️ 重点：** 共享模型的其他卡也会受模型阈值影响。一个业务例外不宜悄悄改变全部 `DetectorAnchorBase` 的行为。确实需要不同输出协议时，**用明确的新注册键**让旧模型继续走自己的路径（隔离原则，见 [skill.md](skill.md)）。

## 2. 第二步：用正确的文件串起证据

```text
specs/v4.0.1/t4/project.toml
  ├─ definition  → ppls/v4.0.1/city_image_with_video.graph.py
  ├─ models_path → models/t4/sundry/param.json 与实际模型、anchor
  ├─ configs_path→ configs/v4.0.1/t4/{image,video}/sundry.json
  └─ path        → ppls/v4.0.1/t4/city_video_all.toml
                      ↓
          节点构造参数、connections、event_config_path
                      ↓
          节点实现、过滤器实现、输入 schema、实际任务
```

### 2.1 事件是怎么被接进图的

<details class="source"><summary>读源码 · 找不到配置会跳过，存在时如何接 AlertGraph</summary>

**C · megflow-city-std**　`ppls/v4.0.1/city_image_with_video.graph.py` 第 447～474 行

```python
# 根据 event_config_dict，构建每个功能的整体计算图
pipeline_graphs = {}
for event_name, event_config in event_config_dict.items():
    event_params_path = os.path.join(
        event_config["params_dir"], event_config["params_filename"]
    )
    if not os.path.exists(event_params_path):
        logger.error(
            f"Not support event with name '{event_name}' since not found "
            + f"the param file at {event_params_path}. Ignore and continue."
        )
        continue

    if "stem_graph" in event_config and event_config["stem_graph"]:
        stem_graph = event_config["stem_graph"]
        try:
            pipeline_graphs[event_name] = AlertGraph(
                event_name,
                stem_graph,
                event_params_path,
                alert_api_version=alert_api_version,
                node_type="pplcore-rs-v2",
                insert_workspace=True,
            )
        except json.decoder.JSONDecodeError as e:
            logger.error(
                f"Fail to load json ({event_params_path}) when create the AlertGraph for event '{event_name}'\n{e}"
            )
```

</details>

这说明：

- 每个事件需要 `stem_graph`（检测/跟踪前置子图）+ 报警 JSON 路径；
- JSON 不存在或解析失败时事件会被**跳过**（打 error 日志继续），所以"配置里写了事件但图里没有"先查文件路径和 JSON 语法；
- 报警节点的 `alert_kind` 等也是从这里生成的。

### 2.2 改了 `param.json`，节点真的会重新读吗

<details class="source"><summary>读源码 · 节点是否还会从磁盘读取 param.json</summary>

**S · pplcore-std 0.6.65**　`src/utils/parse/model.rs` 第 275～307 行

```rust,ignore
pub fn param_json_to_args(args: &Args, sync: bool) -> Args {
    // 如果存在已经跑过图优化器或者没有实际可用的 param.json，直接使用原来传进来的，挂了就挂了吧
    if args.contains_key("params")
        && (sync && args["params"].get("model_params").is_some()
            || !sync && args["params"].get("model_path").is_some())
        || !args.contains_key("model_path")
    {
        return args.clone();
    }

    let model_path = PathBuf::from(args["model_path"].as_str().unwrap());
    let mut param = super::read_json(&model_path.join("param.json")).unwrap();
    param_to_args(&mut param, args, model_path, sync)
}

pub fn param_to_args(param: &mut Value, toml_args: &Args, base_path: PathBuf, sync: bool) -> Args {
    let args = &toml::Value::try_from(toml_args).unwrap();
    let args = &toml_to_json(args).unwrap();

    // 前处理不在 param.json 中，自动生成
    let image_process = match args.get("params") {
        Some(node_params) => match node_params.get("image_process") {
            Some(image_process) => image_process.to_owned(),
            None => make_preprocess_param(args, param),
        },
        None => make_preprocess_param(args, param),
    };

    // 相对路径换成绝对路径
    for path in param["files"].as_array_mut().unwrap().iter_mut() {
        path["name"] = json!(base_path.join(path["name"].as_str().unwrap()));
    }
    if let Some(infos) = param.get_mut("anchor_file_infos") {
```

</details>

`param_json_to_args` 的行为：

- 如果图里已经展开了 `params.model_params`（同步路径）或 `params.model_path`（拆分路径），**直接返回原参数，不再去读磁盘上的 `param.json`**；
- 否则才从 `model_path` 目录读 `param.json` 并展开。

> **⚠️ 结论：** 改完源 `param.json` 后，**已经生成的 TOML 里可能还是旧参数**。要先确认当前版本具体走哪条分支，再决定要重新生成什么（通常是重新运行 graph 生成器 / `make pack`）。

## 3. 第三步：学会只读核对

下面的命令在本机对应目录运行，使用 Python 3.11 以上自带的 `tomllib`，**不会启动推理或重新打包**。

> 生成图里还有 `{{ MAX_QUOTA }}` 这样的裸占位符，直接拿 `tomllib` 解析会报错。示例只在内存中临时把它们当成字符串来查看拓扑；没有为运行时选择任何参数，也不把这次解析当作部署校验。

```bash
cd /data/algorithm_warehouse/megflow-city-std
python3 - <<'PY'
import json, pathlib, re, tomllib
root = pathlib.Path("specs/v4.0.1/t4")
spec = tomllib.loads((root / "project.toml").read_text())
p = spec["pipelines"]["city_image_with_video_all"]
print(p["definition"], "->", p["path"])
text = pathlib.Path(p["path"]).read_text()
# 只读取拓扑。把单独占值的模板变量暂时当成字符串，保留引号内的路径。
text = re.sub(r'(?m)^(.*?=)[ \t]*(\{\{[ \t]*\w+[ \t]*\}\})[ \t]*$', r'\1 "\2"', text)
graph = tomllib.loads(text)
video = next(g for g in graph["graphs"] if g["name"] == "video")
for node in video["nodes"]:
    if node["name"].startswith("sundry"):
        print(node["name"], node["ty"])
for node in graph["nodes"]:
    if node["name"] == "sundry_det_sync_inf":
        print(node["related_nodes"], node["params"]["model_params"]["score_thresh"])
alarm = json.loads(pathlib.Path("configs/v4.0.1/t4/video/sundry.json").read_text())
print([f["process_name"] for f in alarm["filters"]])
PY
```

这段脚本逐行在做什么：

1. 读 `project.toml`，取得 `city_image_with_video_all` 流水线的 `definition`（生成器）和 `path`（生成图）；
2. 读生成图文本，用正则把**独占一行的 `{{ 变量 }}`** 替换成带引号的字符串（只为了能解析拓扑，不改变文件）；
3. 用 `tomllib` 解析，找到名为 `video` 的子图，打印其中名字以 `sundry` 开头的节点名和类型；
4. 打印顶层 `sundry_det_sync_inf` 的 `related_nodes` 和 `score_thresh`；
5. 读视频报警 JSON，打印根级 `filters` 的 `process_name` 列表。

输出中应能分别看到 `sundry_alert`、`sundry_track`、`sundry_det_reorder`，以及顶层检测器的关联信息和阈值。**如果仓库已更新，先根据新的 `project.toml` 调整定位，不要盲抄路径。**

**为什么同一个检测器打印了两行？** 上半段循环只遍历 video 子图中的节点，下面的循环却遍历整个图文件顶层的 nodes。当前 T4 文件中，两处都定义了名叫 sundry_det_sync_inf 的检测实例。看输出里的 related_nodes，一行只有报警和重排，另一行还出现了 sundry_track。两行的杂物门槛都是 0.1，单看数字无法分清。再对照 video 子图中重排输出是否连到跟踪器，才能确认正在追查哪条路径。这里打印两行是查找范围造成的，不能据此判断同一帧推理了两次。

## 4. 第四步：按改动类型验证

### 4.1 仅更新阈值

- 对照**实际消费的键**（`SUNDRYSTACK` / `SUNDRYSTACK__URBAN_SUNDRY`），核对默认值、schema、图片与视频分支、任务动态参数；
- 用**门槛下、恰好等于门槛、门槛上**三个样本验证；
- 共有字段保持一致，时间字段只在需要的路径验证。

### 4.2 替换模型

- 记录文件哈希（`md5sum`）、来源和设备——**文件同名不代表内容相同**；
- 核对框架（`model_framework`）、输入 dtype/布局/分辨率、批量档位、输出名、列含义（`output_mapping_table`）、anchor 文件和顺序、归一化选项、`nms_thresh`、`bind_relations`；
- 核对最终生成的 TOML 里 `model_type`、`model_path`、`score_thresh`、`nms_thresh`、`bind_relations`；
- **把阈值变化当成行为变化**，明确报告旧值和新值。

### 4.3 新过滤器

- 先做纯判断测试（构造 `AlarmRule` + `ItemResult` 夹具）；
- 再查注册名、`mod.rs` 引入、处理顺序、失败描述（describe）、`reset/skip`；
- 跨帧逻辑补充测试：跳帧、重复帧、目标消失、多路/多 ROI。

### 4.4 交付算法仓（打包）

按目标平台的规格、repacker 和实际 `Makefile` 检查依赖库与编译步骤。当前城管 Makefile 拆分了编图、生成配置、打包等操作：

<details class="source"><summary>读源码 · 当前城管仓包装的编图和打包步骤</summary>

**C · megflow-city-std**　`Makefile` 第 38～44 行

```text
# 根据 project.toml 中记录的计算图的 definition / path 作为输入输出路径编译计算图
python3 -m "pplpack.scripts.compile_graph" -p ${SPEC}/project.toml
# 根据 project.toml 中的信息生成 megcanal 所需的打包 mmcv 的 config.cfg 文件
python3 -m "pplpack.scripts.generate_config_cfg" -p ${SPEC}/project.toml
# 根据 project.toml 中的信息生成 megcanal 所需的打包 mmcv 的打包配置
python3 -m "pplpack.scripts.generate_project_toml_for_mmcv" -p ${SPEC}/project.toml -o ${SPEC}/project.mmcv.toml
megcanal pack -p ${SPEC}/project.mmcv.toml
```

</details>

打包完成后记得走完整个交付链：

```text
改源文件 → 重新生成图 → 重新打包镜像/包
→ 更新 tests/pplinf.<平台>.yaml 里的镜像 tag
→ 重新跑测试
→ 检查退出码 0 且推理完成（frame/detected/alert 分开看）
```

**包构建成功**与**设备推理验证**是两件不同的事。

> **说明：** 本书是静态教程，没有替换模型、改卡或打包发布算法仓；上面是方法练习和验证清单。

**做一次最小的改动验收。** 假设需求是让报警默认分数从 0.50 降到 0.40，模型侧门槛固定得更低，其他关卡都通过。下表只判断分数关，先写好预期再看结果。

| 候选分数 | 原默认值 | 新默认值 | 新版本但任务显式下发 0.60 |
|---|---|---|---|
| 0.39 | 拒绝 | 拒绝 | 拒绝 |
| 0.40 | 拒绝 | 通过 | 拒绝 |
| 0.45 | 拒绝 | 通过 | 拒绝 |
| 0.50 | 通过 | 通过 | 拒绝 |
| 0.61 | 通过 | 通过 | 通过 |

第三列实验假设任务覆盖已经匹配到正确的键。若只选一张 0.61 的图，新旧版本都会通过，实验无法证明改动生效。把默认值试验和显式覆盖试验分开保存，才知道问题出在规则文件、任务合并还是后续过滤。

## 5. 一个更安全的"只读分析"工作流

当别人问"如果换这个模型会影响哪些地方"而**不要求你直接改**时：

1. 把生成器输出到一个**临时路径**，和已提交的 TOML 做 diff，列出需要的变更（不要改工作区）；
2. 检查 `param.json` 声明的每个文件是否存在、md5 是否匹配；
3. 核对 anchor 数量/宽高/类型是否和输出匹配；
4. 明确报告哪些改动是源码修改、哪些是生成产物、哪些步骤（打包/远程推理）**没有执行**。

## 6. 自测

1. "减少小块杂物误报"有哪几种不同的层可以实现？为什么改模型阈值要特别小心？
2. 为什么改了 `models/t4/sundry/param.json` 后，节点还可能在用旧参数？源码依据是什么？
3. 只读核对脚本为什么要把 `{{ 变量 }}` 替换成字符串？它算部署校验吗？
4. 打包成功后还要做哪两件事才算闭环？为什么"服务启动成功"不等于成功？

<details><summary>参考答案</summary>

1. 可以在 `rect_size_filter`/规则 `target_min`（按卡规则）、`combination_filter` 的合并逻辑、持续时间窗口、模型解码 `score_thresh` 或报警 `threshold` 等不同层处理；改模型阈值会影响共享同一模型的所有卡，属于全局行为变化。
2. `param_json_to_args` 在检测到图里 `params.model_params`（或拆分路径 `params.model_path`）已存在时会直接返回原参数，不再读磁盘 `param.json`；已生成的 TOML 不会自动更新，需要重新生成。
3. 因为生成 TOML 里有 `{{ PORT }}`/`{{ WORKSPACE }}` 等占位符，不是合法 TOML；替换只为查看拓扑，没有做运行时渲染/参数选择，不算部署校验。
4. 还要更新测试 YAML 的镜像 tag 并重新跑测试/推理验证，确认退出码 0 且推理完成，并分别核对 frame/detected/alert；服务启动成功不代表处理了帧或产出了正确结果。

</details>
