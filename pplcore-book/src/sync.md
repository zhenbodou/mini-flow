# 逐行跟进 SyncInference

先读[端口和 exec 对照表](handoff.md)。读源码时给直接转发、入队、推理后发送分别做记号。

> **🎯 本章目标**  
> `SyncInference` 是算法仓里最常见的检测节点：**一个节点里同时完成"选目标 → 凑批 → 做前处理 → 推理 → 后处理 → 发帧"**。读完这一章，你要能回答：  
> 1. 节点第一次创建（`new`）时准备了哪些长期持有的东西？  
> 2. 每次 `exec` 收到一帧后，在什么情况下会**直接转发不推理**？  
> 3. 为什么一次 `exec` 可能同时处理好几帧？又为什么有些人多的帧要等下一批才能发走？

![SyncInference 一次运行](sync_flow.svg)

## 1. 先拆名字：Sync 不等于"不等待"

名字里的 `Sync` 容易让人以为它"阻塞"，`Async` 以为它"完全不等待"。其实两条路径里都有 `.await` 异步等待。它们最直观的区别是：

- **SyncInference**：前处理、推理、后处理全塞在**同一个节点**里，中间不经过图连接；
- **AsyncInference**（下一章）：前面单独有一个 `ImageProcess` 节点先做好图，再通过一条图连接把图片交给推理节点。

本章先看火焰测试的同步图。图上只有一个 `fire_det_sync` 盒子，打开它能看到节点的两个生命周期方法：

- `new`：图构建时调用一次，准备长期持有的东西（模型、前处理算子、批处理队列、超时调节器）。
- `exec`：图启动后被反复调用；每次可能收一帧，也可能把积攒的几帧一起处理。
- `Model::exec` 完成时，结果已经通过 Filler 写回帧中。

## 2. 第一次停下：读构造函数 `new`

先看节点里长期保存了哪些字段：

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

用大白话翻译这些字段：

| 字段 | 作用 |
|---|---|
| `name` / `node_id` 等三个 ID | 节点名字以及三种命名约定对应的地址（用来判断目标是否被屏蔽给本节点） |
| `preprocess` | 可选的前处理算子（`op_type="Forward"` 时为 `None`） |
| `batch_size` | 一批最多装多少个**样本**（不是帧！） |
| `class_names` | 从帧的已有目标里，挑哪些类别来裁图 |
| `model` | 模型管理者（含会话 + Filler） |
| `batching` | 暂存还没凑够一批的帧/样本 |
| `scaler` | 根据当前拥挤程度调节接收等待时间的 `TimeoutScaler` |
| `monitor_profiler` | 监控计时器（开启 `MONITOR_OPEN` 时才有） |

`BatchingItem` 是一个三元组：

```text
(Vec<item_id>,   这一帧里要推的目标编号列表
 ArcFrameResult, 共享帧（写回结果的地方）
 Envelope<()>)   保留路由信息的空信封
```

`ElemsIn` 告诉组批器两件事：**要数哪些元素**（`elements()` 返回 `item_id` 列表）和**它们属于哪个容器**（`container()` 返回帧）。下一章会看到 `AsyncInference` 把元素换成 `Image`，容器仍然是帧。

### `new` 里的关键步骤

<details class="source"><summary>读源码 · 解析参数并初始化模型</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 71～105 行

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

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 111～162 行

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

把 TOML 里的几层括号拆开，读起来就顺了：

1. **`param_json_to_args(args, true)`**：如果图里的 `params.model_params` 已经展开了，就直接用图里的参数；否则才去 `model_path` 指定目录读 `param.json` 展开。**这意味着：改了 `param.json` 但没重新生成图，节点可能还在用旧参数。**（见 [delivery.md](delivery.md)）
2. **解析 `Params`**：`batch_size`、`timeout`、`device` 直接读；`#[serde(flatten)] others` 把剩余字段（`image_process`、`model_params`）全收进来。
3. **取 `model_params`**：从 `others` 里 `remove` 出来，补上 `batch_size`、`debug_mode`、节点 `name`，交给 `Model::new`。
4. **更新 `borrow_input`**：先默认 `true`；`Model::new` 创建后，代码**用 `model.borrow_input` 覆盖**——模型会话如果判断不能借输入内存，会自动改回 `false`。
5. **取 `image_process`**：解析成 `ImageOpParams`。
   - 若 `op_type == "Forward"`：**不使用任何前处理算子**，`preprocess = None`。这要求上游已经给到尺寸/格式合适的图；`exec` 会走一个直接的 `image_forward` 分支，不能指望它替你裁图换色。
   - 否则从 `ImageOpRegistry` 按 `op_type` 构造算子（比如 `CropResize`），把 `device` 塞进参数。
   - 若 `borrow_input == false`，自己申请一个内存池：大小是 `batch_size * 模型单样本输入字节数`；如果借得到模型输入内存，就不需要额外池子。
6. **算三个节点 ID**：普通名字、`main_graph::名字`、`MainGraphInference::名字` 都转成数字地址存起来（见后面选目标时的 `filtered_nodes` 判断）。
7. **初始化**：`Batching::new(batch_size)`、`TimeoutScaler::new(...)`。

### 注意：多个 `device` 不是同一个东西

看火焰测试的配置：

```toml
device="cuda"                 # 节点/前处理这一层用
[nodes.params.image_process]
device = "cuda"               # 图像算子用
[nodes.params.model_params]
device="lite_cuda"            # 模型会话用
postprocess_device = "host"   # 后处理在 host 上算（测试里有）
```

它们在不同位置被消费，**不要根据某一个字段推断整条链路都在同一设备上**。

**先把创建一次和每帧执行分开。** 假如同一个实例连续收了 100 帧，不能因为看到了 100 次 exec，就推测模型文件从硬盘读了 100 次。new 负责把名字、参数和要调用的组件准备好。exec 反复用它们处理新输入，所以组批队列有机会记住上一次还没凑齐的样本。若配置创建多个副本，要先确认正在看的两条日志是否来自同一个实例。

阅读成员变量时，把 `self` 读成“当前这个实例”。`self.batching` 是这个实例记着的队列，`let items = ...` 则是这一次刚选出的目标。遇到等待时，先在纸上画出队列，再标记这次调用还握着哪一帧的读锁。

## 3. 第二次停下：读接收表达式（`exec` 前半段）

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
```

</details>

先把这段长串调用翻译成伪代码：

```text
根据缓存是否为空，决定本次最多等多久（timeout）
尝试接收一封信
  拿到且 skipped → 原样发出去，结束本轮
  拿到正常帧：
      拿读锁，从 frame.items 里筛出：
        类别在 class_names 中，且 filtered_nodes 不包含本节点的三个地址
      收集它们的 item_id，释放读锁
      列表为空 → 把帧原样发出去，不推理
      列表非空 → 放入 batching，暂不发送
      flush = false
  没拿到（超时/暂空）→ flush = true，尝试把攒着的尾巴处理掉
```

两个关键细节：

- **`.ok().flatten()`**：把"接收出错"的 `Err` 和"当前没消息"的 `None` 汇到同一条 `else` 分支——都当作"这次没收到，可以 flush 尾部"。
- **`.send(...).await.ok()`**：发送失败被忽略，`exec` 仍然返回 `Ok(())`。所以**函数返回成功不能证明下游收到了帧**。

### 把筛选条件翻译成表

假设我们换成一个只处理 `person` 的属性节点：

| item_id | category | `filtered_nodes` 是否含本节点地址 | 进入候选吗 | 原因 |
|---:|---|---|---|---|
| 10 | IMAGE | 否 | 否 | 类别不在 `class_names` |
| 21 | person | 否 | **是** | 类别对且没被屏蔽 |
| 22 | face | 否 | 否 | 类别不对 |
| 23 | person | 是 | 否 | 被上游/跟踪器屏蔽给了这个节点 |

于是 `push` 的内容可以读成：

```text
([21], 帧 42 的共享把手, 保留原路由信息的空信封)
  处理谁      写到哪里           怎样把信封还给下游
```

**`env.repack(())`** 把正文暂时换成空元组 `()`：信封信息（`from_addr`、`partial_id` 等）先留着，等结果处理完再 `env.repack(arc_frame)` 把帧装回去。

**图里的 timeout = 1000，为什么未必等一秒？** 打开标准库 `src/utils/timeout_scaler.rs`。这里的单位是毫秒。先看 disable_scaler，关闭动态调整时直接使用传入值。开启时，初始等待值为 40 毫秒，之后会调整。若已经攒了样本，返回的等待值还有 160 毫秒的上限。

假设某一刻动态值为 240 毫秒。队列空时本次可用 240 毫秒，有半批时取 240 和 160 中较小的 160。若新帧 30 毫秒就到了，就提前继续处理。若等待结束仍没收到，才有机会把不满一批的样本取出。这里限制的是**一次接收的等待**。之前的排队、后面的裁图和设备执行仍然要花时间，不能向用户承诺 160 毫秒内一定返回结果。

这一版还用环境变量 `PPLCORE_STD_DISABLE_TIMEOUT_SCALER` 是否存在来判断关闭开关。读到 `is_ok()` 说明它检查能否读到变量；填入字符串 0 也能读到。排查时先确认运行进程实际继承的环境。

## 4. 第三次停下：批次拿到以后

### 4.1 准备内存与逐组前处理

<details class="source"><summary>读源码 · 遍历分组并按 ID 找回目标</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 233～286 行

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

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 263～327 行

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

一步步看：

1. **算这批实际有多少个样本**：把每组选中的 `items` 数量加起来。
   - 若帧 A 有 2 人、帧 B 有 1 人，`batch_size`（这里指实际样本数）是 3，分组数是 2。
   - 注意它和节点配置里的 `batch_size`（上限）不是同一个值；这里变量名重了，属于源码里的命名习惯。
2. **准备可写内存**：`borrowed_cache` 尝试借用模型输入内存。第一次进入某组时，从内存池取一块（或用借来的），`cache_ref` 指向"下次从哪里开始写"。
3. **每组取图与原图**：拿读锁，按 `item_id` 从 `frame.items[id]` 取出 `&ItemResult`，再从 `frame.images["original_image"]` 取原图。这里用字典索引，缺失原图会直接 panic。
4. **调前处理算子**：`proc.op.proc(cache_ref, image, &items)` 返回 `Vec<Image>`，每张裁剪图带自己的 `mat` 和 `item_idx`。
5. **推进写入位置**：`cache_ref = cache_ref.sub(items.len() * block_size)`，每张图占 `block_size` 个元素（`target_shape` 三维乘积）。
   - 若每张占 12 个元素，A 组两张用掉前 24 个，B 组从第 24 个开始。
6. **没有前处理（Forward）**：直接按目标 ID 生成对应 `Image`，走 `image_forward`（标记为 unsafe）。

### 4.2 交给模型、然后发帧

<details class="source"><summary>读源码 · 生成 BatchInput、运行和发送</summary>

**S · pplcore-std 0.6.65**　`src/nodes/sync_inference.rs` 第 318～378 行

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

1. `data` 把每组处理好的图片列表和对应帧收集起来，转换成引用列表交给 `BatchInput`。
2. `self.model.exec(&batch).await?` 做**推理 + 模型后处理**：
   - 内部会按实际字节数选择 `ModelSession` 档位；
   - 调用后端执行；
   - 最后调用 `Filler::fill` 把结果写回 `frame.items`；
   - 返回值 `inf_batch_size` 是**选中的会话档位**，不是检出框数。
3. 内层 `while let Some(...) = self.batching.pop()`：
   - 只有"所有选中的目标都已经被划进某一批并推完"的**完整帧**才能被 pop 出来并发送；
   - 一帧有 5 个人、`batch_size=3` 时：第一批推 A1-A3，A 还没完整→不发；第二批推 A4-A5，A 完整→pop 发 A。
4. 外层 `while let Some(batch) = self.batching.get_batch(flush)`：一次 `exec` 里可能连续处理多个批次（比如积压了很多帧）。
5. 最后 `flush` 分支把剩余的完整帧全部发走，并断言队列为空。

> **💡 这一章最重要的一句：**  
> **`get_batch` 只是"划走一批样本"，`pop` 才是"把完整帧发走"。** 骨架用 `Batching` 把"按样本凑批"和"按完整帧发送"这两件事分开了。

## 5. 一张帧的时间线（纸笔推演）

设 `batch_size=3`，帧 A 选了 5 个目标，帧 B 选了 1 个目标，帧 A 先到：

| 时刻 | 动作 | 队列里 | `get_batch` | `pop` 发出 |
|---|---|---|---|---|
| t1 | 收 A，push | A(5) | — | — |
| t2 | 凑够 3 | A 剩 2 | 取 A1 A2 A3 | 无（offset=3 < 5，A 未完成）|
| t3 | 收 B，push | A(2)+B(1) | 取 A4 A5 B1 | 先发 A（offset=6≥5），再发 B |
| t4 | 等下一帧 | 空 | — | — |

如果 B 一直不来：

| 时刻 | 动作 | 结果 |
|---|---|---|
| 等到超时 | 没收到信，`flush=true` | `get_batch(true)` 把剩下的 A4 A5 取走（不够一批也取）|
| 推理完成 | — | pop 发出完整的 A |

> 去[动手实验室](lab.md)一步步点"下一步"，亲眼看这三个计数怎么变。

## 6. 四个"我明明配了为什么没生效"的排查

| 现象 | 优先看哪里 | 原因 |
|---|---|---|
| 模型好像完全没跑 | `image_process.class_names` 是否包含帧里已有目标的类别；`filtered_nodes` 是否屏蔽了本节点 | 选不到目标 → `items.is_empty()` → 原样转发 |
| 调低模型阈值也没框 | 是否真的执行了推理；`model_params.score_thresh` 在解码哪一步起作用 | 没推理的话调阈值无用；推理了可能在解码阶段被先筛掉 |
| 一帧有 5 个人只回了 2 个人的结果 | 是否把 `get_batch` 的一次批当成完整帧 | 帧要等所有目标都推完才 `pop`；要等下一批或超时 flush |
| 所有目标都拿到第一张裁剪图 | `cache_ref` 偏移、`item_idx`、batch 下标 | 写入偏移或归属映射错了 |

## 7. 自测

1. 帧里只有 `IMAGE` 目标，而节点 `image_process.class_names=["person"]`，这次 `exec` 会做什么？
2. 一帧有 5 个 person，`batch_size=3`，这批人需要几次模型调用？帧什么时候被发走？
3. 接收一封信超时后，`flush` 变成 `true` 意味着什么？会凭空造出一个不存在的目标吗？

<details><summary>参考答案</summary>

1. 筛选结果 `items` 为空，节点把帧用 `env.repack(arc_frame)` 原样发给下游，不执行模型。
2. 需要 2 次模型调用：第一批 3 个、第二批 2 个。只有 5 个都推完后（第二批完成时）才 pop 发出完整帧；如果后面没有新帧，超时 `flush=true` 会触发尾批处理再发。
3. 意味着尝试把缓存里不足一批的尾部也取出来处理（`get_batch(true)`）。它只处理已经存在的样本，不会凭空增加目标；`batch_size` 只是容量上限。

</details>
