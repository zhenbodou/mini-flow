# 算法仓开发技能总览：三层配置与四条黄金流程

> **🎯 本章目标**  
> 前面读懂了"零件怎么工作"；这一章讲"工程师怎么干活"。读完你要能回答：  
> 1. 算法仓由哪些部分组成，改一个东西应该动哪一层？  
> 2. 什么是"三层配置平面"，为什么改完源文件常常"没生效"？  
> 3. 新增一个报警事件、写一个自定义过滤器、写一个模型后处理器、排查运行时失败——这四件事的标准流程是什么？  
> 4. 哪些坑是新手最常踩的（注册名、同名打包、旧镜像 tag……）？

## 1. 算法仓是什么

**算法仓**是一个视频/图像分析服务，用 MegFlow 数据流图搭起来：一帧帧画面流过"检测 → 跟踪 → 属性 → 报警"等节点，每个节点修改共享的帧结果，报警节点产出事件。

它同时是两种东西的混合体：

- **Rust 插件 crate**：自定义节点、过滤器、模型后处理器，编译成 `megflow.so`；
- **Python 工程壳**：图生成器、打包脚本、服务启动、测试。

**它没有 `main.rs`**——构建成插件后，由 `lib.rs::export()` 注册节点和初始化运行时。同一份源码会为很多硬件平台（t4、a2、atlas、mc40、bm1684、mc50、atlas_910b……）打包。

> **🏭 打个比方：**  
> 标准库 `pplcore-std` 是一盒标准乐高积木；业务仓（如城管仓、告警仓）用积木拼具体产品；`pplcore-template` 是拼装说明书生成器；`pplpack/megcanal` 是把成品装箱发货的打包流水线。

## 2. 依赖栈：谁负责什么

| 组件 | 角色 | 你什么时候需要看它 |
|---|---|---|
| `flow-rs` / `flow-message` / `flow-derive` | **图引擎**：Actor 模型、TOML 图、节点宏、`FrameResult`/`ItemResult`/`Rect` 等消息类型 | 想知道节点怎么被调度、帧结构字段含义 |
| `pplcore-std`（本仓库 `pplcore-rs-std`） | **标准视觉层**：`MainGraphPreprocess`、`SyncInference`/`AsyncInference`、`ImageProcess`、`IoUTracker`、`Reorder`、`Encode`、各种 `ImageOp` 和 `Filler` | 前处理、推理封装、模型后处理、跟踪 |
| `pplcore-rs` | **报警库**：`AlarmV2` + 整套过滤器引擎（`FilterBase`）、`FrameConverterV2`、`ToAlgoResultV2`、`SkipNodeV2` 等 | 报警过滤、事件、输出协议 |
| `mpp` | **硬件抽象**：解码/编码、CV 算子、模型会话、设备内存 | 报错 `libmpp.so not found`、设备/框架问题、性能 |
| `glider-service` | **服务运行时**（gRPC）：`GliderServer` 源节点，管理网络、解码、流生命周期 | 服务启停、调用接口 |
| `glider-interface` | 测试客户端 | 用配置文件驱动一个运行中的仓 |
| `pplcore-template`（Python） | 图构建 DSL（`Detector`、`DetectorTracker`、`AlertGraph`、`make_main_graph`）+ 优化 pass（`add_glider_server`、`insert_skip_node_v2`、`insert_mem_pool`） | 改图、加检测器/事件 |
| `pplpack` / `megcanal`（Python CLI） | 打包：编图 → 构建 whl/包/镜像 → aipaas tar → 上传 | `make pack-<平台>` |

> **⚠️ 两个容易混淆的库：** 你在这个仓库里看到的 `pplcore-rs-std`（crate 名 `pplcore-std`）是**标准库**；报警过滤器在另一个 crate `pplcore-rs` 里。查 `FilterBase` 源码时别找错仓库。

## 3. 目录结构速查

```text
src/            Rust 自定义节点/过滤器/模型后处理（+ lib.rs export、utils.rs）
nodes/          Python 插件节点（多数只有 __init__.py，逻辑在 Rust）
ppls/           *.graph.py 生成器 + 生成的 *.toml
specs/          各平台 project.toml、repacker.toml、algo.yaml、Dockerfile、defaults.json
configs/        报警事件 JSON + SkipNode demux 配置
models/ libs/   模型文件 + .so —— 由 repacker 管理，不要手改
app/server.py   megflow Graph 启动器
tests/          pplinf.*.yaml 测试配置 + tasks.yaml
```

**先用文件扩展名判断该怎样读。** TOML 里的方括号可以划分配置段，两个方括号常用来追加一条记录。JSON 里大括号装带名字的字段，方括号装有顺序的一组条目。Python 的 graph.py 可以按平台和模型参数生成许多重复配置。Rust 的 rs 文件定义实际处理逻辑。模型文件保存运行计算所需的内容，不能靠重命名让另一个执行后端自动读懂它。

试着把一句“让现场能填最低分数”拆成三次核对。第一，看输入说明中有没有这个字段，允许填什么范围。第二，看任务真的传来了什么值。第三，跟到运行时的比较，看它最终和哪一项分数比较。如果只改第一处，已保存的旧任务可能继续发原值。如果改了第二处却写错事件键，第三处也可能沿用默认值。

## 4. 三层配置平面：改哪一层，决定要重做什么

![三层配置平面](planes.svg)

| 平面 | 文件 | 谁读 | 决定什么 | 改完后要做什么 |
|---|---|---|---|---|
| **构建时 Build-time** | `specs/<版本>/<平台>/project.toml`、`repacker.toml` | pplpack/megcanal/repacker | 包名/版本/设备/类型；打包进镜像的模型、动态库、配置 | `make pack-<平台>` 重新打包 |
| **图生成时 Graph-time** | `ppls/<版本>/*.graph.py` → 生成 `ppls/<版本>/<平台>/*.toml` | `pplpack.scripts.compile_graph` | 有哪些节点、怎么连线、节点参数从哪份 `param.json`/报警 JSON 读 | 重新生成图（`compile_graph` / `make pack`） |
| **运行时 Runtime** | `models/<平台>/<模型>/param.json`；`configs/<版本>/<平台>/{video,image}/<事件>.json`；平台下发的布控规则 JSON | 节点构造时的 `param_json_to_args`、`AlarmV2` 运行时的动态配置 | 模型怎么解释输出、过滤器链、阈值、区域、持续时间、冷却时间 | 源 `param.json` 改完要重新生成图；报警 JSON 改动也要重新生成（图里 `alert_kind` 等由它生成） |

**三条铁律：**

1. **不要手改生成的 `ppls/.../*.toml`**——下一次编图会覆盖；改 `.graph.py`。
2. **不要手改 `models/` 和 `libs/`**——由 repacker 拉取覆盖；改 `repacker.toml` 或 `param.json`。
3. **改完上游要沿链条重新生成**：`param.json / 报警 JSON → graph.py → 生成 TOML → 打包镜像/包 → 更新 tests/pplinf.<平台>.yaml 的镜像 tag → 重新跑测试`。

> **⚠️ 最常见的"改了没效果"：** 源文件改了，但图没重新生成、包没重新打，或测试 YAML 还指向上一个镜像 tag（`image_pull_policy: Always` 也救不了，因为 tag 是旧的不可变版本）。

## 5. 五类组件：各自干什么、怎么注册

| 组件 | 是什么 | 写在哪 | 怎么注册/被找到 | 配置里的名字 |
|---|---|---|---|---|
| **Node（图节点）** | 图上的工位，有端口，`exec` 被反复调用 | 标准库 `src/nodes/`；业务仓 `src/nodes/` | `std_node_register!` / `node_register!` | TOML 的 `ty` |
| **ImageOp（前处理算子）** | 裁/缩/补/换色，产出 `Image` + `mat` | 标准库 `src/image_ops/` | `register!(Struct => ImageOpRegistry)` | 节点 `image_process.op_type` |
| **Filler（模型后处理）** | 把模型输出张量翻译成 `ItemResult`/字段 | 标准库 `src/models/` | `register!(Struct => FillerRegistry)`，键是**结构体名** | `param.json` 的 `model_type` |
| **FilterBase（报警过滤器）** | 决定候选目标留/删/改 | `pplcore-rs` 内置；业务仓 `src/filters/` | `register_filter_v2!("名字", Struct)` | 报警 JSON 的 `process_name` |
| **Alarm postprocess** | 把通过过滤器的候选写成报警协议 | `pplcore-rs` 的 `postprocesses/` | `make_postprocess("名字", params)` | 报警 JSON 的 `postprocess[].process_name` |

> **💡 一句话区分：**  
> Node 和 ImageOp 管"图与像素"；Filler 管"模型数字"；FilterBase 管"业务留不留"；postprocess 管"怎么写结果"。

## 6. 四条黄金流程

### 流程 A：新增一个报警事件

1. **准备检测器（stem）**：确认模型目录 `models/<平台>/<模型>/param.json` 存在；在 `graph.py` 的 `build_stem_subgraphs` 里加一个 stem（或用已有的共享检测器，比如多个卡共享同一个杂物检测器）。
2. **映射事件到 stem**：在 `build_pipeline_graphs` 的 `event_config_dict` 里写 `"新事件": {"params_dir": configs_path, "params_filename": "新事件.json", "stem_graph": stem[...]}`，生成 `AlertGraph`。
3. **写报警 JSON**：`configs/<版本>/<平台>/{video,image}/<事件>.json`：
   - `alarms[].{event_type, target_type, filters, output_type}`；
   - `preprocess[]`（`set_frame_id`/`set_pts`/`set_binds`/`set_event_and_target`/`set_finished_track_ids` 等）；
   - 根级 `filters[]`（大小/阈值/ROI/mask/时间/冷却/合并/去重）；
   - 可选 `postprocess[]`（省略时用 `default_postprocess`）。
   - 复制相邻事件的 JSON 改写，比从零写更稳。
4. **有自定义逻辑就写过滤器**：`src/filters/<名字>.rs` 实现 `FilterBase`，`register_filter_v2!("[前缀]<名字>", T)`，并在 `src/filters/mod.rs` 加 `pub mod`。
5. **重新生成 + 验证**：编图（`make pack-<平台>` 或 `compile_graph`）→ 检查生成的 TOML 里有新事件节点、`alert_kind`、`event_config_path` → 打包 → 跑测试（`make test-<平台>`）→ 看日志和任务报告。

> **多事件共享检测器**：`event_config_dict` 里多个事件可以指向同一个 `stem_graph`；共享的检测器参数只需要维护一份。

### 流程 B：写一个自定义报警过滤器

最小骨架（业务仓 `src/filters/my_filter.rs`）：

```rust,ignore
use pplcore_rs::general_alarm_v2::v2::alarm_info::AlarmIntermediateInfo;
use pplcore_rs::general_alarm_v2::v2::filters::{describe_filter, FilterBase, ItemList, RelatedItems};
use pplcore_rs::prelude::AlarmRule;
use serde_json::Value;

#[derive(Clone, Default, Debug, serde::Serialize, serde::Deserialize)]
pub struct MyFilterParams {
    #[serde(default)]
    threshold: f32,
}

pub struct MyFilter {
    name: String,
    params: MyFilterParams,
    // 有状态数据：例如 HashMap<track_id, 上次时间>
}

impl FilterBase for MyFilter {
    fn new(name: String, params: Value) -> Self {
        Self {
            name,
            params: serde_json::from_value(params).unwrap_or_default(),
        }
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn run(
        &mut self,
        item_results: &mut ItemList<'_>,
        rule: &AlarmRule,
        internal_info: &mut AlarmIntermediateInfo,
        _related_items: &mut RelatedItems,
    ) {
        item_results.retain(|item| {
            let passed = item.rect.score.unwrap_or(0.0) >= self.params.threshold;
            if *pplcore_rs::PPLCORE_RS_DESCRIBE {
                describe_filter(self.name.clone(), item.item_id, passed, internal_info);
            }
            passed
        });
    }

    // 有跨帧状态时一定要实现：清理结束的轨迹
    // fn skip(&mut self, frame_id: usize, finished_track_ids: &[String]) { ... }
    // fn reset(&mut self) { clear_fields!(self, some_map); }
}

register_filter_v2!("[xxx]my_filter", MyFilter);
```

接入步骤（缺一不可）：

1. 在业务仓 `src/filters/mod.rs` 加 `pub mod my_filter;`——**不加 `mod` 就不会被编译，`inventory` 不会登记，运行时找不到**；
2. 确认 `src/lib.rs` 里 `pub mod filters;` 且 `export()` 正常链接；
3. 在报警 JSON 的 `filters` 数组里写 `{"process_name": "[xxx]my_filter", "params": {...}}`——**注册名和 `process_name` 必须逐字一致**（包括前缀）；
4. 写单元测试：构造 `AlarmRule` 和 `ItemResult` 夹具，直接调用 `run()`；跑 `cargo test`；
5. 想清楚放在过滤器链的哪个位置（放在 `cooldown` 前后语义不同，见 [custom.md](custom.md)）。

**有状态过滤器的生命周期：**

- `run` 每处理一帧调用一次；
- `clear_finished_track_ids`（内部转调 `skip`）在每轮运行每个过滤器前被调用，给你清理结束轨迹的机会；
- `reset` 在流重置时清空一切状态；
- 按 `track_id` 存历史的 map **必须**实现清理，否则会内存泄漏、旧轨迹状态串到新轨迹上；
- 纯时间事件（逆行、滞留）在单张图片上没有意义——通常只在 `video/` 配置里用，或 `image/` 配置里去掉依赖轨迹的过滤器。

### 流程 C：写一个自定义模型后处理器（Filler）

适用场景：出现了一个新模型族，没有任何现成的 `model_type` 能解释它的输出。

```rust,ignore
use pplcore_std::models::{Filler, FillerRegistry};
use pplcore_std::prelude::*;
use pplcore_std::register;

pub struct MyDetectorPost { /* 解析好的阈值、类名、锚点等 */ }

impl Filler for MyDetectorPost {
    // 检测类模型：重写 fill_frame，新增 ItemResult
    fn fill_frame(
        &self,
        result_view: &ResultView,
        mat: &BlobProxy<f64>,
        frame_result: &mut FrameResult,
        bind_id: usize,
    ) -> usize {
        // 1. 读输出张量、按列号解码、阈值/NMS
        // 2. mat 逆变换回原图
        // 3. frame_result.add_normed_item(category, rect, normed_rect)
        // 4. 返回消耗的输出行数
        1
    }

    // 属性类模型：重写 fill_item，给已有 ItemResult 写字段
    // fn fill_item(&self, result_view, mat, tag, target: &mut ItemResult, h, w) {
    //     target.regressed_results.insert(domain_name.clone(), scores);
    //     target.keypoints = Some(...);
    // }
}

register!(MyDetectorPost => FillerRegistry);
```

关键点：

- `register!(T => FillerRegistry)` 用 `stringify!(T)` 当键——**`param.json` 的 `model_type` 必须等于结构体名（逐字节一致）**；
- 文件要加入 `src/models/mod.rs`（或对应子模块的 `mod.rs`），否则 `inventory` 不会链接；
- 解析配置时需要把新的 `model_type` 加进 `src/utils/parse/model.rs` 里所有相关 match 分支（如果该版本有白名单式的 `model_type` 解析）；
- 检测模型用 `fill_frame`（新增目标）；属性模型用 `fill_item`（改已有目标字段）；
- 新模型类型如果只是布局/postprocess 变体、要求"不影响旧模型"，可以**复制旧实现到新文件、用新结构体名注册**（隔离），不要改旧 Filler 的分支；
- 改 `param.json` 的 `model_type` 后，运行镜像里必须真的编译了新的 `pplcore-std`，否则报 `unexpected key[...] in registry`。

### 流程 D：运行时 / pplinf 失败排障

**核心原则：证据优先。** 读真实日志和真实生成产物，不要凭 README 猜。

1. **按用户原样复现命令**，用对的 Python 环境（必要时用显式路径）。
2. **去最新日志目录看 `0.server_log.log`**——这是算法/服务端日志，真正的 panic / 反序列化错误在这里。`0.log` 是 runner 的启动/传输日志。
3. **找第一个因果错误**：`server run failed`、`broken pipe`、`transport error`、退出码 `134` 往往是**后果**，继续往前读。
4. **沿产物链往上追**：

```text
param.json / configs/**/*.json        (1) 模型 + 报警源
  → ppls/**/*.graph.py                (2) 图生成器
  → ppls/**/<plat>/*.toml             (3) 生成图
  → specs/**/project.toml + Dockerfile (4) 打包源
  → dist/**/image/<pkg>:<tag>         (5) 镜像 + tag 文件
  → tests/pplinf.<plat>.yaml          (6) 测试配置（镜像 tag、init_command、env）
  → dist/test/<plat>/{inf,eval}/...   (7) 运行日志与结果
```

5. 修**最小拥有者**（哪个文件产生的问题就改哪个），重新生成图、重新打包、**更新测试 YAML 里的镜像 tag**、重跑。
6. **成功标准**：退出码 0 **且** 推理完成；`frame/detected/alert` 数量分开报。零报警是算法结果，不是启动失败。

**常见症状表：**

| 症状 | 可能层 | 先查什么 |
|---|---|---|
| `libmpp.so not found` / `dynamic library [mpp] is not found` | 镜像库发现 | `.so` 有没有进镜像；`MPP_LIB_PATH` / `LD_LIBRARY_PATH`；Dockerfile `envs` |
| 加载模型时 `missing field ...` | 生成图 ↔ 模型契约 | `param.json` → 生成 TOML 节点 `model_params` → Rust `Deserialize` 结构体 → 能跑的同类图 |
| 模型能打开，Filler/后处理失败 | 后处理契约 | `model_type` 注册名、输出映射、锚点、类别名、绑定关系 |
| 服务能启动，第一个请求就挂 | 延迟初始化 | 模型/图常在首次 `Analyze` 请求时构造，读**那个时刻**的日志 |
| 跑起来全绿但 0 报警 | 算法结果，不是启动失败 | 分别看检测数、阈值、ROI、分类分数、过滤器链 |

> **两个"最贵"的经验：**  
> 1. **两个模型注册表**：`pplcore_std::SyncInference` 走 `FillerRegistry`（键=结构体名）；旧的 `InferenceV2` 走 `pplcore-rs` 的 `register_model_v2!` 注册表。同一个 `model_type` 在两个表里可能解析到不同实现、写到不同字段。只看 `model_type` 字符串不够。  
> 2. **生成的 MegFlow TOML 是模板**：里面有 `{{ PORT }}`、`{{ WORKSPACE }}` 等占位符，普通 TOML 解析器会报错；应该用所属编译器/渲染器校验，再用 `rg` 查字段。

## 7. 新手常见错误清单

| 错误 | 后果 / 怎么避免 |
|---|---|
| 手改生成的 `ppls/.../*.toml` | 下次编图被覆盖；改 `.graph.py` |
| 手改 `models/` / `libs/` | repacker 覆盖；改 `repacker.toml`/`param.json` |
| 新过滤器没写进 `src/filters/mod.rs` | 不编译、不注册，`process_name` 找不到 |
| 新 Filler 没加进 `src/models/mod.rs` | 同上，`model_type` 找不到 |
| `param.json` 的 `model_type` 和结构体名不一致 | `unexpected key[...] in registry` |
| 属性模型 `domain_name` 和下游过滤器读的键不一致 | 过滤器永远看到"没有结果" |
| 用了 v1 节点（`AlarmV2` 旧版、`FrameConverter` 等） | 优先用 `*V2`：`AlarmV2`、`FrameConverterV2`、`ToAlgoResultV2`、`general_alarm`、`models_v2` |
| 阈值键大小写写错 | `EVENT__TARGET__PRED` 大小写敏感、随 schema 版本变化 |
| 重模型/内存池放进了子图 | 每个流实例化一份，内存爆炸；放顶层 `[[nodes]]`/`[[resources]]` 共享 |
| 测试 YAML 镜像 tag 没更新 | 重跑的是旧镜像，以为"修了没用" |
| 用普通 `Detector` 模板加载绑定模型 | `bind_relations` 丢掉，binds 消失；用 `BindingDetectorStd` |
| 只看 `model_type` 就假设走哪个注册表 | 确认生成节点类型 + 实际查询的注册表 + 结果写到哪个字段 |
| 把"服务起来了"当成功 | 看退出码 0 且推理完成；报警数为 0 要单独分析 |

## 8. 什么时候只改配置、什么时候要改 Rust

```text
只想调阈值/开关注释/区域/持续时间/冷却
    → 改报警 JSON / 平台布控规则 / schema；重新生成图（如涉及图）→ 打包

想换模型但输出格式/类别/列含义和旧模型不一致
    → 改 param.json（model_type、output_infos、anchors、class_names）
    → 必要时写新 Filler（流程 C）→ 确认 pplcore-std 镜像里有这个注册名

想加一个新的业务筛选条件（现有过滤器做不到）
    → 写 FilterBase（流程 B）→ 编译进插件 → 接进报警 JSON → 打包

想加一个新处理阶段（独立输入输出/并发/资源生命周期）
    → 写自定义节点（`#[derive(Node)]` + `exec`）→ 在 graph.py 里接线

模型/库版本、打包内容变化
    → 改 project.toml / repacker.toml → repacker → make pack-<平台>
```

## 9. 常用命令速查

```bash
# 初始化环境（一次性）
make init-once          # apt 安装 patchelf、配置私有 registry 等
make init-python        # venv + 依赖
make init-repacker      # 按 repacker.toml 下载 libs + models

# 打包（server: t4/a2/atlas；embedded: mc40）
make pack-t4            # = SPEC=specs/<版本>/t4 pack-server
make pack-mc40          # embedded

# 测试
make test-t4            # pplinf 集成评测
make test-mc40
cargo test              # Rust 单测（过滤器/解析器）

# 只生成/检查图
python3 -m "pplpack.scripts.compile_graph" -p specs/<版本>/<平台>/project.toml

# 本地快速调试
make SPEC=specs/<版本>/t4 debug-server
python3 app/server.py --toml ppls/<版本>/t4/<图>.toml --port 8424 --glider ...
glider-interface streams -c <配置.toml>
```

> 具体命令以你所在仓库的 `Makefile` 和目标平台为准；先读一遍 `Makefile` 再执行。

## 10. 自测

1. 三种配置平面分别是哪三层？给"新增一个报警事件"排一下修改/重新生成/打包的顺序。
2. 为什么新写的过滤器要加到 `src/filters/mod.rs`？不加会出现什么报错？
3. `Filler` 的 `model_type` 和 `register!` 里的结构体名是什么关系？如果模型目录是从别的仓库拷来的，最容易忘改什么？
4. 测试"改了没生效"，按产物链说出至少三个可能没重新做过的步骤。
5. `frame` 级事件没有目标框，除了 `output_type: "frame"` 还要做什么？

<details><summary>参考答案</summary>

1. 构建时（project.toml/repacker.toml）、图生成时（graph.py → 生成 TOML）、运行时（param.json、报警 JSON、布控规则）。顺序：改 param.json/报警 JSON → 必要时写 Rust 过滤器 → 重新生成图 → 打包镜像/包 → 更新测试 YAML 的镜像 tag → 跑测试。
2. 不加 `pub mod` 文件不会被编译，`register_filter_v2!` 的 `inventory` 提交项就不存在，运行时 `make_filter` 找不到 `process_name`（not in registry）。
3. 必须逐字一致：`register!` 用 `stringify!(StructName)` 做键，`param.json` 的 `model_type` 按这个字符串查。拷贝模型目录时最容易忘记改 `model_type`（或忘了在代码里注册同名结构体）。
4. 例如：图没有重新生成（生成 TOML 还是旧的）、包/镜像没有重新打、测试 YAML 镜像 tag 没更新（甚至 `param.json` 改了但图里 `model_params` 已展开导致节点仍用旧参数）。
5. 需要过滤器在条件成立时给对应 ROI 设置 `internal_info.alarm_flag[roi_id] = true`；否则 `candidates.is_empty()` 且 `alarm_flag` 为假时 postprocess 会跳过。

</details>
