# Model 与 ModelSession 如何分工

把 SyncInference 的一行 `self.model.exec(&batch).await?` 放大。它包含选会话、准备实际输入、调用后端、收集输出、回填结果等多项工作。想看耗时或定位错误，要先找准是哪一段。

## 初始化阶段，先把可用的模型列出来

<details class="source"><summary>读源码 · 单路径与多档位路径</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 46～84 行

```rust,ignore
struct ModelPath {
    path: PathBuf,
    batch_size: usize,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ModelPathCompat {
    Single(PathBuf),
    Multi(Vec<ModelPath>),
}

impl ModelPathCompat {
    fn norm(self, batch_size: usize) -> Vec<ModelPath> {
        match self {
            Self::Multi(list) => {
                for path in &list {
                    assert!(path.batch_size <= batch_size, "the `batch_size` in `params.json` must be less than the `batch_size` in the node params");
                }
                list
            }
            Self::Single(path) => vec![ModelPath { path, batch_size }],
        }
    }
}

#[derive(Deserialize)]
struct Params {
    model_framework: String,
    model_path: ModelPathCompat,
    #[serde(default)]
    batch_size: usize,
    device: String,
    model_type: String,
    name: String,
    debug_mode: bool,
    #[serde(flatten)]
    others: Arg,
}
```

</details>

<details class="source"><summary>读源码 · ModelKey、文件与执行会话</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 410～447 行

```rust,ignore
struct ModelKey {
    model_framework: String,
    model_path: PathBuf,
    device: String,
}

struct ModelFile {
    file: mpp::Model,
    #[allow(dead_code)]
    bytes: Vec<u8>,
}

impl ModelFile {
    fn new(params: ModelKey) -> mpp::Result<Self> {
        let comp_node = mpp::ComputeNode::load(&params.device)?;
        let bytes = read_to_bytes(params.model_path).unwrap();
        let file = mpp::Model::load_from_bytes(comp_node, &bytes, &params.model_framework)?;
        Ok(Self { file, bytes })
    }
}

try_memoize!(ModelFile, ModelKey, mpp::Error);

struct ModelSession {
    name: String,
    session: mpp::Session<'static>,
    // borrow_input 模式必须拿着 config 对象才不会把做 cv 的那块内存释放掉
    config: Option<mpp::SessionConfig<'static, 'static>>,
    data: (usize, DataCache),
    idx: Option<(usize, mpp::Tensor<i32>)>,
    padding: bool,
    max_batch_size: usize,
    model: Arc<ModelFile>, // final destruction
    debug_mode: bool,
    borrow_input: bool,
    exec_num: usize,
    axes_order: AxesOrder,
    debug_save_idx: usize,
```

</details>

<details class="source"><summary>读源码 · 能否借输入内存</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 492～521 行

```rust,ignore
if borrow_input {
    let inputs = model.file.count_inputs();

    match inputs == 1 {
        false => {
            // 多输入不支持 borrow_input
            borrow_input = false;
        }
        true => {
            let dtype = session.input_dtype(0);
            let shape = session.input_shape(0);
            // f32 or NCHW
            if dtype != mpp::DTypeRef::uint8().into() || (shape.len() == 4 && shape[3] > 4)
            {
                borrow_input = false;
            }
        }
    }
    if borrow_input {
        session.alloc_input(0, true);
    }
}

let outputs_n = model.file.count_outputs();
for i in 0..outputs_n {
    session.alloc_output(i, true);
}

for i in 0..model.file.count_inputs() {
    debug!(
```

</details>


ModelPathCompat 接受一条路径或一组带 batch_size 的路径。单路径会配上节点的批量大小。多路径逐个检查所写档位不超过节点 batch_size。然后以框架、模型路径和设备组织 ModelKey，创建会话，存入按批量大小排序的 BTreeMap。

Model 负责统筹多档 Session，ModelSession 负责具体一次调用的输入配置、底层执行和输出资源。Model 从最小档会话取输出名字和布局信息，交给一份公共 Filler。因此多档模型要逐档核验类别顺序、输出名、布局和含义。只检查「每个文件能打开」还不够。

例如询问 borrow_input 时，当前代码会拒绝多输入；只有一个输入也要看 dtype，非 UInt8 或四维且 shape[3] 大于 4 会被关闭。这里是该版本的具体判断，勿把它当成对所有 Tensor 的通用布局识别算法。

## 执行阶段，分别数三个 batch

<details class="source"><summary>读源码 · 怎样从字节数得到选择依据</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 217～230 行

```rust,ignore
pub async fn exec(&mut self, datas: &BatchInput<'_>) -> Result<usize> {
    #[cfg(feature = "image_rs")]
    if let Some(control) = self.runtime_dump_control.as_mut() {
        control.refresh(&mut self.inference_dumper);
    }
    let batch_size = datas.nbytes() / self.input_size();
    if batch_size == 0 {
        warn!(
            "data size({}) less then model input size({}), skipped",
            datas.nbytes(),
            self.input_size()
        );
        return Ok(0);
    }
```

</details>

<details class="source"><summary>读源码 · 按档位选择、统计实际图数、读取输出</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 249～289 行

```rust,ignore
let (batch_size, session) = self.sessions.range_mut(batch_size..).next().unwrap();

// 把新增旁路状态临时安装到选中的 batch Session；原推理调用语句保持不变。
#[cfg(feature = "image_rs")]
if self.inference_dumper.is_some() {
    #[cfg(feature = "image_rs")]
    session.install_inference_dump(pending_inference_dump);
}

//monitor新增：推理阶段计时
let monitor_timer = if let Some(ref monitor_profiler) = self.monitor_profiler {
    Some(monitor_profiler.profile_model_exec(*batch_size))
} else {
    None
};

//monitor新增
let real_batch = if monitor_actived() {
    let mut real_batch = 0;
    for xx in datas.data() {
        real_batch += xx.0.len();
    }
    Some(real_batch)
} else {
    None
};

let result = session.exec(datas).await?;

//monitor新增
if let Some(monitor_timer) = monitor_timer {
    monitor_timer.finish_success();
}

let mut result_list = vec![];
for (i, (key, shadow)) in self.outputs.iter_mut().enumerate() {
    let buf = result.borrow_output(i);
    let size = buf.shape()[0];
    let buf_view = shadow.with(buf);
    result_list.push((key.clone(), buf_view, size));
}
```

</details>

<details class="source"><summary>读源码 · 会话里的 padding 和输入 Tensor</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 625～653 行

```rust,ignore
async fn exec(&mut self, datas: &BatchInput<'_>) -> Result<mpp::SessionResult> {
    let batch_size = datas.nbytes() / self.input_size();

    let padding = self.padding;
    let batch_size = if padding {
        self.max_batch_size
    } else {
        batch_size
    };
    let mut config = match self.config.is_some() {
        // borrow_input
        true => self.config.take().unwrap(),
        // bind_input
        false => self.session.config(batch_size),
    };

    let image_mem = datas.to_tensor(&mut self.data.1, padding).await?;

    // 在原 DataCache 预处理完成后读取真实 image_mem；随后原代码仍会绑定并执行同一 Tensor。
    #[cfg(feature = "image_rs")]
    if let Some(pending) = self.inference_dump.as_mut() {
        // 保存全部真实 batch 样本，固定模型 batch 中额外的 padding 槽位不会落盘。
        pending.capture_tensor(&image_mem.view(), self.axes_order, datas.batch_num());
    }

    // println!("img mem shape: {:?}", image_mem.shape());
    if let Some((idx, tensor)) = self.idx.as_ref() {
        // 带 tensor_cache indexed_tensor 的都是 bind 模式
        // FIXME: wait for mpp to fix this type ambiguity
```

</details>

<details class="source"><summary>读源码 · 绑定输入与提交执行</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 692～709 行

```rust,ignore
profile_begin!(model_exec_timer, &format!("model_exec_timer_{}", self.name));

self.exec_num += 1;
info!("model {:?} exec start, times: {}", self.name, self.exec_num);

// 非 borrow_input 模式
if !self.borrow_input {
    config.bind_input(self.data.0, image_mem.view());
}

let config: mpp::SessionConfig<'static, 'static> = unsafe { std::mem::transmute(config) };
let result = flow_rs::rt::task::spawn_blocking(move || config.execute().wait()).await?;

if self.debug_mode {
    for i in 0..result.count_outputs() {
        let name = result.output_name(i);
        let tensor = result.borrow_output(i);
        dump_tensor_npy(
```

</details>


设可用键是 1、4、8。`range_mut(k..).next()` 找大于等于 k 的第一个键。纸上先假设每个样本输入大小一致，且没有把额外容量计入 nbytes。

| 选择依据 k | 实际选到的键 | 为什么 |
|---:|---:|---|
| 1 | 1 | 正好匹配 |
| 2 | 4 | 1 太小，4 是第一个够大的 |
| 4 | 4 | 包含左端点 |
| 5 | 8 | 4 不够 |
| 9 | 无 | 本处 next 后直接 unwrap，若走到这里会失败 |

多路径的检查保证每个档位不超节点上限，却不保证最大档位足够覆盖节点可能凑出的所有批次。注意这里还有三个相近的数：

1. **真实图片数**，把各分组的 images.len() 加起来。调试图、目标归属和样本统计要看这个数。
2. **Model 选档依据**，`datas.nbytes() / self.input_size()`。若传入固定 mem 且真实字节非零，BatchInput::new 可能改用整块 mem 的字节数。两张真实图装在八份容量里时，选择依据可能对应 8。
3. **会话实际配置**，padding 为真时使用会话 max_batch_size。Model::exec 最后返回的是选中会话的键。看到 8 不表示有八个真实目标。

`session.config` 或先前保留的配置用来准备执行。to_tensor 返回实际输入，接着执行绑定等步骤，底层 `config.execute().wait()` 被放入 spawn_blocking。外面可以 await 这份工作，具体设备执行完成仍然要等。源码里还有 unsafe 生命周期处理，理解调用顺序即可，不能脱离原有内存持有关系照抄。

## 返回后发生了什么

对每个输出，按序号 borrow_output，记录键、Shadow 包装的视图和首维大小。Shadow 让需要 Host 读数的逻辑能准备相应视图。然后调用 filler.fill，把输出列表和原先保存的图片分组一起交过去。

<details class="source"><summary>读源码 · 按需准备 Host 视图</summary>

**S · pplcore-std 0.6.65**　`src/models/model/shadow.rs` 第 46～83 行

```rust,ignore
    compatible: bool,
}

impl<'a> ShadowWith<'a> {
    pub fn to_host(&mut self) {
        if self.origin.size_in_bytes() != 0 && !self.compatible {
            if self
                .shadow
                .shadow
                .as_ref()
                .map(|shadow| shadow.size_in_bytes() < self.origin.size_in_bytes())
                .unwrap_or(true)
            {
                self.shadow.shadow = Some(
                    mpp::Tensor::builder()
                        .shape(&[self.origin.size_in_bytes()])
                        .memory_node(self.shadow.memory_node)
                        .dtype(self.origin.dtype())
                        .alloc(),
                );
            }
            let shadow = self.shadow.shadow.as_ref().unwrap();
            let (host, device) = unsafe { shadow.address() };
            let mut shadow_mut = unsafe {
                mpp::Tensor::builder()
                    .host_addr(host)
                    .device_addr(device)
                    .shape(&self.origin.shape())
                    .dtype(self.origin.dtype())
                    .memory_node(self.shadow.memory_node)
                    .from_raw_parts()
            };
            self.shadow
                .comp_node
                .memory_copy(&mut shadow_mut, &self.origin);
            self.origin = shadow_mut.into_view();
        }
    }
```

</details>

<details class="source"><summary>读源码 · 结果回填与调试旁路</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 292～330 行

```rust,ignore
let mut max_item_id: Option<usize> = None;
#[cfg(feature = "image_rs")]
if self.debug_mode && self.model_type.starts_with("Detector") {
    let frame = &*datas.data()[0].1.read().await;
    max_item_id = frame.items.keys().max().copied();
}

profile_begin!(
    model_postprocess_timer,
    &format!("model_postprocess_timer_{}", self.name)
);
self.post_time += 1;
info!(
    "model {:?} postprocess start, size: {}, times: {}",
    self.name,
    result_list.len(),
    self.post_time
);

//monitor新增：后处理阶段计时
let monitor_timer = if let Some(ref monitor_profiler) = self.monitor_profiler {
    if let Some(real_batch) = real_batch {
        Some(monitor_profiler.profile_model_post(real_batch))
    } else {
        None
    }
} else {
    None
};
self.filler.fill(result_list, datas.data()).await;

//monitor新增
if let Some(monitor_timer) = monitor_timer {
    monitor_timer.finish_success();
}
info!(
    "model {:?} postprocess end, times: {}",
    self.name, self.post_time
);
```

</details>


**检查题**：某次 Model::exec 返回 4，frame.items 只多了两个框，是否错了？无法据此判断。4 是档位，两个框是解码与筛选后的目标数。即使真实输入只有一张，也可能产生几十个框或零个框。
