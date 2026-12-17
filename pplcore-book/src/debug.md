# 能看见框，为什么还是没有报警

排障时用一个流、一个帧、一个目标、一条规则做最小记录。下面是一张可直接抄用的表。先找出上一站还对、下一站开始不对的边界。

| 环节 | 记录什么 | 发现不对时先查 |
|---|---|---|
| 图 | pipeline、图名、节点名、ty、实际加载路径 | 有没有走到预期图片或视频分支 |
| 收信 | from_addr、partial_id、frame_id、pts、skipped | 是否跳帧，是否拿错流 |
| 选目标 | 原类别、item_id、filtered_nodes | IMAGE 或属性模型的输入类别 |
| 预处理 | 原图尺寸、矩形、mat、颜色、输出尺寸 | 裁剪、坐标方向和布局 |
| 组批 | 分组、样本数、档位、batch_index | 是否把 padding 当作真人 |
| 解码 | 输出名字、shape、列号、分数、保留框 | 锚点、数值域和 NMS |
| 跟踪 | item_id、track_id、状态、结束 ID | 类别过滤与轨迹断裂 |
| 报警 | event、ROI、有效规则、每道过滤的真假 | 找第一道拒绝的处理器 |
| 输出 | item/frame、报警字段、编码结果 | postprocess 和业务输出条件 |

## 三类诊断手段不要混用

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

<details class="source"><summary>读源码 · 环境配置入口</summary>

**S · pplcore-std 0.6.65**　`src/utils/inference_dump.rs` 第 93～123 行

```rust,ignore
fn from_env() -> Result<Option<Self>> {
    // 只读取唯一正式开关；未配置它时任何旧变量都不能隐式开启 dump。
    let raw_selectors = std::env::var("PPLCORE_STD_DUMP_MODELS").ok();
    // 将可选环境变量解析为可选选择器；未配置或全空白都会严格返回 None。
    let Some(selectors) = parse_optional_selectors(raw_selectors.as_deref())? else {
        // 没有正式开关时不创建 Dumper，也不会同步设备 Tensor、创建目录或执行文件 IO。
        return Ok(None);
    };
    // 优先使用专用输出目录，避免必须依赖算法全局输出目录。
    let output_dir = std::env::var("PPLCORE_STD_DUMP_DIR")
        // 用户提供的字符串直接转换为 PathBuf，目录稍后按样本惰性创建。
        .map(PathBuf::from)
        // 未设置专用目录时回退到 ALGO_OUTPUT_PATH/inference_images。
        .unwrap_or_else(|_| {
            // ALGO_OUTPUT_PATH 也未设置时保持仓库原有的 output 默认目录约定。
            PathBuf::from(
                std::env::var("ALGO_OUTPUT_PATH").unwrap_or_else(|_| "output".to_owned()),
            )
            // 使用独立子目录，避免与旧 tensor debug 输出混在一起。
            .join("inference_images")
        });
    // run_id 可由测试任务显式指定，便于一次任务的所有节点聚合到同一目录。
    let run_id = std::env::var("PPLCORE_STD_DUMP_RUN_ID")
        // 未设置变量属于正常情况，因此转换成 Option。
        .ok()
        // 空字符串没有区分运行的意义，按未设置处理。
        .filter(|value| !value.trim().is_empty())
        // 清洗用户输入，阻止斜杠和 `..` 改变目录层级。
        .map(|value| sanitize_component(&value))
        // 没有用户值时用时间戳和 pid 生成进程内稳定的默认值。
        .unwrap_or_else(default_run_id);
```

</details>

<details class="source"><summary>读源码 · 运行期间的控制与批次前刷新</summary>

**S · pplcore-std 0.6.65**　`src/utils/inference_dump.rs` 第 4607～4645 行

```rust,ignore
/// Web control is separate from the legacy env dumper. Reconfiguration only happens
/// before a batch, so all preprocessing and results keep the same immutable config.
pub struct RuntimeDumpControl {
    handle: glider_monitor::inference_dump::ModelHandle,
    revision: u64,
}

impl RuntimeDumpControl {
    /// Registration checks MONITOR_OPEN before allocating an ID or accessing controller state.
    pub fn new(node_name: &str, model_type: &str) -> Option<Self> {
        let handle = glider_monitor::inference_dump::ModelHandle::register(
            "pplcore-std",
            node_name,
            model_type,
        )?;
        Some(Self {
            handle,
            revision: 0,
        })
    }

    pub fn refresh(&mut self, dumper: &mut Option<InferenceDumper>) {
        let handle = &self.handle;
        let Some(snapshot) = handle.changed(&mut self.revision) else {
            return;
        };
        if !snapshot.enabled
            || !snapshot
                .settings
                .selected_models
                .iter()
                .any(|id| id == handle.id())
        {
            *dumper = None;
            return;
        }
        let settings = snapshot.settings;
        *dumper = Some(InferenceDumper {
            config: Arc::new(DumpConfig {
```

</details>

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


1. `debug_mode` 与 PPLCORE_STD_INFERENCE_DEBUG 涉及原有张量调试。配置中显式提供 debug_mode 时优先读取它。
2. 标准库 0.6.65 的模型图像转储需要相应 image_rs 构建能力。环境选择器路径可指定模型族、类型或节点，源码还包含基于监控的 RuntimeDumpControl。后者在支持注册且设置变化等条件下能在批次前刷新配置。只看 README 的环境示例不足以排除其他路径。
3. 模型、跟踪的 `PPLCORE_STD_DESCRIBE` 和公共报警库的 `PPLCORE_RS_DESCRIBE` 关注的环节不同。后者还依赖具体过滤器实际调用 describe_filter。没有描述记录未必表示通过，也可能压根没调用。

在确认实际二进制支持相应功能后，可在准备启动的调试进程环境中采用小样本配置。以下命令只设置变量，不会自动启动程序：

```bash
export PPLCORE_STD_DUMP_MODELS='node:sundry_det_sync_inf'
export PPLCORE_STD_DUMP_DIR='/tmp/pplcore-reading'
export PPLCORE_STD_DUMP_EVERY_N=1
export PPLCORE_STD_DUMP_MAX_SAMPLES=16
```

使用获准的测试图片和独立目录。检查真正的节点名是否匹配，尤其是包装前缀。一个真实样本的目录中重点看 preprocessed.jpg、result.jpg、result.json 和 manifest.json。先看模型真正收到的图，再看回填后的框与属性，最后核对样本归属。读取图片的坐标系和 JSON 的原图坐标可能不同。

采样以完整批次为单位。若剩余额度只有 2，而下一批有 4 个真实人，整批可能不保存。空目录时依次检查编译特性、进程环境、运行控制、选择器、是否有真实推理、采样额度、目录权限；不要一开始就改模型。

## 监控表上的耗时怎样读

<details class="source"><summary>读源码 · StageTimer 的成功标记和释放</summary>

**S · pplcore-std 0.6.65**　`src/nodes/monitor.rs` 第 224～261 行

```rust,ignore
    success: bool,
}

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

impl Drop for StageTimer {
    fn drop(&mut self) {
        self.record();
    }
}
```

</details>

<details class="source"><summary>读源码 · 按存活状态收集快照</summary>

**S · pplcore-std 0.6.65**　`src/nodes/monitor.rs` 第 263～284 行

```rust,ignore
fn shared() -> &'static Mutex<HashMap<String, SharedMonitorInfo>> {
    MONITOR_MODEL_BASE_EXEC_INFO.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn snapshots() -> Vec<MonitorModelBaseExecInfo> {
    let entries = {
        let mut guard = lock(shared());
        guard.retain(|_, entry| entry.owner_count() > 0);
        guard.values().cloned().collect::<Vec<_>>()
    };

    let mut responses = entries
        .iter()
        .map(|entry| entry.snapshot())
        .collect::<Vec<_>>();
    responses.sort_by(|left, right| {
        left.model_base_info
            .model_name
            .cmp(&right.model_base_info.model_name)
    });
    responses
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


预处理、模型执行、后处理分别计时。端到端还可能包含等批、队列等待、上游解码、规则处理与输出。假设模型执行 12 ms、预处理 3 ms、后处理 4 ms，但第一张图等同批样本用了 100 ms，它的延迟不可能仅靠前三项解释。也不要用总吞吐除以节点实例数就推断每个实例平均分到同样的任务。

观察模型行数时，先看 monitor.rs 的共享条目、owner 计数、快照和 monitor_handler.rs 如何返回信息。一行名字与一个节点实例不保证一一对应。打开大量转储后会增加复制、编码和磁盘开销，应将排错和基准测试分开。
