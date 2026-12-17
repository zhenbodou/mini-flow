# 从卡片需求到能验证的工程变更

用一个具体任务练习：杂物检测图上已有明确目标，但产品希望减少小块杂物误报。先确认要改变的是实际最小面积、合并前的碎片、持续时间还是模型分数。四者对应不同代码，改错层会影响共享模型的其他卡。

## 第一步，先给需求定位

| 观察到的事实 | 首先检查 | 可能的修改范围 |
|---|---|---|
| 原始输入就缺目标区域 | 上游裁剪、颜色、几何、图节点选择 | 预处理配置或已有 ImageOp |
| 输出列与模型不对应 | tensor_name、offset、类别顺序和 anchor | 模型参数、专用 Filler |
| 目标已在 frame.items，仅不满足某卡规则 | 事件映射、默认规则、实际动态参数 | 现有公共过滤器或业务配置 |
| 需要跨帧历史且现有规则不够 | 状态归属、复位和失效轨迹 | 业务有状态 filter，必要时才设计图节点 |
| 需要一条独立输入输出边、并发或资源生命周期 | 图的端口、资源、数据类型、刷新条件 | 自定义节点及图生成器 |

已有能力先复用。一个业务例外不宜悄悄改变全部 DetectorAnchorBase 的行为。确实需要不同输出协议时，用明确的新注册键，让旧模型继续走自己的路径。

## 第二步，用正确的文件串起证据

```text
specs/v4.0.1/t4/project.toml
  ├─ definition → ppls/v4.0.1/city_image_with_video.graph.py
  ├─ models_path → models/t4/sundry/param.json 与实际模型、anchor
  ├─ configs_path → configs/v4.0.1/t4/{image,video}/sundry.json
  └─ path → ppls/v4.0.1/t4/city_video_all.toml
                      ↓
         节点构造参数、connections、event_config_path
                      ↓
         节点实现、过滤器实现、输入 schema、实际任务
```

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


标准库的 param_json_to_args 在已有展开参数等条件下会直接返回原参数。同步路径可检查 params.model_params，拆分路径可检查 params.model_path。另一条路径再从 model_path 下读取 param.json。**改动 param.json 后已经生成的 TOML 可能仍含旧参数。** 先确认当前版本具体走哪条分支，再决定需要重新生成什么。

## 第三步，学会只读核对

下面的命令在本机对应目录运行，使用 Python 3.11 以上的 tomllib。它不会启动推理或重新打包。生成图第 7 行等位置还有 `{{ MAX_QUOTA }}` 这样的裸占位符。直接拿 tomllib 解析会报错，所以示例只在内存中临时将它们当成字符串来查看拓扑。没有为运行时选择任何参数，也不把这次解析当作部署校验。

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

输出中应能分别看到 sundry_alert、sundry_track、sundry_det_reorder 和两个同名顶层检测器的关联信息。若仓库已更新，先根据新的 project.toml 调整定位。

## 第四步，按改动类型验证

- **仅更新阈值**。对照实际消费键，核对默认值、schema、图片与视频分支、任务动态参数。用门槛下、等于门槛、门槛上三个样本。共有字段保持一致，时间字段只在需要的路径验证。
- **替换模型**。记录文件哈希、来源和设备，核对框架、输入类型与布局、批量档位、输出名、数据含义、anchor 文件和顺序、归一化、NMS、关联关系，再核对最终生成图。文件同名不代表内容相同。
- **新过滤器**。先做纯判断测试，接着查注册名、处理顺序、失败描述和重置。跨帧逻辑补充跳帧、重复帧、目标消失、多路与多 ROI。
- **交付算法仓**。按目标平台的项目规格、repacker 和实际 Makefile 检查依赖库与编译步骤。当前城管 Makefile 拆分了编图、生成配置、打包等操作。正式交付还需按目标仓约定执行相应 pplpack 打包流程并核实产物标识、平台、流水线、支持卡与日志。包构建成功与设备推理验证是两件不同的事。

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


本书的交付物是静态教程，未替换模型、改卡或打包发布算法仓。
