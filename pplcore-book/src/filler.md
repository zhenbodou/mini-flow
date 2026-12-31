# Filler 怎样把一行数字交还给正确的人

> **🎯 本章目标**  
> 模型一次可能处理跨帧、跨人的多张图，输出是一个展平的大张量。**第 3 行结果到底属于帧 A 的目标 21、帧 A 的目标 24，还是帧 B 的目标 15？** 读完这一章你要能回答：  
> 1. 进入模型前，哪些信息被保留下来用于"认领"结果？  
> 2. `Filler` 接口有哪几个入口？`fill_frame` 和 `fill_item` 分别干什么？  
> 3. 默认 `fill` 的两遍循环是怎么按行切分输出的？  
> 4. 为什么有的模型会改 `frame.items`（增加目标），有的模型只改已有目标？

在[四道工序](four_steps.md)里，三个分数来自同一张图的三个位置，所以要先判断画几个框。下面的例子换成分类任务，三行答案分别属于三张人脸小图。此时第一件事变成找对每张小图的主人。如果第二个人的分数写给了第三个人，即使模型全答对，应用展示的结果仍然会错。

## 1. 先看问题：3 行输出，谁是主人？

假设两帧里有三张人脸小图，模型执行一次，返回一个 3×2 的分类分数数组：

```text
帧 A → [图 a，item_id=21] [图 b，item_id=24]
帧 B → [图 c，item_id=15]

展平后的行     输出示例          应该回填到
0             [0.9, 0.1]       A.items[21]
1             [0.2, 0.8]       A.items[24]
2             [0.6, 0.4]       B.items[15]
```

模型只认识"第 0 行、第 1 行、第 2 行"，它不知道 `item_id`，也不知道帧号。**桥梁是在进模型之前就铺好的：**

| 进模型前保留下来的 | 谁带的 | 回答的问题 |
|---|---|---|
| `BatchInput.data` 的分组结构 | `SyncInference` / `AsyncInference` | 哪些图属于同一帧、按什么顺序展平 |
| 每张图的 `Image.item_idx.idx` | 前处理算子（`CropResize` 等） | 这张图来自哪个 `item_id` |
| `datas` 里对应的 `ArcFrameResult` | 组批 | 结果写回哪一帧 |
| 排列顺序 | `data` 的构建顺序 | 第几行对应哪张图 |

> **🏭 打个比方：**  
> 模型像一个不看名字只按序号出餐的食堂窗口；`BatchInput` 是排队单（第 0 个是谁、第 1 个是谁），`Image.item_idx` 是每个托盘上贴着的小票（来自哪位顾客）。Filler 拿着排队单和托盘小票，把每份餐送到正确的人手里。

## 2. Filler 接口：三个入口

<details class="source"><summary>读源码 · Filler 接口的三个入口</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 33～65 行

```rust,ignore
pub trait Filler: Sync {
    /// 返回当前 Filler 会写入 ItemResult 的分类域和回归域，供并发安全的推理图片转储精确筛选结果。
    #[cfg(feature = "image_rs")]
    fn inference_dump_domains(&self, _tag: &str) -> (Vec<String>, Vec<String>) {
        // 非分类 Filler 默认没有需要声明的域，避免要求所有现有模型实现额外方法。
        (Vec::new(), Vec::new())
    }

    /// 返回已处理输出的偏移量
    #[allow(unused_variables)]
    fn fill_frame(
        &self,
        result_view: &ResultView,
        mat: &BlobProxy<f64>,
        frame_result: &mut FrameResult,
        bind_id: usize,
    ) -> usize {
        0
    }

    #[allow(unused_variables)]
    fn fill_item(
        &self,
        result_view: &ResultView,
        mat: &BlobProxy<f64>,
        tag: &str,
        item_result: &mut ItemResult,
        frame_height: usize,
        frame_width: usize,
    ) {
    }

    async fn fill<'a>(
```

</details>

用大白话解释每个方法：

| 方法 | 谁重写它 | 做什么 |
|---|---|---|
| `fill_frame(...)` | **检测类 Filler** | 根据模型输出，在 `FrameResult` 上**新增若干个 ItemResult**；返回它消耗了多少行输出（偏移量） |
| `fill_item(...)` | **属性/关键点/分类类 Filler** | 不改 `items` 的数量，只根据模型输出往**已经存在的 `ItemResult`** 上写字段（属性、关键点等） |
| `fill<'a>(output_list, datas)` | 默认实现；特殊模型可重写 | 总调度：把输出视图切片、拿写锁、两遍调用 `fill_frame` / `fill_item` |

参数含义：

- `result_view: &HashMap<&str, ArrayViewD<f32>>`：**输出名 → 当前这一步对应的数组切片**（已经按帧/图片切好的，不是整批）。
- `mat`：坐标变换矩阵（模型图 ↔ 原图），用于把框/关键点搬回原图。
- `frame_result` / `item_result`：要写回的帧 / 目标（可改）。
- `bind_id`：来源目标 ID（例如整图检测时，来源是 `IMAGE` 目标 10；`bind_item` 开启时用它写 binds）。
- `frame_height` / `frame_width`：原图尺寸，用于归一化或坐标换算。
- `tag`：`item_idx.tag`，用于区分不同来源（默认空串）。

## 3. 默认 `fill` 的两遍循环

<details class="source"><summary>读源码 · 默认 fill 准备数组和写锁</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 65～108 行

```rust,ignore
async fn fill<'a>(
    &self,
    mut output_list: OutputList<'a>,
    datas: &[(Vec<&'a Image>, &'a ArcFrameResult)],
) {
    if output_list.is_empty() || output_list[0].2 == 0 {
        return;
    }

    let output_list = output_list
        .iter_mut()
        .map(|(name, shadow, size)| {
            shadow.to_host();
            let tensor = shadow.origin();
            (name, tensor.cast(mpp::DType::float32()), size)
        })
        .collect::<Vec<_>>();

    let output_list = output_list
        .iter()
        .map(|(name, tensor, size)| {
            let ndarray = tensor.sync_to_array().wait().unwrap();
            (name, ndarray, size)
        })
        .collect::<Vec<_>>();

    let mut results_view = HashMap::new();
    let mut offset = 0;
    for (datas, frame) in datas {
        if datas.is_empty() {
            continue;
        }

        let mut frame = frame.write().await;
        let (frame_height, frame_width) = {
            let image = frame.images.get("original_image").unwrap();
            (image.height, image.width)
        };
```

</details>

<details class="source"><summary>读源码 · 两遍遍历、切片与偏移</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 109～170 行

```rust,ignore
        let mut datas_size = 0;
        for data in datas.iter() {
            for (k, v, &&mut size) in output_list.iter() {
                results_view.insert(
                    k.as_str(),
                    v.slice_axis(
                        Axis(0),
                        Slice {
                            start: (offset + datas_size) as _,
                            end: Some(size as _),
                            step: 1,
                        },
                    ),
                );
            }
            let item_idx = data
                .item_idx
                .as_ref()
                .expect("preprocessed image should have item_idx")
                .idx;
            let data_size = self.fill_frame(&results_view, &datas[0].mat, &mut frame, item_idx);
            datas_size += data_size;
        }
        if datas_size == 0 {
            // 如果fill_frame没有新增items，假定输出的layout非平铺
            // 目前没有办法获知平铺输出时，每帧输出的长度
            datas_size = datas.len();
        }
        let data_span = datas_size / datas.len();

        for (i, data) in datas.iter().enumerate() {
            for (k, v, _) in output_list.iter() {
                results_view.insert(
                    k.as_str(),
                    v.slice_axis(
                        Axis(0),
                        Slice {
                            start: (offset + i * data_span) as _,
                            end: Some((offset + (i + 1) * data_span) as _),
                            step: 1,
                        },
                    ),
                );
            }

            if let Some(item_idx) = &data.item_idx {
                self.fill_item(
                    &results_view,
                    &data.mat,
                    &item_idx.tag,
                    frame.items.get_mut(&item_idx.idx).unwrap(),
                    frame_height,
                    frame_width,
                );
            }
        }

        offset += datas_size;
    }
}
```

</details>

默认 `fill` 像工厂的"分拣台"，分几步：

### 第 0 步：提前退出与准备可读数组

- `output_list.is_empty() || output_list[0].2 == 0`：没有输出或第一维是 0，直接返回。
- `shadow.to_host()`：确保输出在主机可读；`tensor.cast(float32)` 转成 f32；`sync_to_array().wait()` 变成 `ndarray` 数组。
- 之后 `results_view` 就是"输出名 → 数组"的字典，供 Filler 用列号/行号读取。

### 第 1 步（第一遍）：`fill_frame` 处理新增目标

`for (datas, frame) in datas` 遍历**每个帧分组**（`datas` 是一帧里的所有裁剪图，`frame` 是那帧）：

1. 空分组跳过；拿帧的**写锁**；从 `original_image` 读原图宽高（后续用于归一化/缩放）。
2. 对该帧里的每一张裁剪图 `data`：
   - 为每个输出修剪出一个切片，`start = offset + datas_size`，`end = Some(size)`（一直切到输出末尾），放进 `results_view`；
   - 取 `item_idx = data.item_idx.unwrap().idx`（**没有 `item_idx` 会直接 panic**）；
   - 调用 `self.fill_frame(&results_view, &datas[0].mat, &mut frame, item_idx)`。**注意传给 `fill_frame` 的是 `datas[0].mat`**（默认假设一帧内的裁剪图共享同一个源图变换矩阵）。
   - 返回值 `data_size` 是本次消耗的输出行数，累加到 `datas_size`。
3. 如果一轮下来 `datas_size == 0`（例如这是属性模型，`fill_frame` 默认返回 0，没有新增目标），代码就**假定输出是平铺布局**，把 `datas_size` 设为这一帧的图片数量 `datas.len()`。

### 第 2 步：计算每张图分多少行

```text
data_span = datas_size / datas.len()
```

接着在**第二遍**里，对第 `i` 张图（`i` 从 0 开始）把每个输出切成：

```text
[start, end) = [offset + i * data_span, offset + (i + 1) * data_span)
```

这里的 `[a, b)` 是半开区间：包含 `a`，不包含 `b`。也就是说每张图均分 `data_span` 行（默认实现假设同一组内的输出可以均分；遇到长度不一的特殊输出，需要重写 `fill`）。

### 第 3 步（第二遍）：`fill_item` 写回已有目标

对每张裁剪图：

- 取自己的 `data.mat`、`item_idx.tag`；
- `frame.items.get_mut(&item_idx.idx).unwrap()` —— 按 `item_idx.idx` 找到对应的 `ItemResult`；
- 调用 `self.fill_item(&results_view, &data.mat, &item_idx.tag, 那个目标, frame_height, frame_width)`。

全部处理完，`offset += datas_size`，进入下一帧分组。

### 用三张图走一遍

假设三张图每张占 1 行，`fill_frame` 没有新增目标（或每图只消耗 1 行）：

| 正在处理 | 组起点 `offset` | `data_span` | 组内第 `i` 张 | 第二遍切出的行区间 |
|---|---:|---:|---:|---|
| A 的图 a（item 21） | 0 | 1 | 0 | `[0,1)` 第 0 行 |
| A 的图 b（item 24） | 0 | 1 | 1 | `[1,2)` 第 1 行 |
| B 的图 c（item 15） | 2 | 1 | 0 | `[2,3)` 第 2 行 |

> **⚠️ 两个 `offset` 不是同一个东西：**  
> - `Filler` 里的 `offset` 是**模型输出数组的行偏移**（第几行结果）；  
> - `Batching.offset`（[batch.md](batch.md)）是**输入队列里已经划走多少样本**的账。  
> 同名不同物，别混。

**再做一次只有一个数字不同的实验。** 设每个样本输出两项，A 有两张小图，B 有一张。把输出先摊在纸上。

```text
下标      0    1      2    3      4    5
数值     .9   .1     .2   .8     .6   .4
归属       A 的甲       A 的乙       B 的丙
```

读完 A 应前进两行，换成数字位置就是 2 × 2 = 4。B 的第一项从下标 4 开始。如果代码每处理完一帧只前进一行，丙就会得到乙的 [.2,.8]。全批的数字个数依然正确，甚至每行加起来都等于 1。

查这种问题时故意让三张小图具有明显不同的内容，再记录「帧号、目标号、输入在批内的位置、输出行号」。只用三张相同图片无法发现顺序交换。对于每张图有很多候选位置的检测输出，先分出属于哪张图的输出切片，再去读切片里的候选行。

## 4. 两种 Filler 动作要分清

| 动作 | 谁主要用 | 对 `frame.items` 的影响 | 例子 |
|---|---|---|---|
| `fill_frame` | 检测模型 | **新增**多个 `ItemResult`（`add_normed_item`） | 火焰检测、杂物检测、人脸检测、绑定检测 |
| `fill_item` | 属性/分类/回归/关键点/OCR/分割模型 | 不改数量，**修改已有目标的字段** | 人体属性、PF、关键点、OCR、分类 |

所以：**属性模型执行后 `items.len()` 完全没变，这不代表模型没运行**——它只是往原有目标的 `classified_results` / `regressed_results` / `keypoints` 里写了东西。

## 5. 特殊情况：重写 `fill` 的模型

默认 `fill` 假设：

- 帧内多张图共享 `datas[0].mat`；
- 每张图输出长度一致（均分 `data_span`）；
- 输出能在 Host 转成 float32 数组。

有些模型不满足这些假设，就会**直接重写 `async fn fill`**，例如：

- **`DetectorAnchorBase`**：把整个 `fill` 转给 `DetectorAnchorBaseWithAnchorFile` 或 `WithoutAnchorFile`，有自己的解码/锚点/坐标变换流程（见 [decode.md](decode.md)）；
- **`GeneralBindingDet`**：同时检测主目标和绑定目标，维护 `add_items` 去重表；
- **`SoloSemantic`** 分割：处理多通道掩码。

因此：**看某个模型的输出怎么解码，先看它的 `param.json` 里 `model_type` 对应哪个结构体，再直接打开那个结构体看它的 `fill_frame` / `fill_item` / `fill` 实现。** 不要用三行分类的例子去套检测模型。

## 6. 调试：属性怎么跑到别人身上了

如果"人框是对的，属性却串人"，沿着这条链核对：

```text
1. 裁剪图 Image.item_idx.idx 是不是目标的 item_id（21 / 24 / 15）？
2. 进模型前的图片顺序和 data 分组顺序是否一致？
3. 输出张量的第 0 维是不是按样本排列（N）？
4. Filler 里的 offset / data_span 切片有没有算错？
5. fill_item 时 frame.items.get_mut(idx) 用的是 item_idx 还是别的 ID？
6. 下游过滤器读的 domain 对不对（classified_results["域"]）？
```

## 7. 自测

1. `fill_frame` 和 `fill_item` 最大的区别是什么？哪个会让 `frame.items.len()` 增加？
2. 模型输入前，`Image.item_idx` 和 `datas` 里的 `ArcFrameResult` 分别解决了什么归属问题？
3. 三张图分两帧，默认 `fill` 第二遍给每张图切哪一行？为什么用半开区间？

<details><summary>参考答案</summary>

1. `fill_frame` 可以新增目标（检测类），`frame.items.len()` 会增加；`fill_item` 只修改已有目标的字段，不改变数量。
2. `Image.item_idx.idx` 指明这张裁剪图来自哪个 `item_id`（结果写哪个目标）；`ArcFrameResult` 指明哪一帧（数据写回哪个 `frame.items` 字典）。
3. 第 0、1、2 行分别对应图 a、b、c（按 `data_span` 均分、按 `offset` 累加）；半开区间 `[start,end)` 避免相邻图片的切片重叠，`end` 正好是下一张的 `start`。

</details>
