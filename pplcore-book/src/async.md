# 拆开 ImageProcess 和 AsyncInference

本地还有一条[跨帧裁图与推理合在一起的路径](batch-local.md)。第一次阅读先弄懂本章的拆分方案。

> **🎯 本章目标**  
> 上一章的 `SyncInference` 把前处理和推理揉在一个节点里。这一章看另一种拼法：**把前处理拆成独立的 `ImageProcess` 节点，把推理拆成 `AsyncInference` 节点，中间用一条图连接传"图片 + 帧"**。读完你要能回答：  
> 1. 两个节点之间传的数据到底是什么？为什么需要带着帧？  
> 2. 为什么会有 `ImageProcessBatch`？它和 `ImageProcess` 差在哪？  
> 3. 两条路径都有异步等待，那"同步/异步"到底差在哪？

## 1. 先看两条路径的结构

```text
SyncInference（同步融合路径）
  帧 ──→ [选 ID、凑批、做图、推理、写回] ──→ 帧

拆分路径（ImageProcess + AsyncInference）
  帧 ──→ [ImageProcess] ──→ (若干张 Image, 共享帧) ──→ [AsyncInference] ──→ 帧
                               ↑
                    这段有独立的通道和排队空间
```

关键区别一句话：

- **融合路径**：预处理在推理节点内部，图片临时放在内存缓存里，不经过图通道；
- **拆分路径**：`ImageProcess` 先把图裁好，打包成 `(Arc<[Image]>, ArcFrameResult)` 发给下游节点，`AsyncInference` 从通道里收图再推理。

> **🏭 打个比方：**  
> 融合路径 = 一个师傅从备菜到下锅全包；  
> 拆分路径 = 备菜工位和炒菜工位分开，中间有一条传送带，可以各自排队、各自加人。  
> **分开的好处**是两段可以重叠执行、各自并行；**代价**是多了排队、内存和一次跨节点传递。

## 2. 先看 `ImageProcess` 的输入输出

<details class="source"><summary>读源码 · ImageProcess 的输入输出和参数检查</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process.rs` 第 26～60 行

```rust,ignore
#[inputs(inp: ArcFrameResult)]
#[outputs(out: (Arc<[Image]>, ArcFrameResult))]
#[derive(Node)]
#[allow(dead_code)]
struct ImageProcess {
    name: String,
    op: Box<dyn ImageOp + Send + Sync + 'static>,
    class_names: Vec<String>,
    node_id: u64,
    mem_pool: Option<Arc<MemoryPool>>,
    profiler: QPSProfiler,
    input_num: HashMap<u64, u32>,
    output_num: HashMap<u64, u32>,
}

#[methods]
impl ImageProcess {
    fn new(name: String, args: &Args) -> Result<Self> {
        let mut params: Params = args["params"].clone().try_into().unwrap();
        if params.op_type == "Forward" {
            bail!("unsupported op_type[Forward] for node[{}]", name)
        }
        if params.device.is_none() {
            bail!("field[device] is expected for node[{}]", name)
        }
        if let Some(table) = params.others.as_table_mut() {
            table.insert(
                "device".to_owned(),
                Arg::String(params.device.as_ref().unwrap().clone()),
            );
        }
        let op = ImageOpRegistry::get(&params.op_type, params.others).unwrap();
        Ok(Self {
            name: name.to_owned(),
            op,
```

</details>

两个值得注意的点：

- 输出类型是 `(Arc<[Image]>, ArcFrameResult)`——左边是**一批裁剪图**，右边仍是**原来那帧**。
- `ImageProcess` 明确拒绝 `op_type="Forward"`；`device` 必填。`SyncInference` 允许 Forward，`ImageProcess` 不允许。

## 3. 跟一张含两人的图

设帧 A 里有 person 21 和 person 23，且当前节点选 `person`。普通 `ImageProcess` 会逐个目标申请缓存、调算子、把结果收集起来：

<details class="source"><summary>读源码 · 筛选目标、申请空间和打包</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process.rs` 第 110～164 行

```rust,ignore
let arc_frame = envelope.unpack();
let frame = arc_frame.read().await;
let image = &frame.images["original_image"];
let items: Vec<_> = frame
    .items
    .values()
    .filter(|item| {
        self.class_names.contains(&item.category)
            && !item.filtered_nodes.contains(&self.node_id)
    })
    .map(|x| x as &ItemResult)
    .collect();

let target_shape = self.op.target_shape(image);

let mut images = vec![];
for item in items {
    let cache = if let Some(mem_pool) = self.mem_pool.as_ref() {
        mem_pool
            .get([1, target_shape[0], target_shape[1], target_shape[2]])
            .await
    } else {
        unimplemented!()
    };
    let item_images = self
        .op
        .proc(&cache, image, std::slice::from_ref(&item))
        .await?;
    for mut image in item_images {
        image.blob = cache.clone();
        images.push(image);
    }
}

drop(frame);
```

</details>

逐行读：

1. 拿读锁，从 `frame.images["original_image"]` 拿原图。
2. 按 `class_names` 和 `filtered_nodes` 筛出目标（这里只检查 `node_id` 一个地址）。
3. `target_shape` 是算子输出单张图的形状（三维，不含 batch 维）。
4. 对每个目标：
   - 从内存池申请一块单张图大小的缓存 `[1, H, W, C]`（注意这里是单张，不是整批）；
   - `std::slice::from_ref(&item)` 把单个引用变成长度为 1 的切片，传给 `op.proc`；
   - `op.proc` 返回 `Vec<Image>`（一个目标可能产出多张图），把每张图的 `blob` 指向刚申请的缓存，再收集进 `images`。
5. 释放读锁，把 `(images, 原帧)` 打包发给下游（源码后面会把它变成 `Arc<[Image]>` 的二元组）。

### 为什么不能只发图片，还要带着帧？

因为模型给出两行分类/检测结果时，必须知道：

1. **第一行对应哪个目标？** —— 每张 `Image` 上有 `item_idx.idx = item_id`（21 或 23）；
2. **结果写回哪一帧？** —— 二元组右边的 `ArcFrameResult` 是共享帧把手，推理节点拿到它后加写锁把结果写回 `frame.items`；
3. **帧的路由信息（来自哪条流、partial_id）在哪？** —— 随信封保留。

> **💡 一句话记住：**  
> **`Image` 自己知道"我是从哪个目标裁的"，`ArcFrameResult` 知道"我属于哪帧、写到哪去"。缺一个都会让结果串人。**

## 4. 再看 `AsyncInference`

<details class="source"><summary>读源码 · AsyncInference 期待的正文和批次元素</summary>

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 19～96 行

```rust,ignore
pub type BatchingItem = ((Arc<[Image]>, ArcFrameResult), Envelope<()>);

impl ElemsIn for BatchingItem {
    type Element = Image;
    type Container = ArcFrameResult;

    fn elements(&self) -> &[Self::Element] {
        &self.0 .0
    }

    fn container(&self) -> &Self::Container {
        &self.0 .1
    }
}

#[derive(Deserialize)]
pub struct Params {
    pub batch_size: usize,
    pub timeout: u64,
    #[serde(default)]
    pub disable_timeout_scaler: bool,
    #[serde(flatten)]
    pub others: Arg,
}

#[inputs(inp: (Arc<[Image]>, ArcFrameResult))]
#[outputs(out: ArcFrameResult)]
#[derive(Node)]
#[allow(dead_code)]
struct AsyncInference {
    name: String,
    model: Model,
    scaler: TimeoutScaler,
    batching: Batching<BatchingItem>,
    profiler: QPSProfiler,
    input_num: HashMap<u64, u32>,
    output_num: HashMap<u64, u32>,
    //monitor新增
    monitor_profiler: Option<Arc<MonitorProfiler>>,
}
```

</details>

对比一下 `SyncInference` 的 `ElemsIn`：

| | `SyncInference` | `AsyncInference` |
|---|---|---|
| 元素类型 `Element` | `usize`（item_id） | `Image`（已经裁好的图） |
| 容器 `Container` | `ArcFrameResult` | `ArcFrameResult` |
| 一批的意义 | 要推的目标 ID 列表 | 已经做好的图片列表 |

`AsyncInference` 复用了同一套 `Batching` 逻辑，因为 `Batching` 只问两个问题：**这个包有多少个元素？它们属于哪个容器？**

### `AsyncInference::exec` 的三条分支

<details class="source"><summary>读源码 · skipped、空列表和正常入队</summary>

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 137～217 行

```rust,ignore
    if env.info().skipped {
        let (_, frame) = env.unpack();
        self.out.send(env.repack(frame)).await.ok();
        return Ok(());
    }
    let images = env.unpack();
    if images.0.is_empty() {
        // 遇到空帧直接推出
        self.out.send(env.repack(images.1)).await.ok();
    } else {
        self.batching.push((images, env.repack(())));
    }
    false
} else {
    // 但凡卡住会触发 recv timeout，把剩下的处理完
    true
```

</details>

<details class="source"><summary>读源码 · 展开已有图片，构造模型输入</summary>

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 179～245 行（省略了调试通道的几行）

```rust,ignore
let mut inference_count = 0;
while let Some(batch) = self.batching.get_batch(flush) {
    inference_count += 1;
    let mut batch_size = 0;
    let batch = batch
        .into_iter()
        .map(|(images, frame)| {
            batch_size += images.len();
            (images.iter().collect(), frame)
        })
        .collect();
    let batch = BatchInput::new(None, batch);
    let inf_batch_size = self.model.exec(&batch).await?;
    if inf_batch_size > batch_size {
        warn!("waste of inference[{}], session batch size: {}, real batch size: {}", self.name, inf_batch_size, batch_size);
    }
    //monitor新增：batch统计
    if let Some(ref monitor_profiler) = self.monitor_profiler {
        monitor_profiler.set_monitor_model_batch(batch_size);
    }

    while let Some((images, env)) = self.batching.pop() {
        //monitor新增：正常输出结果统计
        if let Some(ref monitor_profiler) = self.monitor_profiler {
            let frame = &*images.1.read().await;
            monitor_profiler.set_monitor_model_det_info(&frame.items);
        }
        let new_env = env.repack(images.1.clone());
        // 防止 send 卡住导致 image 内存泄露
        drop(images);
        self.out.send(new_env).await.ok();
        // 后续还有输出计数统计 ...
    }
}
```

</details>

三条分支：

1. **`skipped`**：拆掉图片部分，把原帧重新装回信封，立即转发，结束本轮。
2. **图片列表为空**：也是把帧向后送；注意这个分支写完后还会走到下面的批次检查（如果正好有攒着的批次，也会顺便处理）。
3. **有图片**：把 `((Arc<[Image]>, 帧), 空信封)` 推入 `batching`。

批次处理时：

- `get_batch(flush)` 返回的是若干组 `(图片切片, 来源帧)`；
- 统计本批实际图片数 `batch_size`；
- `BatchInput::new(None, batch)`：第一个参数 `None` 表示**没有一块统一的大连续内存**，每张图还是分散的 `Image`，到 `to_tensor` 时才按模型要求整理成张量（见 [tensor.md](tensor.md)）；
- `model.exec(&batch)` 执行推理 + Filler 回填；
- `pop()` 把完整的帧发走（同样是"整帧所有图片都推完才发"）；
- 发之前先用 `images.1.clone()` 取出帧装进新信封，再 `drop(images)` 释放图片列表——注释说明是**防止 `send` 卡住时图片/帧的内存被一直占着**；最后才 `.send(new_env).await`。

> **注意：** 拆分路径里的 `Arc<[Image]>` 和帧的配对只是"来源关系"；真正写回时，Filler 按每张图的 `item_idx.idx` 找到 `frame.items[那个 ID]`。见 [filler.md](filler.md)。

## 5. `ImageProcessBatch` 多做的那一次批处理

还有一个节点叫 `ImageProcessBatch`。它和 `ImageProcess` 的区别是：**先把多帧的目标攒成批，再跨帧一起做图像处理**。

<details class="source"><summary>读源码 · 按节点的 timeout 尝试接收</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process_batch.rs` 第 137～157 行

```rust,ignore
async fn exec(&mut self) -> Result<()> {
    let flush = if let Some(mut env) = self
        .inp
        .try_recv(Duration::from_millis(self.timeout))
        .await
        .ok()
        .flatten()
    {
        let addr = env.info().from_addr.unwrap_or_default();
        ...
        if env.info().skipped {
```

</details>

<details class="source"><summary>读源码 · 收集分组与读锁</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process_batch.rs` 第 203～366 行

```rust,ignore
    } else {
        self.batching.push(((items, arc_frame), env.repack(())));
    }
    false
} else {
    true
};

while let Some(batch) = self.batching.get_batch(flush) {
    let mut images = vec![];
    let mut batch_items = vec![];
    let mut target_shape: [usize; 3] = [0, 0, 0];
    let mut read_guards = vec![];
    let mut batch_item_ids = vec![];
    for (item_ids, arc_frame) in &batch {
        let frame = arc_frame.read().await;
        read_guards.push(frame);
        batch_item_ids.push(item_ids);
    }

    for (item_ids, frame) in batch_item_ids.iter().zip(read_guards.iter()) {
        let image = &frame.images["original_image"];
        target_shape = self.op.target_shape(image);
        images.push(image);
        let items: Vec<_> = item_ids
            .iter()
            .map(|id| &frame.items[id])
            .map(|item| item as &ItemResult)
            .collect();
        batch_items.push(items);
    }
    ...
    // do process
```

</details>

要点：

- 它先把多帧的 `(item_ids, frame)` 攒起来，凑够一批再统一处理；
- `read_guards` 是每帧的读锁守卫，要一直活到处理结束（因为 `items` 和 `image` 是借用帧的数据）；
- 处理时调用 `self.op.proc_batch(...)`；`ImageOp` trait 给了一个**默认实现**：逐张图片、逐组 item 调 `self.proc(...)`。所以某个算子有没有真正实现"批处理加速"，要去看具体算子的 `proc_batch` 实现，不能只看 trait 声明。
- `CropResizeBatch` 就是提供了 `proc_batch` 的算子。

**用秒表理解为什么拆开有时有效。** 假设一批裁图需要 3 毫秒，推理和回填合计 8 毫秒，不计调度与拷贝。三批完全串行需要 3 × (3 + 8) = 33 毫秒。如果两段能用独立资源同时做事，时间表可以变成下面这样。

| 批 | 裁图 | 推理与回填 | 裁完后在哪等 |
|---|---|---|---|
| A | 0～3 | 3～11 | 立即进入下一步 |
| B | 3～6 | 11～19 | 6～11 等 A 完成 |
| C | 6～9 | 19～27 | 9～19 等 B 完成 |

第一批仍花 11 毫秒，三批总时间减少了 6 毫秒。第 9 毫秒时 B 和 C 的裁图却都得留在内存里。若两个节点抢用同一执行资源，或队列一次只能容一批，这张表就得重画。测性能时同时记下首批耗时、持续处理速度、队列长度和峰值内存。

## 6. 三种节点的对比与选择

| | `SyncInference` | `ImageProcess` + `AsyncInference` | `ImageProcessBatch` + `AsyncInference` |
|---|---|---|---|
| 前处理在哪 | 推理节点内部 | 独立节点 | 独立节点（跨帧组批） |
| 传的数据 | 帧 | `(图片列表, 帧)` | `(item_ids, 帧)` 组批后再出图 |
| 适合什么 | 整图检测（一帧一个输入） | 裁剪多、想拆开调度的场景 | 前处理本身能吃到批处理收益（如 `CropResizeBatch`） |
| 优点 | 结构简单、少一次跨节点传图 | 两段可并行/独立扩缩，通道可缓冲 | 前处理也能合批，可能减少算子调用开销 |
| 代价 | 前处理不能单独并行 | 图片经通道传递、内存占用更久、可能增加排队延迟 | 实现更复杂，需要具体算子支持 |

> **⚠️ 小白避坑：** "拆开了吞吐一定变快"不一定。独立节点只是提供**重叠执行的机会**；如果瓶颈在模型、内存池等待或设备复制，拆完可能没变化甚至更慢。要分段看耗时和队列。

## 7. 两个辅助节点

### `MockInference`：不真推理，只转发并统计

<details class="source"><summary>读源码 · 模拟节点的实际工作</summary>

**S · pplcore-std 0.6.65**　`src/nodes/mock_inference.rs` 第 39～57 行

```rust,ignore
async fn exec(&mut self) -> Result<()> {
    if let Ok(mut env) = self.inp.recv().await {
        let (_, frame) = env.unpack();
        self.count += 1;
        let elapsed = self.start_time.elapsed().as_secs() as i32;
        if elapsed >= 10 {
            println!(
                "ppl {} processed {} frames in {} seconds, qps: {}",
                self.name,
                self.count,
                elapsed,
                self.count / elapsed
            );
            self.count = 0;
            self.start_time = std::time::Instant::now();
        }
        self.out.send(env.repack(frame)).await.ok();
    }
    Ok(())
}
```

</details>

它取出图片和帧，周期性打印处理计数，再把帧转发。**它不运行真实模型**，所以能帮你确认"是不是卡在模型之前/之后"，但**不能证明分类值或框正确**。

## 8. 排障速查表

| 你观察到的现象 | 优先停在哪里查 |
|---|---|
| 前处理有输入，但推理收到空图片列表 | `ImageProcess` 的 `class_names`、`filtered_nodes` 和 `op.proc` 返回数量 |
| 模型输入图重复或错位 | 对照图片在列表中的次序、`item_idx`、帧 ID、批内下标和缓存偏移 |
| 拆开后吞吐没变快 | 查两段各自耗时、排队、内存池等待和设备复制；独立节点只提供重叠执行的机会 |
| 所有结果都写到同一帧/同一目标 | 检查 `Image` 的 `item_idx` 与二元组里的帧是否配对 |

## 9. 自测

1. `ImageProcess` 输出的二元组里，左右两部分各自有什么用？为什么不能只发图片？
2. `SyncInference` 和 `AsyncInference` 的 `Batching` 元素类型分别是什么？
3. `ImageProcessBatch` 里的 `read_guards` 为什么要保留到处理结束？
4. `MockInference` 能否用来验证后处理结果正确？

<details><summary>参考答案</summary>

1. 左边 `Arc<[Image]>` 是裁好的图片（每张带 `item_idx` 指明来自哪个目标）；右边 `ArcFrameResult` 是共享帧，提供写回位置（`frame.items`）和信封路由信息。模型输出的结果需要知道"写回哪一帧、哪个目标"，只发图片不够。
2. `SyncInference` 是 `usize`（`item_id`），`AsyncInference` 是 `Image`（已经裁好的图）；两者容器都是 `ArcFrameResult`。
3. `items` 和 `image` 是从帧里借出来的引用，读锁守卫必须活到这些引用使用完毕，否则引用失效/无法保证安全读取。
4. 不能。它只统计帧数并转发，不执行模型也不写结果。

</details>
