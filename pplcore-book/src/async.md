# 拆开 ImageProcess 和 AsyncInference

名字里的 Sync、Async 容易让人联想到一个会阻塞、一个绝不会等待。两条路径都有异步等待。最直观的区别是**预处理和推理之间有没有图连接，以及这条线上传什么**。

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

<details class="source"><summary>读源码 · AsyncInference 期待的正文和批次元素</summary>

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 19～60 行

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

#[methods]
```

</details>


```text
SyncInference
  帧 ──→ [选 ID、组批、做图、推理、写回] ──→ 帧

拆分路径
  帧 ──→ [ImageProcess] ──→ (若干张 Image, 共享帧) ──→ [AsyncInference] ──→ 帧
                               ↑ 这段有独立的通道和排队空间
```

## 先跟一张含两人的图

设帧 A 里有 person 21 和 person 23，且当前节点选择 person。普通 ImageProcess 按候选逐个从池中取缓存，给 proc 传单元素切片。这个切片就是 `std::slice::from_ref(&item)`。每个被产生的 Image 都需要让底层像素存储活到推理完成，因此结果保留相应缓存把手。最终发出一个二元组，左边可能是两张裁剪图，右边仍是同一帧 A。

<details class="source"><summary>读源码 · 筛选目标、申请空间和打包</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process.rs` 第 110～154 行

```rust,ignore
let arc_frame = envelope.unpack();
let frame = arc_frame.read().await;
let image = &frame.images["original_image"];
// println!(
//     "input image host address: {:?}, device address: {:?}",
//     image.blob.host_ptr(),
//     image.blob.device_ptr()
// );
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
        // println!(
        //     "item {:?} preprocessed image shape is {:?}",
        //     item.item_id,
        //     image.blob.shape()
        // );
        images.push(image);
    }
}

drop(frame);
```

</details>


为什么不只发两张图片？模型给出两行分类结果时，必须知道哪个是 21、哪个是 23，以及它们都属于帧 A。单张图片的 item_idx 指回目标，二元组右侧的帧把手提供写回的位置。

## 再跟 AsyncInference 的三条分支

<details class="source"><summary>读源码 · skipped、空列表和正常入队</summary>

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 137～175 行

```rust,ignore
        addr
    );

    if env.info().skipped {
        let (_, frame) = env.unpack();
        self.out.send(env.repack(frame)).await.ok();
        info!(
            "node[{:?}] send skip envelope output num: {}, stream_id: {}",
            self.name,
            {
                let num = self.output_num.entry(addr).or_insert(0);
                *num += 1;
                num
            },
            addr
        );
        return Ok(());
    }
    let images = env.unpack();
    if images.0.is_empty() {
        // 遇到空帧直接推出
        self.out.send(env.repack(images.1)).await.ok();
        info!(
            "node[{:?}] send empty envelope output num: {}, stream_id: {}",
            self.name,
            {
                let num = self.output_num.entry(addr).or_insert(0);
                *num += 1;
                num
            },
            addr
        );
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

**S · pplcore-std 0.6.65**　`src/nodes/async_inference.rs` 第 179～225 行

```rust,ignore
let dump_channels = self.model.inference_dump_enabled().then(|| {
    self.batching
        .inference_dump_channels(|item| item.1.info().from_addr)
});
let mut inference_count = 0;
while let Some(batch) = self.batching.get_batch(flush) {
    inference_count += 1;
    let mut batch_size = 0;
    #[cfg(feature = "image_rs")]
    let mut batch_channels = dump_channels.as_ref().map(|_| Vec::new());
    let batch = batch
        .into_iter()
        .map(|(images, frame)| {
            batch_size += images.len();
            #[cfg(feature = "image_rs")]
            if let Some(channels) = batch_channels.as_mut() {
                channels.push(
                    dump_channels
                        .as_ref()
                        .and_then(|lookup| {
                            lookup.get(&(frame as *const ArcFrameResult as usize))
                        })
                        .copied()
                        .flatten(),
                );
            }
            (images.iter().collect(), frame)
        })
        .collect();
    let batch = BatchInput::new(None, batch);
    #[cfg(feature = "image_rs")]
    let batch = batch.with_dump_channels(batch_channels);
    // let st = std::time::Instant::now();
    let inf_batch_size = self.model.exec(&batch).await?;
    // self.profiler.exec(batch.frame_num(), st.elapsed());
    if inf_batch_size > batch_size {
        warn!("waste of inference[{}], session batch size: {inf_batch_size}, real batch size: {batch_size}", self.name);
    }

    //monitor新增：batch统计
    if let Some(ref monitor_profiler) = self.monitor_profiler {
        monitor_profiler.set_monitor_model_batch(batch_size);
    }

    while let Some((images, env)) = self.batching.pop() {
        //monitor新增：正常输出结果统计
        if let Some(ref monitor_profiler) = self.monitor_profiler {
```

</details>


- skipped 分支拆掉图片部分，把帧重新装回，并立即结束本轮。
- 没跳过但图片列表为空，也将帧向后送。这个分支之后仍会走到批次检查。
- 有图片时把二元组与空正文信封一起缓存。get_batch 拿到的是图片切片和来源帧。这里 `BatchInput::new(None, batch)` 的 None 表示没有额外传入统一的大块 mem，具体图片仍在 data 中。

这两段代码之所以能复用 Batching，是因为它只问两个问题：这个包有多少个元素？它们属于哪个容器？同步节点的元素是整数 ID，拆分推理节点的元素已经是图片。两者的容器都能带回共享帧。

## ImageProcessBatch 又在哪里多做了一次批处理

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

        info!(
            "node[{:?}] recv envelope input num: {}, stream_id: {}",
            self.name,
            {
                let num = self.input_num.entry(addr).or_insert(0);
                *num += 1;
                num
            },
            addr
        );
        if env.info().skipped {
```

</details>

<details class="source"><summary>读源码 · 收集分组与读锁</summary>

**S · pplcore-std 0.6.65**　`src/nodes/image_process_batch.rs` 第 203～245 行

```rust,ignore
            addr
        );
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

    // let st = std::time::Instant::now();
    // let batch_len = batch.len();
    // do process

    //monitor新增：预处理阶段计时
    let monitor_timer = if let Some(ref monitor_profiler) = self.monitor_profiler {
        let batch_size = batch.iter().map(|(item_ids, _)| item_ids.len()).sum();
        Some(monitor_profiler.profile_model_img_proc(batch_size))
    } else {
```

</details>


它先缓存目标，再跨组准备图像处理。注意 read_guards 要活得足够久，因为 item 引用借自对应帧。读到 proc_batch 时，要继续查具体 ImageOp 的实现；不能只凭 trait 声明就推断所有算子都支持这条路径。

| 你观察到的现象 | 优先停在哪里 |
|---|---|
| 前处理有输入，但推理收到空图片列表 | ImageProcess 的 class_names、filtered_nodes 和 op.proc 返回数量 |
| 模型输入图重复或错位 | 对照图片在列表中的次序、item_idx、帧 ID、批内下标和缓存偏移 |
| 分开后吞吐没有变快 | 查两段各自耗时、排队、内存池等待和设备复制；独立节点只提供重叠执行的机会 |

另一个容易误用的辅助节点是 MockInference。它取出图片和帧，周期性打印处理计数并转发帧，没有运行真实模型。它可以帮助缩小排队问题的范围，不能证明分类值正确。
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
```

</details>
