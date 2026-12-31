# Model 与 ModelSession 如何分工

> **🎯 本章目标**  
> 把 `SyncInference` 里那一行 `self.model.exec(&batch).await?` 放大来看。读完你要能回答：  
> 1. `Model` 和 `ModelSession` 各自管什么？为什么要有两层？  
> 2. 一个模型目录里可以有多个不同 `batch_size` 的模型文件，执行时怎么选？  
> 3. 为什么经常听到"三个 batch 数"？`Model::exec` 返回的整数到底是什么？  
> 4. 输出是怎么从设备取回来交给 Filler 的？

## 1. 先打个比方

| 角色 | 现实类比 | 负责什么 |
|---|---|---|
| **Model** | 模型总管 / 前台 | 管理所有档位的会话、选一个来执行、持有唯一一份 Filler、对外提供 `exec` |
| **ModelSession** | 按批量规格分身的机器 | 真正持有 `mpp::Session`：准备输入张量、绑定输入、提交执行、拿输出 |
| **Filler** | 翻译员 | 把输出张量解释成框/属性/关键点，写回 `FrameResult` |

> **💡 一句话记住：**  
> **Model 决定"用哪个会话、结果交给谁翻译"；ModelSession 负责"这一次具体怎么把数学模型跑起来"。**

## 2. 初始化阶段：Model 怎么把会话建起来

### 2.1 路径可以是单条，也可以是多档位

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

`model_path` 可以写成：

- 一条路径（`Single`）：自动配成"节点 `batch_size` 对应这一个模型文件"；
- 一组 `{ path, batch_size }`（`Multi`）：比如同时准备 batch 1、4、8 三个模型文件。每个档位都会检查 `path.batch_size <= 节点配置的 batch_size`。

### 2.2 同一个模型文件只加载一次：`try_memoize!`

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
}
```

</details>

- `ModelKey` 是"加载哪个模型"的三元组：**(框架, 文件路径, 设备)**。
- `try_memoize!` 像一张缓存表：同一个 `ModelKey` 只真正读文件、`Load_from_bytes` 一次；多个节点/多个会话共用同一个 `ModelFile`。
- 读文件失败会用 `unwrap()` 直接 panic；框架不匹配则在 `load_from_bytes` 返回错误。

### 2.3 `ModelSession::new` 里做了什么

把 `ModelSession::new` 的要点列出来（示意，完整代码在 `src/models/model/mod.rs` 约 455～570 行）：

| 步骤 | 白话解释 |
|---|---|
| `ComputeNode::load(&key.device)` | 加载执行后端（设备） |
| `create_session_scoped(max_batch_size)` | 按最大批量创建模型会话 |
| 遍历模型输入 | 用 `shape.iter().product() == max_batch_size` 区分"索引 tensor 输入"（带 batch 个下标的输入）和真正的图像数据输入 |
| 猜 `axes_order` | 数据输入 shape 长度不是 batch 总数时，如果 `shape[1] < 5` 判为 NCHW，否则默认 NHWC（**这是启发式，要和模型实际布局核对**） |
| 检查 `borrow_input` | 多输入、非 UInt8、四维且 `shape[3] > 4` 都关闭借用（见 [tensor.md](tensor.md)） |
| 为每个输出分配空间 | `session.alloc_output(i, true)` |
| 建 `DataCache` | `cache_shape[0] = max_batch_size`；记录 dtype、shape、axes_order |
| `padding = true` | 这一版的 `ModelSession` 固定让会话按 `max_batch_size` 跑，真实样本不足的槽位是 padding |

### 2.4 所有档位共用同一份 Filler

<details class="source"><summary>读源码 · 从 ModelKey 到 FillerRegistry</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 113～156 行

```rust,ignore
let model_framework = params.model_framework;
let device = params.device;
for model_path in params.model_path.norm(params.batch_size) {
    let key = ModelKey {
        model_framework: model_framework.clone(),
        model_path: model_path.path,
        device: device.clone(),
    };
    debug!("try to create model session for key: {key:?}");
    let session = ModelSession::new(
        key,
        model_path.batch_size,
        params.debug_mode,
        params.name.to_owned(),
        borrow_input,
    )?;
    borrow_input = session.borrow_input;
    sessions.insert(model_path.batch_size, session);
}

let session = sessions.first_key_value().unwrap().1;
let output_names = session.output_names();

{
    let others = others.as_table_mut().unwrap();
    others.insert(
        "output_names".to_owned(),
        Arg::try_from(output_names.clone()).unwrap(),
    );
    others.insert(
        "axes_order".to_owned(),
        Arg::try_from(session.axes_order).unwrap(),
    );
    others.insert("model_type".into(), params.model_type.clone().into());
    others.insert("name".into(), params.name.clone().into());
    others.insert("device_name".into(), device.clone().into());
}

debug!(
    "try to create model filter for model_type: {}",
    params.model_type
);
let filler = FillerRegistry::get(&params.model_type, others)?;
```

</details>

注意两件事：

1. `sessions` 是 `BTreeMap<usize, ModelSession>`，键是 `batch_size`，所以天然按档位从小到大排好。
2. 创建完所有会话后，代码取**最小档位**那个会话的 `output_names`、`axes_order`（`first_key_value()`），连同 `model_type`、`name`、`device_name` 一起传给 `FillerRegistry::get`，**只创建一个 Filler 给所有会话共用**。

> **⚠️ 推论：** 如果你给了 batch 1、4、8 三个模型文件，它们必须输出名一致、输出顺序一致、含义一致、布局一致。只检查"每个文件都能打开"是不够的。

## 3. 执行阶段：一次 `Model::exec` 的全过程

### 3.1 先按数据量选会话

<details class="source"><summary>读源码 · 怎样从字节数得到选择依据</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 217～230 行

```rust,ignore
pub async fn exec(&mut self, datas: &BatchInput<'_>) -> Result<usize> {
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
if let Some(timer) = monitor_timer {
    timer.finish_success();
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

`Model::exec` 的关键逻辑：

1. **算选择依据**：`datas.nbytes() / self.input_size()`，记作 `k`。如果 `k == 0`，警告并直接返回 `Ok(0)`（不执行模型）。
2. **选会话**：`self.sessions.range_mut(k..).next().unwrap()` 找 **键 ≥ k 的第一个档位**。
   - 若可用档位是 `{1, 4, 8}`：

| 选择依据 k | 选到的键 | 为什么 |
|---:|---:|---|
| 1 | 1 | 正好匹配 |
| 2 | 4 | 1 太小，4 是第一个够大的 |
| 4 | 4 | 包含左端点 |
| 5 | 8 | 4 不够 |
| 9 | 无 | `next()` 为 `None`，`unwrap()` 会失败 |

3. **执行**：`session.exec(datas).await?` 内部完成真正的模型计算和输出读取。
4. **包装输出**：对每个输出 `i`，`result.borrow_output(i)` 取回 Tensor，记录首维大小 `size`（`buf.shape()[0]`），用 `shadow.with(buf)` 包成可安全读取的视图，存入 `result_list`。
5. 之后（下方源码）调用 `self.filler.fill(result_list, datas.data()).await`，后处理耗时也被单独计时。

> **⚠️ 小白避坑：** `range_mut(k..).next().unwrap()` 只保证"找第一个够大的档位"；如果实际选择的 `k` 超过最大档位，会直接 panic。多路径检查只保证每个 `path.batch_size <= 节点 batch_size`，并不保证最大档位能覆盖节点凑出的所有批次。

### 3.2 三个特别容易混的"batch 数"

| 名字 | 怎么算 | 用在哪里 |
|---|---|---|
| **真实图片数** | 各分组 `images.len()` 的和 | 调试存图、目标归属、业务样本统计 |
| **Model 选择依据 `k`** | `datas.nbytes() / self.input_size()` | 决定选哪个 `ModelSession` |
| **会话实际执行批量** | `padding` 为真时 = 会话 `max_batch_size` | 设备实际一次算多少槽位 |

举例：两张真实图片装在容量为 8 的固定输入内存里。`BatchInput::new` 会把 `nbytes` 改成整块 mem 的字节数（见 [tensor.md](tensor.md)），所以选择依据 `k` 可能对应 8；但真实图片只有 2。**`Model::exec` 最后返回的是选中的会话键（比如 8），不是检出了 8 个目标。**

### 3.3 `ModelSession::exec`：把张量送进设备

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
```

</details>

<details class="source"><summary>读源码 · 绑定输入与提交执行</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 692～709 行

```rust,ignore
self.exec_num += 1;
info!("model {:?} exec start, times: {}", self.name, self.exec_num);

// 非 borrow_input 模式
if !self.borrow_input {
    config.bind_input(self.data.0, image_mem.view());
}

let config: mpp::SessionConfig<'static, 'static> = unsafe { std::mem::transmute(config) };
let result = flow_rs::rt::task::spawn_blocking(move || config.execute().wait()).await?;
```

</details>

按顺序：

1. **计算本次会话批量**：`padding` 为真时用 `self.max_batch_size`（本版固定为真），否则用 `nbytes / input_size`。
2. **拿 SessionConfig**：
   - `borrow_input` 模式：之前 `borrow_input()` 调用时把 config 暂存在 `self.config` 里，这里 `take()` 拿出来（注释说明必须一直拿着 config，否则做 cv 的那块输入内存会被释放）。
   - 非 borrow 模式：新配置一个 `session.config(batch_size)`。
3. **`datas.to_tensor(&mut self.data.1, padding)`**：`DataCache::convert` 把图片整理成输入张量（快路径/复制路径见 [tensor.md](tensor.md)）。
4. **可选的索引张量**：如果模型有多输入（比如自带 batch 下标 tensor），把 `idx` 张量切到本次 `batch_size` 再绑定。
5. **调试模式**：可能把输入/输出存成 `.npy`（由 `debug_mode` 和环境变量共同决定）。
6. **绑定与执行**：
   - 非 `borrow_input` 时，把刚整理好的 `image_mem` 绑到模型的输入槽位 `self.data.0`；
   - `spawn_blocking(move || config.execute().wait())` 把阻塞的设备执行放到线程池里，`.await` 等待它完成；
   - 返回的 `SessionResult` 里可以按序号取输出。
7. **调试存输出**：`debug_mode` 时把输出逐张存 `.npy`。

### 模型算完了，CPU 就能读结果了吗？

假设 GPU 已经在显存里写好了类别分数。若下一步也在同一设备上计算，就有机会接着使用这份数据。如果下一步是主机端的 Rust 代码，它要能读到已经完成的结果。下面看到 `to_host`，先检查输出原本在哪里，再看它是否请求复制和何时同步。只从函数名推断每次都搬一整张原图会算错，当前要读的可能只是一张分数表。

## 4. 输出回来了：Shadow 与 Filler

<details class="source"><summary>读源码 · 按需准备 Host 视图</summary>

**S · pplcore-std 0.6.65**　`src/models/model/shadow.rs` 第 46～83 行

```rust,ignore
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
}
```

</details>

模型输出可能还在**设备内存**里，或者内存拓扑不兼容 CPU 直接读。`ShadowWith` 的做法是：

- 先记录原始输出视图 `origin`；
- 需要读时调用 `to_host()`：如果 `compatible` 为真（比如输出本来就在主机、连续可读），直接读；
- 否则准备一块主机 `shadow` 张量，用 `memory_copy` 拷过去，再把 `origin` 指向这份主机视图。

<details class="source"><summary>读源码 · 结果回填与调试旁路</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 292～404 行（摘要）

```rust,ignore
let mut max_item_id: Option<usize> = None;
#[cfg(feature = "image_rs")]
if self.debug_mode && self.model_type.starts_with("Detector") {
    let frame = &*datas.data()[0].1.read().await;
    max_item_id = frame.items.keys().max().copied();
}

// 后处理计时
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
```

</details>

最后调用 `self.filler.fill(result_list, datas.data()).await`。具体怎么把一行行数字分给正确的人，是下一章 [filler.md](filler.md) 的内容。

**对照上面的 to_host，手动走四遍。** 把 origin 理解成刚收到的输出，把 shadow 理解成必要时提供给主机的另一份存储。下面的尺寸都是示意字节数。

| 原输出 | 已兼容吗 | 旧的备用空间 | 这一段做什么 |
|---|---|---|---|
| 0 B | 否 | 无 | 外层条件不满足，跳过 |
| 80 B | 是 | 无 | 此处不需要做兼容性复制 |
| 80 B | 否 | 120 B | 空间够，用原有备用空间，再复制这次的内容 |
| 160 B | 否 | 120 B | 空间不足，申请新空间，再复制 |

第三行最值得停一下。上一次的数已经过期了，能重复用的是装数的地方。这和办公桌上擦掉旧答案、写上新答案一样。最后改动 origin 的视图，后面的读者才会通过新入口读到当前结果。以上只解释这个函数，不能据此排除模型后端内部另有数据搬运。

## 5. 监控计时的边界

`Model::exec` 里有三段可观测的时间：

- **图像处理（img_proc）**：在 `SyncInference` 里包住 `ImageOp.proc` 的耗时；
- **模型执行（exec）**：包住 `session.exec(datas)`（`ModelSession::exec`，含 `to_tensor`、绑定、设备执行、输出读取）；
- **后处理（post）**：包住 `self.filler.fill(...)`。

注意：

- 这些是**分段耗时**，不包含等批、队列等待、上游解码、输出编码；
- `padding=true` 时，会话按 `max_batch_size` 跑，统计时要用"真实图片数"而不是会话档位。

## 6. 常见问题

**问：`Model::exec` 返回 4，但 `frame.items` 只多了 2 个框，是错了吗？**  
不一定。返回值是**选中的会话档位**（如 batch 4），不是框数。框数是 Filler 解码 + 阈值 + NMS 之后的结果，可能是 0～几十个。

**问：为什么模型文件要按 `batch_size` 分档存放？**  
某些硬件/模型的 batch 是编译期固定的（比如只能 batch1、batch4、batch8），所以提供多个文件，执行时按实际样本数选"第一个够大的档位"。

**问：`spawn_blocking(...).await?` 算异步吗？**  
算。`config.execute().wait()` 是一个阻塞调用，放到线程池里执行，避免堵住整个协程调度器；外面 `.await` 等它完成。设备执行本身还是要等，只是不阻塞其它任务。

**问：输出为什么要 `Shadow`？直接读不行吗？**  
输出可能在设备内存、可能不连续、可能要和主机拷贝。`Shadow` 统一处理"如何安全拿到可读视图"，并避免不必要的复制（compatible 时直接读）。

## 7. 自测

1. 可用档位是 1、4、8，`k=5` 会选哪个会话？`k=0` 呢？
2. 为什么输出名、`axes_order` 只从最小档位会话取一次？这对多档模型有什么要求？
3. `Model::exec` 返回 8 且 `frame.items` 只有 1 个框，可能吗？为什么？
4. `ModelSession::exec` 里为什么要 `spawn_blocking`？

<details><summary>参考答案</summary>

1. `k=5` 选 8（第一个 ≥5 的档位）；`k=0` 在选会话之前就警告并返回 `Ok(0)`，不执行。
2. 因为 `Model` 只创建一个 Filler 给所有会话共用。多档模型文件的输出名、输出顺序、`axes_order`、类别含义等必须一致，否则解码会错位。
3. 可能。8 是选中的会话档位（或 padding 后的批量），框数由 Filler 解码、阈值、NMS 决定，可能是 0、1 或更多。
4. `config.execute().wait()` 是阻塞等待设备执行；放到 `spawn_blocking` 线程池里，`await` 等待结果，不阻塞异步调度线程。

</details>
