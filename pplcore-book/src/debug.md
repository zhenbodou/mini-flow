# 能看见框，为什么还是没有报警

可以用[漏报练习](workshop.md)的表格记录每一步证据，最后再算一次精确率和召回率。

> **🎯 本章目标**  
> 算法仓最烦人的问题不是报错，而是"一切看起来正常却没有结果"。读完这一章你要能：  
> 1. 用一张最小记录表定位是哪一站出问题；  
> 2. 分清三类诊断手段（张量 debug、存图 dump、describe）各自看什么；  
> 3. 正确理解监控表上的耗时；  
> 4. 知道运行时失败该看哪个日志、怎么找第一个因果错误。

## 1. 先建立一条最小记录

排障时用**一个流、一个帧、一个目标、一条规则**做最小记录。下面是一张可直接抄用的表。先找出"上一站还对、下一站开始不对"的边界。

| 环节 | 记录什么 | 发现不对时先查 |
|---|---|---|
| 图 | pipeline、图名、节点名、`ty`、实际加载路径 | 有没有走到预期图片或视频分支 |
| 收信 | `from_addr`、`partial_id`、`frame_id`、`pts`、`skipped` | 是否跳帧，是否拿错流 |
| 选目标 | 原类别、`item_id`、`filtered_nodes` | `IMAGE` 或属性模型的输入类别 |
| 预处理 | 原图尺寸、矩形、`mat`、颜色、输出尺寸 | 裁剪、坐标方向和布局 |
| 组批 | 分组、样本数、档位、`batch_index` | 是否把 padding 当作真人 |
| 解码 | 输出名字、shape、列号、分数、保留框 | 锚点、数值域和 NMS |
| 跟踪 | `item_id`、`track_id`、状态、结束 ID | 类别过滤与轨迹断裂 |
| 报警 | event、ROI、有效规则、每道过滤的真假 | 找第一道拒绝的处理器 |
| 输出 | item/frame、报警字段、编码结果 | postprocess 和业务输出条件 |

> **💡 排障原则：** 先证明"上一站是对的"，再找"这一站哪里变了"。不要一上来就怀疑模型或去改阈值。

## 2. 三类诊断手段不要混用

### 2.1 原始推理张量 debug（最底层）

<details class="source"><summary>读源码 · 原始推理 debug 开关</summary>

**S · pplcore-std 0.6.65**　`src/nodes/mod.rs` 第 41～49 行

```rust,ignore
pub fn debug_inference(name: &str, args: &Args) -> bool {
    match args.get("debug_mode") {
        Some(val) => val.as_bool().unwrap(),
        None => match std::env::var("PPLCORE_STD_INFERENCE_DEBUG") {
            Ok(var) => var.contains(name) || var == "all",
            _ => false,
        },
    }
}
```

</details>

- 配置里显式写 `debug_mode = true/false` 时优先读它；
- 没写时看环境变量 `PPLCORE_STD_INFERENCE_DEBUG`：包含节点名或者等于 `all` 就开启；
- 开启后，模型执行前后可能把输入/输出张量存成 `.npy` 到输出目录（`ALGO_OUTPUT_PATH` 默认 `output`）；
- 还有旧开关 `PPLCORE_STD_INFERENCE_DUMP_IMAGE` 等，看具体构建特性。

### 2.2 推理图片转储（最直观）：看模型到底收到了什么图、画出了什么框

这是 0.6.65 里的一套"存图旁路"，依据仓库 README 与 `src/utils/inference_dump.rs`：

```bash
# 只配置这一个变量就能开启；不配置/空白时严格关闭（不复制、不建目录）
export PPLCORE_STD_DUMP_MODELS='detector,classifier,pf'
export PPLCORE_STD_DUMP_DIR='/tmp/pplcore-reading'
export PPLCORE_STD_DUMP_MAX_SAMPLES=0       # 0 = 不限制
export PPLCORE_STD_DUMP_EVERY_N=1            # 每 N 个推理 batch 存一批
export PPLCORE_STD_DUMP_TOPK=3
export PPLCORE_STD_DUMP_JPEG_QUALITY=90
```

**选择器 `PPLCORE_STD_DUMP_MODELS` 支持：**

| 选择器 | 含义 |
|---|---|
| `all` | 全部 |
| `detector` / `classifier` / `classification` / `regressor` / `pf` | 快捷族/名称匹配（`pf` 匹配名称含 PF 的节点） |
| `family:<detector\|classifier\|regressor\|keypoints\|ocr\|segmentation>` | 按模型族 |
| `type:<model_type>` | 按 `model_type` |
| `node:<节点名>` | 按精确节点名（比如 `node:person-pf_attr_sync_inf`） |

多个选择器是 **OR** 关系，用英文逗号分隔。**只有 `PPLCORE_STD_DUMP_MODELS` 能开启此功能**；未设置或空白时严格关闭。输出根目录默认 `${ALGO_OUTPUT_PATH:-output}/inference_images`。

**每个被选中的真实样本会有一个目录**，里面有：

| 文件 | 内容 |
|---|---|
| `preprocessed.jpg` | 从真正送入模型的 batch Tensor 按 `batch_index` 和物理 stride 提取并转成可视图的图（NCHW/NHWC、BGR/RGB 已处理） |
| `result.jpg` | 画了类别、框、检测分数（关键点模型用原图 `Image.mat` 映射回来） |
| `result.json` | 结果数据；关键点模型有完整标签、原图坐标、分数（`coordinate_space: original_frame`） |
| `manifest.json` | 元数据/样本归属 |

**采样规则很重要：**

- 以**完整推理 batch** 为单位采样；`EVERY_N=100` 表示每 100 个推理 batch 完整保存一批，**不是每 100 个人保存一个**；
- 一批命中时保存批内全部真实图片；剩余 `MAX_SAMPLES` 额度放不下整批时**整批跳过**，不会出现"一张多人图片只保存第一个人的情况"；
- 固定 batch Session 多出的 padding 槽位不会保存；真实下标不重复保存；
- 同时支持 `UInt8` 和 `Float32` 输入：Float32 只在命中节点且当前完整 batch 被采样时才做主机复制和 0～255 安全转换，未配置时不做额外转换。

> **⚠️ 为什么 model dump 很有用：** 它能回答"模型实际看到的图对不对（裁剪/颜色/填充）"和"Filler 回填后的框对不对"。如果 `preprocessed.jpg` 就歪了/黑了，问题在前处理；如果 `preprocessed.jpg` 正常而 `result.jpg` 框错，问题在解码/坐标；如果这里都正常但报警没有，问题在报警过滤链。

### 2.3 describe：看每道过滤器放行还是拒绝

<details class="source"><summary>读源码 · 过滤器判定历史</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 63～71 行

```rust,ignore
pub fn describe_filter(
    name: String,
    item_id: usize,
    result: bool,
    internal_info: &mut AlarmIntermediateInfo,
) {
    let status = internal_info.item_filter_status.entry(item_id).or_default();
    status.push((name, result));
}
```

</details>

两个不同的 describe 开关：

- `PPLCORE_STD_DESCRIBE`：标准库里的模型/图像/跟踪/检测描述（如 `add_detector_info`、`add_tracker_info`）；
- `PPLCORE_RS_DESCRIBE`：`pplcore-rs` 报警过滤器描述；它**依赖过滤器自己真正调用 `describe_filter`**。

> **⚠️ 大坑：** 没有 describe 记录**不一定表示通过**，也可能压根没调用。`general_alarm` 找第一个 false；如果该目标的 `item_filter_status` 是空列表，最后可能显示 `Passed`。必须结合候选数量、是否开启 describe、最终写入位置一起判断。

### 2.4 三种手段怎么选

| 你想回答的问题 | 优先用 |
|---|---|
| 模型输入/输出的原始数字对不对？ | `debug_mode` / `.npy` |
| 模型看到的图和画出的框/属性对不对？ | `PPLCORE_STD_DUMP_MODELS` 存图 |
| 候选被哪道报警过滤器删了？ | `PPLCORE_RS_DESCRIBE`（前提过滤器写了 describe） |
| 模型节点是否执行、耗时在哪？ | MONITOR 监控表（见下） |

## 3. 监控表上的耗时怎么读

<details class="source"><summary>读源码 · StageTimer 的成功标记和释放</summary>

**S · pplcore-std 0.6.65**　`src/nodes/monitor.rs` 第 224～261 行

```rust,ignore
impl StageTimer {
    fn new(profiler: Arc<Profiler>, stage: MonitorStage, batch_size: usize) -> Self {
        let active = !profiler.is_dummy();
        Self {
            profiler,
            stage,
            batch_size,
            start: Instant::now(),
            active,
            success: false,
        }
    }

    pub fn finish_success(mut self) {
        self.success = true;
        self.record();
    }

    fn record(&mut self) {
        if !self.active {
            return;
        }

        let duration_us = Instant::now().duration_since(self.start).as_micros() as u64;
        self.profiler
            .record_stage_duration(self.stage, self.batch_size, duration_us, self.success);
        self.active = false;
    }
}
```

</details>

<details class="source"><summary>读源码 · 三种分段计时</summary>

**S · pplcore-std 0.6.65**　`src/nodes/monitor.rs` 第 318～328 行

```rust,ignore
pub fn profile_model_img_proc(self: &Arc<Self>, batch_size: usize) -> StageTimer {
    StageTimer::new(self.clone(), MonitorStage::ImageProcess, batch_size)
}

pub fn profile_model_exec(self: &Arc<Self>, batch_size: usize) -> StageTimer {
    StageTimer::new(self.clone(), MonitorStage::ModelExec, batch_size)
}

pub fn profile_model_post(self: &Arc<Self>, batch_size: usize) -> StageTimer {
    StageTimer::new(self.clone(), MonitorStage::ModelPost, batch_size)
}
```

</details>

三个分段：

- **ImageProcess**：前处理（裁剪/缩放等）耗时；
- **ModelExec**：模型执行（含 `to_tensor`、绑定、设备执行、输出读取）；
- **ModelPost**：后处理（`Filler::fill`）耗时。

注意：

- 端到端延迟还包括**等批、队列等待、上游解码、规则处理、输出编码**。假设模型执行 12ms、预处理 3ms、后处理 4ms，但第一张图等同批样本用了 100ms，它的延迟不能只用前三项解释。
- 监控显示的是**生成的运行时节点名**（例如 `sundry_det_sync_inf`），不是模型目录名或卡片名。
- 打开大量图片转储会增加复制、编码、磁盘 IO 开销——**排错和性能基准测试要分开做**。
- 不要用"总吞吐 ÷ 节点实例数"推断每个实例分到相同任务。

**盯住监控数字的分母。** 假设一次模型调用用时 16 毫秒，处理了 8 个有效样本。平均摊到每个样本是 2 毫秒，但同一批里第一个人也要等整次调用完成。若它还等了 40 毫秒凑批，到这里已经约 56 毫秒。不要把平均摊销时间写成用户等待时间。

在本机 0.6.69 的 `src/nodes/encode.rs` 里，视频路径且监控开启时会取得共享的 EncodeMonitor。计时围住 worker.encode，先把同一帧中被计时的调用累加，再调用 record_frame。假设一帧两张图片各用 3、5 毫秒，下一帧只有一张用 4 毫秒，这两次帧记录是 8 和 4，平均每帧 6 毫秒，不是三张图片平均的 4 毫秒。多个实例还可共享统计。看到 encode_count 时不要直接当作某一路的图片总数，更不能当成事件条数。

## 4. "能看见框，为什么还是没有报警"——逐站排查

按 [case.md](case.md) 的十二站顺序检查：

```text
1. 框真的生成了吗？
   → 模型是否执行（class_names 是否选到目标、skipped、动态规则）
   → 输出列号/映射是否对（存图 result.json 对比）
   → 分数是否过 score_thresh、NMS 是否保留
2. 框在 frame.items 里吗？
   → 查 items 里有没有这个 category 的 item
3. 报警节点能看见它吗？
   → filtered_nodes 是否包含了报警节点地址（跟踪器过滤 / 其他节点屏蔽）
   → 动态规则是否匹配当前事件、schema_version 对应事件名是否存在
4. 第一道拒绝它的是谁？
   → 类别表达式 / 大小 / 分数 / ROI / mask / 持续 / 冷却 / 合并 / 去重
   → 开 PPLCORE_RS_DESCRIBE 看 FilterInfo.filter_name
5. 冷却/时间是不是在"等"？
   → 第一次出现窗口没满；刚报过还在冷却期
6. 结果写出来了吗？
   → postprocess 是 item 还是 frame？有没有写 alarm 字段？
   → Encode 是否满足 has_alarm 条件？
7. 界面/协议层是否丢掉了？
   → 输出协议版本、ToAlgoResultV2、服务传输
```

## 5. 运行时/pplinf 失败的排查

### 5.1 去读真正的日志

```bash
# 找最新日志（按修改时间倒序）
find dist/test -type f -name '*.log' -printf '%T@ %p\n' | sort -nr | head

# 在 runner 和 server 日志里找第一个因果错误
rg -n -i -C 8 'panicked|caused by|error|failed|not found|missing field|abort' dist/test -g '*.log'
```

日志布局（以某个任务 `mask_test` 为例）：

| 路径 | 是什么 |
|---|---|
| `dist/test/<plat>/inf/<task>/pplinf_logs/0.server_log.log` | **服务端/算法日志，先看这个**，真正的 panic/反序列化错误在这里 |
| `dist/test/<plat>/inf/<task>/pplinf_logs/0.log` | runner 日志（启动、传输） |
| `dist/test/<plat>/inf/{runner_logs,screen_logs}/*.log` | rjob2 runner 与捕获的 stdout |
| `.../pplinf_logs/0_data.npy`, `0_<tensor>.npy` | 转储的模型输入/输出张量（后处理 bug 的金矿） |
| `.../report.html`, `report.md`, `result.json` | 评测结果与统计 |

**把这些当后果而不是根因：** `server run failed`、`transport error` / `broken pipe`、Glider 客户端 `unwrap()` panic、退出码 `134`——真正的错误在 `0.server_log.log` 里紧挨着这些包装信息的前面。

### 5.2 常见症状对照

| 症状 | 可能层 | 先查什么 |
|---|---|---|
| `pplinf: command not found` | 本地环境 | 激活正确的 venv / 用显式路径 |
| `libmpp.so not found` / `dynamic library [mpp] is not found` | 镜像库发现 | `.so` 有没有进镜像；`MPP_LIB_PATH` / `LD_LIBRARY_PATH`；生成的 Dockerfile `envs` |
| 加载模型时 `missing field ...` | 生成图 ↔ 模型契约 | `param.json` → 生成 TOML 的 `model_params` → Rust 反序列化结构体 → 能跑的同类图 |
| 模型能打开，后处理失败 | 后处理契约 | `model_type` 注册名、输出映射、anchor、类别名、绑定关系；确认 Filler 真的注册了 |
| 服务能启动，第一个请求才挂 | 延迟初始化 | 模型/图常延迟到第一次 `Analyze` 请求才构建，读那个时刻的日志 |
| 服务绿了但 0 报警 | 算法结果，不是启动失败 | 分别检查检测数、阈值、ROI、分类分数、过滤器链 |
| 改了代码/配置但"没效果" | 产物链没走完 | 图没重新生成？镜像没重打？**`tests/pplinf.<plat>.yaml` 的镜像 tag 还是旧的？** |

> **⚠️ 最贵的坑：** 测试 YAML 里还写着旧镜像 tag。`image_pull_policy: Always` 也没用——旧 tag 是不可变的旧镜像。改完源文件必须重新生成图、重新打包，然后把测试 YAML 指到**新的 tag**。

### 5.3 成功标准

1. 跑图生成器，确认生成 TOML 里的关键字段（`model_type`、`model_path`、阈值、`alert_kind`、`bind_relations`）；
2. 解析改过的 JSON/YAML/TOML 源文件（模板占位符不干扰时）；
3. 重新打包/推送镜像，记下完整 tag；
4. 更新 `tests/pplinf.<plat>.yaml` 到新 tag；
5. 重跑用户的**原命令**；
6. 要求**退出码 0 且推理完成**——服务启动不等于服务处理完；
7. 分开报告 frame / processed / detected / alert 数量；**0 报警是算法结论，不是启动失败**。

## 6. 示例：一次存图调试

```bash
export PPLCORE_STD_DUMP_MODELS='node:sundry_det_sync_inf'
export PPLCORE_STD_DUMP_DIR='/tmp/pplcore-reading'
export PPLCORE_STD_DUMP_EVERY_N=1
export PPLCORE_STD_DUMP_MAX_SAMPLES=16
```

只设置环境变量不会自动启动程序；用它跑一次测试/服务（确保实际二进制构建带 `image_rs` 能力，节点名精确匹配）。

然后按顺序看一个样本目录：

1. `preprocessed.jpg`：模型真实收到的图——尺寸、颜色、补边、内容是否正确？
2. `result.jpg`：画出的框/分数——位置有没有偏、类别有没有错？
3. `result.json`：框和类别的数值——和打分阈值、ROI 能否对上？
4. `manifest.json`：样本归属（帧号、下标、时间）——是不是这一帧、这一个目标？

空目录时依次查：编译特性、进程环境、运行控制、选择器、是否真有推理、采样额度、目录权限——**不要一开始就改模型**。

## 7. 自测

1. 三种诊断手段分别回答什么问题？`describe` 显示 `Passed` 能说明什么、不能说明什么？
2. 为什么监控表上"模型执行 12ms"不能代表端到端延迟？
3. 服务 `make test` 失败时，先看 `0.log` 还是 `0.server_log.log`？`server run failed` 是根因吗？
4. 改了 `param.json` 重新跑了测试还是旧结果，按产物链至少列出三个要检查的点。

<details><summary>参考答案</summary>

1. 原始张量 debug 看模型输入/输出数字；存图 dump 看模型实际看到的图与画出的结果；describe 看过滤器放行/拒绝记录。`Passed` 只表示在已记录的过滤器状态里没找到 false，不能证明每个过滤器都执行过或调用了 describe。
2. 端到端还包含等批、队列等待、上游解码、规则处理、输出编码等；监控只计 ImageProcess/ModelExec/ModelPost 分段。
3. 先看 `0.server_log.log`（算法/服务端真实错误）；`server run failed` 往往是后果，要往前找第一个因果错误。
4. 例如：图没重新生成（`param.json` 被展开进 TOML 后节点不读磁盘文件）、镜像/包没重新构建、测试 YAML 还指着旧镜像 tag。

</details>
