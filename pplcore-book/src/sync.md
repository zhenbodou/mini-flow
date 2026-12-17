# 逐行跟进 SyncInference

先用火焰测试的同步图。图上只有一个 fire_det_sync 盒子，打开它能看到三个阶段。`new` 只负责准备长期持有的东西。`exec` 每次获得运行机会，可能收一帧，也可能把积攒的几帧一起处理。`Model::exec` 完成时，结果已经写回帧中。

```text
inp → 选目标 → Batching 暂存 → ImageOp 制作图片 → BatchInput
                                                        ↓
out ← 把原来的帧装回信封 ← pop 完整帧 ← Filler 回填 ← Session 执行
```

## 第一次停下，读构造函数

<details class="source"><summary>读源码 · Params、BatchingItem 和节点长久保存的字段</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 22～67 行

```rust,ignore
pub struct Params {
    pub batch_size: usize,
    pub timeout: u64,
    #[serde(default)]
    pub disable_timeout_scaler: bool,
    pub device: String,
    #[serde(flatten)]
    pub others: Arg,
}

pub type BatchingItem = (Vec<usize>, ArcFrameResult, Envelope<()>);

impl ElemsIn for BatchingItem {
    type Element = usize;
    type Container = ArcFrameResult;

    fn elements(&self) -> &[Self::Element] {
        &self.0
    }

    fn container(&self) -> &Self::Container {
        &self.1
    }
}

struct Preprocess {
    op: Box<dyn ImageOp + Send + Sync + 'static>,
    mem_pool: Option<MemoryPool>,
}

#[inputs(inp: ArcFrameResult)]
#[outputs(out: ArcFrameResult)]
#[derive(Node)]
struct SyncInference {
    name: String,
    preprocess: Option<Preprocess>,
    batch_size: usize,
    class_names: Vec<String>,
    node_id: u64,
    embeded_node_id: u64,
    server_node_id: u64,
    model: Model,
    batching: Batching<BatchingItem>,
    scaler: TimeoutScaler,
    monitor_profiler: Option<Arc<MonitorProfiler>>,
}
```

</details>

<details class="source"><summary>读源码 · 解析参数并初始化模型</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 71～102 行

```rust,ignore
fn new(name: String, args: &Args) -> Result<Self> {
    let args = param_json_to_args(args, true);
    let mut params: Params = args["params"]
        .clone()
        .try_into()
        .with_context(|| format!("in node {name}"))?;
    let batch_size = params.batch_size;
    let debug_mode = debug_inference(name.as_str(), &args);

    // 是否使用 borrow_input 的模式处理模型前处理
    // 默认使用 borrow_input 模式
    let mut borrow_input = match args.get("borrow_input") {
        Some(val) => val.as_bool().unwrap(),
        None => true,
    };

    let mut model_params = params
        .others
        .as_table_mut()
        .unwrap()
        .remove("model_params")
        .unwrap();

    let model_param_info = model_params.clone();

    if let Some(table) = model_params.as_table_mut() {
        table.insert("batch_size".into(), Arg::Integer(params.batch_size as _));
        table.insert("debug_mode".into(), Arg::Boolean(debug_mode));
        table.insert("name".into(), Arg::String(name.clone()));
    };

    let model = Model::new(&name, model_params, borrow_input)
```

</details>

<details class="source"><summary>读源码 · 选择预处理和内存来源</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 111～158 行

```rust,ignore
    Some(MonitorProfiler::from_model_name(&name))
} else {
    None
};

let preprocess_params = params
    .others
    .as_table_mut()
    .unwrap()
    .remove("image_process")
    .unwrap();

//monitor新增
if let Some(ref monitor_profiler) = monitor_profiler {
    monitor_profiler.set_monitor_model_all_base_info(
        name.clone(),
        params.device.clone(),
        batch_size,
        borrow_input,
        &model,
        model_param_info,
        preprocess_params.clone(),
    );
}
let mut preprocess_params: ImageOpParams = preprocess_params
    .try_into()
    .with_context(|| format!("in node {name} when load preprocess"))?;

let preprocess = if preprocess_params.op_type != "Forward" {
    preprocess_params.others.as_table_mut().unwrap().insert(
        "device".to_owned(),
        Arg::String(preprocess_params.device.unwrap()),
    );

    let op = ImageOpRegistry::get(&preprocess_params.op_type, preprocess_params.others)
        .with_context(|| format!("in node {name} when load preprocess"))?;

    let mem_pool = match borrow_input {
        true => None,
        false => Some(
            mp::MemoryPool::by_params(&mp::Params {
                device: params.device,
                nbytes: batch_size * model.input_size(),
            })
            .unwrap(),
        ),
    };
    Some(Preprocess { op, mem_pool })
```

</details>


把 TOML 中的几层括号拆开。`params` 里有 batch_size、timeout、device，`serde(flatten)` 把剩余字段收进 others。接着从中移出 model_params，补上 batch_size、debug_mode 和节点 name，再构造 Model。用 remove 取走整份子表，后面就不用对同一项反复查找。

**注意同名的 device**。外层 cuda、image_process 里的 cuda、model_params 里的 lite_cuda 分别在不同位置消费。不要根据某一个字段推断全部计算都在同一个设备上。测试里 postprocess_device 还单独写了 host。

构造者最初可能想借模型的输入内存。Model::new 返回后，代码再读 model.borrow_input，按最终结果选择内存池或借用路径。`op_type="Forward"` 在这里令 preprocess 为 None，exec 转走 image_forward。它要求上游已经交付适合直接用的图片，不能指望它替你补齐尺寸和颜色。普通 ImageProcess 构造函数则明确拒绝 Forward。

## 第二次停下，读接收表达式

<details class="source"><summary>读源码 · 读信、筛选和 push</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 187～226 行

```rust,ignore
async fn exec(&mut self) -> Result<()> {
    let flush = if let Some(mut env) = self
        .inp
        .try_recv(self.scaler.timeout(self.batching.is_empty()))
        .await
        .ok()
        .flatten()
    {
        if env.info().skipped {
            self.out.send(env).await.ok();
            return Ok(());
        }

        let arc_frame = env.unpack();
        let frame = arc_frame.read().await;
        let items: Vec<_> = frame
            .items
            .values()
            .filter(|item| {
                self.class_names.contains(&item.category)
                    && !item.filtered_nodes.contains(&self.node_id)
                    && !item.filtered_nodes.contains(&self.embeded_node_id)
                    && !item.filtered_nodes.contains(&self.server_node_id)
            })
            .map(|x| x.item_id)
            .collect();
        drop(frame);
        if items.is_empty() {
            self.out.send(env.repack(arc_frame)).await.ok();
        } else {
            self.batching.push((items, arc_frame, env.repack(())));
        }
        false
    } else {
        // 但凡卡住会触发 recv timeout，把剩下的处理完
        true
    };

    #[cfg(feature = "image_rs")]
    let dump_channels = self.model.inference_dump_enabled().then(|| {
```

</details>


先把长串调用改写成便于理解的伪代码：

```text
根据缓存是否为空，询问本次等待时间
尝试接收一封信
  拿到且 skipped → 直接发出去，结束本轮
  拿到正常帧      → 收集 item_id，列表空则直接发，否则入队；flush=false
  没拿到          → flush=true，尝试处理不足一批的尾部
```

这里的 `.ok().flatten()` 把错误转换后的 None 和内部的 None 汇到同一条分支。仅凭 flush 为真，无法断定整条流已关闭。许多 send 后还用了 `.await.ok()`，所以这个函数返回成功也不能单独证明下游收到了帧。

### 把 filter 内的布尔表达式翻译成表

假设我们换成一个只处理 person 的属性节点。构造函数对普通名字、main_graph:: 前缀和 MainGraphInference:: 前缀分别计算地址。只要任意一个地址已出现在该目标的 filtered_nodes，就不选它。

| item_id | category | 是否屏蔽当前节点 | 进入 items 吗 |
|---:|---|---|---|
| 10 | IMAGE | 否 | 否，类别不对 |
| 21 | person | 否 | 是 |
| 22 | face | 否 | 否 |
| 23 | person | 是 | 否 |

于是 push 的内容可以读成 `([21], 帧42的共享把手, 保留信封信息的空正文)`。`env.repack(())` 把正文换成单元值，之后还要把帧重新装回去。三个成员分别解决处理谁、写到哪里、怎样沿用原路由信息。

## 第三次停下，批次拿到以后

<details class="source"><summary>读源码 · 遍历分组并按 ID 找回目标</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 233～259 行

```rust,ignore
let mut cache = None;
let mut cache_ref = None;
let mut data = vec![];
#[cfg(feature = "image_rs")]
let mut batch_channels = dump_channels.as_ref().map(|_| Vec::new());
let batch_size = batch.iter().map(|v| v.0.len()).sum::<usize>();

let borrowed_cache = self.model.borrow_input(batch_size);
//monitor新增
let monitor_timer = if let Some(ref monitor_profiler) = self.monitor_profiler {
    Some(monitor_profiler.profile_model_img_proc(batch_size))
} else {
    None
};
for (items, arc_frame) in &batch {
    if items.is_empty() {
        continue;
    }

    let frame = arc_frame.read().await;
    let items: Vec<_> = items
        .iter()
        .map(|id| &frame.items[id])
        .map(|item| item as &ItemResult)
        .collect();

    let image: &Image = &frame.images["original_image"];
```

</details>

<details class="source"><summary>读源码 · 选择缓存、运行 op 和向后移动写入位置</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 263～296 行

```rust,ignore
    if let Some(blob) = borrowed_cache.as_ref() {
        proc.op.set_data_size(blob.len() / batch_size);
    }
    let target_shape = proc.op.target_shape(image);
    let block_size: usize = target_shape.into_iter().product();
    if cache.is_none() {
        cache = match &proc.mem_pool {
            Some(pool) => Some(
                pool.get([
                    self.batch_size,
                    target_shape[0],
                    target_shape[1],
                    target_shape[2],
                ])
                .await,
            ),
            None => borrowed_cache.clone(),
        };
        cache_ref = cache.as_ref().map(|cache| cache.sub(0));
    }

    let images = proc
        .op
        .proc(cache_ref.as_ref().unwrap(), image, &items)
        .await?;

    cache_ref = cache_ref.map(|cache| cache.sub(items.len() * block_size));
    images
} else {
    items
        .iter()
        .map(|item| unsafe { image_forward(item.item_id, image) })
        .collect()
};
```

</details>

<details class="source"><summary>读源码 · 生成 BatchInput、运行和发送</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 318～361 行

```rust,ignore
            let data: Vec<_> = data
                .iter()
                .map(|(images, frame)| (images.iter().collect(), frame))
                .collect();

            //进行预处理和推理
            let batch = BatchInput::new(cache, data);
            #[cfg(feature = "image_rs")]
            let batch = batch.with_dump_channels(batch_channels);
            let inf_batch_size = self.model.exec(&batch).await?;
            if inf_batch_size > batch_size {
                warn!("waste of inference[{}], session batch size: {inf_batch_size}, real batch size: {batch_size}", self.name);
            }

            //monitor新增：batch统计
            if let Some(ref monitor_profiler) = self.monitor_profiler {
                monitor_profiler.set_monitor_model_batch(batch_size)
            }

            while let Some((_, arc_frame, env)) = self.batching.pop() {
                //monitor新增：正常输出结果统计
                if let Some(ref monitor_profiler) = self.monitor_profiler {
                    let frame = &*arc_frame.read().await;
                    monitor_profiler.set_monitor_model_det_info(&frame.items);
                }
                self.out.send(env.repack(arc_frame)).await.ok();
            }
        }
        self.scaler.add(inference_count);

        if flush {
            while let Some((_, arc_frame, env)) = self.batching.pop() {
                if let Some(ref monitor_profiler) = self.monitor_profiler {
                    let frame = &*arc_frame.read().await;
                    monitor_profiler.set_monitor_model_det_info(&frame.items);
                }
                self.out.send(env.repack(arc_frame)).await.ok();
            }
            assert!(self.batching.is_empty());
        }

        Ok(())
    }
}
```

</details>


1. 先求和得到这批实际选择的目标数。若帧 A 有两人、B 有一人，求和是 3，分组数为 2。
2. 每个分组借用对应帧，按 ID 获取 ItemResult，从 images 取 original_image。这里使用字典索引，缺失原图可能直接 panic。
3. 准备一片可写内存。cache 保留整片，cache_ref 表示下一次可以写到哪里。每处理完一组，用 `items.len() * block_size` 推进。若每张占 12 个元素，A 两张用掉前 24 个，B 从第 24 个开始。
4. data 保存图片列表和帧之间的关系。把它转换成引用列表给 BatchInput，随后调用模型。模型返回的整数代表选中的会话档位，检测结果要去 frame.items 看。
5. 内层 pop 把已经处理完整的帧装回信封。尾部 flush 另有清理逻辑。只处理了一半的多人帧不能在第一批结束时抢先发走。

**自测**：如果一帧只含 IMAGE，而这里配置只收 person，接下来走哪条路径？items 为空，帧直接转发。先排查输入选择，贸然调低模型分数门槛不会改变这一帧。
