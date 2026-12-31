# 关联、关键点和对齐怎样接起来

> **🎯 本章目标**  
> 画面里有两个人、两张脸。分别找到"分数最高的人"和"分数最高的脸"，它们不一定属于同一个人。本章讲三件互相配合的事：  
> 1. **关联（binds）**：谁属于谁；  
> 2. **关键点（keypoints）**：脸上的眼睛、嘴角在哪个像素；  
> 3. **对齐（align）**：根据关键点把脸摆正再送下游模型。  
> 读完你要能说清 binds 和 track_id 的区别，以及"人框对、脸属性串人"时该怎么查。

## 1. 先看整体关系

```text
items[21] 人 A ── binds ── items[22] 脸 A ── 关键点 ── 对齐后的小图
items[31] 人 B ── binds ── items[32] 脸 B ── 关键点 ── 对齐后的小图
```

这是一条讲解组合方式的示意链；城管仓的杂物卡没有这条人脸流程，但算法仓里有人脸/人体模型时会用到。

三种关系各管各的：

| 关系 | 存在哪 | 回答什么问题 | 例子 |
|---|---|---|---|
| **绑定（binds）** | `FrameResult.binds`：`(main_id, bind_id)` 对 | **同一帧里**，这张脸属于哪个人？ | `(21, 22)` |
| **跟踪（track_id）** | 每个 `ItemResult.track_id` | **跨帧**，是不是同一堆/同一个人？ | 第 42、43 帧的人都是 track 5 |
| **关键点** | `ItemResult.keypoints` | 这个目标上的特定点在哪？ | 左眼、右眼、鼻尖 |

> **⚠️ 别混：** `binds` 里存的是 `item_id` 对，**不是 `track_id`**。`item_id` 每帧重新分配，`track_id` 跨帧稳定。

## 2. 绑定模型：一次输出同时给出"人 + 脸"

绑定模型（如 `GeneralBindingDet`）的 `param.json` 里会列 `bind_relations`，告诉后处理器"哪个主类别绑定哪个从类别"。

<details class="source"><summary>读源码 · 绑定模型自己的配置</summary>

**S · pplcore-std 0.6.65**　`src/models/binding.rs` 第 31～63 行

```rust,ignore
struct Params {
    class_names: Vec<String>,
    output_names: Vec<String>,
    anchor_num: usize,
    score_thresh: HashMap<String, f32>,
    nms_thresh: Option<NMSThresh>,
    filter_mode: bool,
    anchor_file_infos: Vec<AnchorFileInfo>,
    output_infos: Vec<DetOutputInfo>,
    postprocess_device: String,
    bind_relations: Vec<(String, String, String)>,

    /// 提供需要去重的目标类型列表
    /// 开启后会拿 FrameResult 已存在同类的目标进行绑定，如果绑定到就把绑定信息留下
    /// 开启后出于可能出现状态信息（track_id 等）不一致问题不会保留任何新检出的目标
    /// 该选项默认不打开
    #[serde(default)]
    distinct_categories: Vec<String>,
    #[serde(default)]
    device_name: String,
    /// 绑定框与主类框匹配时使用的最小 IoU。
    #[serde(default = "default_bind_iou_threshold")]
    bind_iou_threshold: f32,
}

struct GeneralBindingDet {
    params: Params,
    output_tensor_anchors: HashMap<String, TensorAnchor>,
    thresh_map: HashMap<String, (f32, f32, f32)>,
    bind_relations: HashMap<String, Vec<(String, String)>>,
    is_nhwc: bool,
    no_deduplicate: bool,
}
```

</details>

把 `bind_relations` 拆开看：每个元素是 `(main_class, bind_class, level)`。初始化时会折叠成：

```text
HashMap<主类, Vec<(从类, level)>>
```

例如配置里的 JSON 可能长这样（这是算法仓模板层的写法）：

```json
{
  "model_type": "GeneralBindingDet",
  "bind_relations": [
    { "main_class": "body", "bind_class": "face", "bind_label": 0 }
  ]
}
```

生成到 TOML 时会被转成运行时结构。**用 `BindingDetectorStd` 模板生成图时才会保留 `bind_relations`；用普通 `Detector` 模板加载同一份权重，可能会把绑定参数丢掉**，导致 binds 凭空消失（见 [skill.md](skill.md)）。

### 2.1 模型输出怎么同时给主类和从类

从源码 `GeneralBindingDet::fill_frame` 可以看到（约 300～380 行）：

1. 一行输出里有主类分数 `main_score` 和 `main_ctrness`（中心度），最终分数大概是 `sqrt(score * ctrness)`；
2. 若这个 `main_class` 在 `bind_relations` 里有从类，就从**同一行**读出 `bind_{bind_class}_x1_offset` 等四个偏移量；
3. 用同一个锚点行 + 两套偏移，分别算出主类框和从类框；
4. 各自应用 `mat` 逆矩阵回原图、裁剪边界、合法性检查；
5. 各自做 NMS；
6. 对"主类框 / 从类框"的候选按 IoU 找最佳配对（要求 `IoU > bind_iou_threshold`），并用主类框去替换匹配上的从类框（注释：默认主类框更准），避免多个 face 复用同一个 body；
7. 最后把成对的主目标/从目标写入 `frame.items` 与 `frame.binds`。

### 2.2 写回：创建 item，再压一对 ID 到 binds

<details class="source"><summary>读源码 · 复用目标和写入一对 ID</summary>

**S · pplcore-std 0.6.65**　`src/models/binding.rs` 第 578～627 行

```rust,ignore
        Some(item_id) => target.items.get_mut(item_id).unwrap(),
    };

    added_items.insert(main_rect_str.clone(), item.item_id);
    item.item_id
};
match bind_rect.score > Some(0.0) {
    true => {
        let bind_item_id = if added_items.contains_key(&bind_rect_str)
            && !self.no_deduplicate
        {
            *added_items.get(&bind_rect_str).unwrap()
        } else {
            // add bind item
            let item = match prev_bind_item_id {
                None => {
                    // 开启去重就不应该留新检出的目标，否则容易出现状态信息不一致情况，比如： track_id = -1
                    if self.params.distinct_categories.contains(bind_class)
                    {
                        warn!("detected a new bind[{bind_class}] object: {:?}, skipped", bind_rect);
                        continue;
                    }

                    let normed_rect =
                        Rect::to_norm(bind_rect, image_w, image_h);
                    let item = target.add_normed_item(
                        bind_class.clone(),
                        *bind_rect,
                        normed_rect,
                    );
                    if *PPLCORE_STD_DESCRIBE {
                        add_detector_info(item, true);
                    }

                    item
                }
                // 该目标已存在，直接 get
                Some(item_id) => target.items.get_mut(item_id).unwrap(),
            };

            added_items.insert(bind_rect_str.clone(), item.item_id);
            item.item_id
        };
        // add bind
        let bind_item = (main_item_id, bind_item_id);
        target.binds.push(bind_item);
        debug!(
            "get {:?} bind {:?}: {:?}",
            main_class, bind_class, bind_item
        );
```

</details>

读法：

- 主类框和从类框都会用 `add_normed_item` 创建自己的 `ItemResult`（各有自己的 `item_id`）。
- `added_items` 用来做去重（同一坐标串只建一次 item）。
- `distinct_categories` 配的类别开启"只保留能与已有目标绑定的结果"：如果匹配不到上游已存在的目标（`prev_bind_item_id` 为 `None`），就丢弃这条新检出，避免创建一个没有对应 body 的 face（其 `track_id` 可能不一致）。
- 最后把 `(main_item_id, bind_item_id)` 压入 `target.binds`。方向是 **主在前、从在后**，读的时候要对照配置确认含义。

## 3. 跟踪时：track_id 可以沿 binds 传播

<details class="source"><summary>读源码 · 跟踪结果如何沿绑定对传播</summary>

**S · pplcore-std 0.6.65**　`src/nodes/trackers/iou_tracker.rs` 第 208～240 行

```rust,ignore
    // 每个 bind pair 独立处理，把 track 端的 track_id/track_state 复制给非 track 端。
    let modified_indices: Vec<(usize, usize, TrackState)> = {
        let frame = &*result.read().await;
        frame
            .binds
            .iter()
            .filter_map(|(id_0, id_1)| {
                let item_0 = &frame.items[id_0];
                let item_1 = &frame.items[id_1];
                let in_0 = self.process_classes.iter().any(|c| c == &item_0.category);
                let in_1 = self.process_classes.iter().any(|c| c == &item_1.category);
                match (in_0, in_1) {
                    (true, false) => Some((*id_1, item_0.track_id, item_0.track_state)),
                    (false, true) => Some((*id_0, item_1.track_id, item_1.track_state)),
                    _ => None,
                }
            })
            .collect::<Vec<_>>()
    };

    {
        let frame = &mut *result.write().await;
        for (binded_id, track_id, track_state) in modified_indices.iter() {
            let binded_item = frame.items.get_mut(binded_id).unwrap();

            if binded_item.track_id != 0 {
                panic!("should not track both item and its binded item");
            }
            binded_item.track_id = track_id.to_owned();
            binded_item.track_state = track_state.to_owned();
        }
    }
```

</details>

这段处理的是"只跟踪其中一端"的情况：

- 如果一条 `binds` 对里，一端属于跟踪器的 `process_classes`（被跟踪），另一端不在：
  - 把被跟踪端的 `track_id` 和 `track_state` 复制给另一端；
- 如果两端都被跟踪（`in_0 && in_1`），不做传播；
- 如果传播时发现另一端的 `track_id` 已经不是 0，会 `panic!("should not track both item and its binded item")`。

**意义：** 比如只跟踪 `person`，人脸没有自己的轨迹；通过 binds 传播后，脸上也带上同一个 `track_id`，下游按轨迹累计的属性/时间规则就能作用在连带的脸上。

> **注意：** 这段传播的前提是跟踪器处理了这类目标，并且 binds 关系已经在帧里。不是所有类别都会被传播。

## 4. 关键点：回归与热力图两种输出

关键点模型通常挂在检测目标上（用 `fill_item`），把每个点的 `(x, y)` 写进 `target.keypoints`。

### 4.1 回归方式：模型直接输出归一化坐标

<details class="source"><summary>读源码 · 从归一化坐标回到原图</summary>

**S · pplcore-std 0.6.65**　`src/models/keypoints/regression.rs` 第 47～81 行

```rust,ignore
// for each feature map and argmax -> convert to (x, y, 1) format
// 拿结果
let ndarray = result_view.values().next().unwrap();

// 结果映射回原图
let mat = mat
    .as_ndarray()
    .and_then(|mat| {
        MatView::try_from(mat)
            .expect("mat shape is invalid")
            .invert()
    })
    .unwrap_or_else(Mat::one);

let input_height = self.params.input_shape.height as f32;
let input_width = self.params.input_shape.width as f32;

let shape = ndarray.shape();
let num_points = shape.iter().product::<usize>() / 2;
let ndarray = ndarray.view().into_shape((num_points, 2_usize)).unwrap();

let x = ndarray.slice(s![.., 0]).map(|v| v * input_width);
let y = ndarray.slice(s![.., 1]).map(|v| v * input_height);

let mut new_x = vec![];
let mut new_y = vec![];

for (i, j) in x.into_iter().zip(y.into_iter()) {
    let (tmp_x, tmp_y) = mat.apply(i as f64, j as f64);
    new_x.push(tmp_x as f32);
    new_y.push(tmp_y as f32);
}

let x = Array::from_vec(new_x);
let y = Array::from_vec(new_y);
```

</details>

步骤：

1. 把输出数组按 `(num_points, 2)` 排成每个关键点一对数；
2. `x * input_width`、`y * input_height`：模型给的是相对模型输入图的 0～1 坐标，乘输入宽高变成像素；
3. 乘 `mat` 的逆矩阵 `mat.apply(x, y)`：从模型图坐标搬回原图坐标；
4. 一起打包成 `Keypoints { tags, coordinates, scores }`，写入 `target.keypoints`。

**手算例子：** 输入宽 200 高 100，模型给出归一化点 `(0.25, 0.6)`：
- 乘输入尺寸：`(0.25×200, 0.6×100) = (50, 60)`（模型图坐标）；
- 若预处理是从原图 `(100, 50)` 起裁剪、缩小到 0.5 倍，则逆变换先除以 0.5 再加起点：`(50/0.5 + 100, 60/0.5 + 50) = (200, 170)`。
- **少乘一次输入宽高，所有点都会挤到角落**；漏加裁剪起点，所有点会偏到左上。

### 4.2 热力图方式：每个关键点一张响应图

<details class="source"><summary>读源码 · 热力图入口</summary>

**S · pplcore-std 0.6.65**　`src/models/keypoints/heatmap.rs` 第 102～137 行

```rust,ignore
fn fill_item(
    &self,
    result_view: &super::super::ResultView, // 当前 item 的结果 (1, len(output_mapping_table), 3)
    mat: &BlobProxy<f64>,                   // 仿射矩阵
    _: &str,                                // item id
    target: &mut ItemResult,                // 当前 item
    _: usize,
    _: usize,
) {
    // for each feature map and argmax -> convert to (x, y, 1) format
    // 拿结果
    let ndarray = result_view.values().next().unwrap().view();

    // 结果映射回原图
    let mat = mat
        .as_ndarray()
        .and_then(|mat| {
            MatView::try_from(mat)
                .expect("mat shape is invalid")
                .invert()
        })
        .unwrap_or_else(Mat::one);

    // ndarray.shape:
    //  - (N, num_points, H, W)
    //  - (N, num_points, HxW)
    //  - (N, H, W, num_points)
    //  - (N, HxW, num_points)
    let shape = ndarray.shape().to_vec();
    let (batch_size, num_points, heatmap_h, heatmap_w) = match self.axes_order {
        AxesOrder::NCHW => match shape.len() {
            3 => {
                let target_height = self.params.input_shape.height / 4;
                let target_width = self.params.input_shape.width / 4;
                assert_eq!(
                    target_height * target_width,
                    shape[2],
                    "keypoints scale size != 4，请不要转换出 shape.len() == 3 的版本"
                );
                (shape[0], shape[1], target_height, target_width)
            }
            4 => (shape[0], shape[1], shape[2], shape[3]),
            _ => unreachable!(),
        },
```

</details>

<details class="source"><summary>读源码 · 找热力图峰值的实现</summary>

**S · pplcore-std 0.6.65**　`src/models/keypoints/heatmap.rs` 第 387～414 行

```rust,ignore
fn get_max_preds(
    batch_heatmaps: &ArrayView4<f32>,
    indexes_set: &HashSet<usize>,
) -> (Array3<f32>, Array3<f32>) {
    let shape = batch_heatmaps.shape();
    let (batch_size, total_points, active_points, width) =
        (shape[0], shape[1], indexes_set.len(), shape[3] as f32);

    let mut indexes = vec![];
    let mut maxvals = vec![];

    for row in batch_heatmaps.axis_iter(Axis(0)) {
        for (index, row) in row.axis_iter(Axis(0)).enumerate() {
            if total_points != active_points && !indexes_set.contains(&index) {
                continue;
            }
            let (y, x) = row.argmax_skipnan().unwrap();
            maxvals.push(row[[y, x]]);
            indexes.push((y as f32) * width + x as f32);
        }
    }

    let indexes = Array3::from_shape_vec((batch_size, active_points, 1), indexes).unwrap();
    let maxvals = Array3::from_shape_vec((batch_size, active_points, 1), maxvals).unwrap();

    let mut preds = concatenate![Axis(2), indexes, indexes];
    preds.slice_mut(s![.., .., 0]).mapv_inplace(|v| v % width);
    preds
```

</details>

热力图方式理解起来很直观：

- 每个关键点有一张"响应图"（heatmap），图上每个格子的数值表示"关键点在这里的可能性"；
- 找每张图最大值所在的格子 `(y, x)`（`argmax_skipnan` 会跳过 NaN）；
- 峰值位置 `(y, x)` 告诉你点在哪，峰值 `maxval` 提供置信度（两者分开看）；
- 位置还要按特征图下采样倍数换算回输入图坐标（源码里 `H/4` 注释暗示常见 4 倍下采样），再乘逆矩阵回原图。

代码里兼容了多种 shape 排列（NCHW/NHWC、展平/不展平），以及 `indexes_set` 用来只取部分关键点。具体类型名见 [index-src.md](index-src.md)（还有 `keypointer.rs` 的另一套实现）。

**一张热力图怎样给出一个点？** 想象下面是左眼对应的一个输出通道。数越大，模型越倾向这个位置。

```text
         列0   列1   列2
行0      0.1   0.2   0.1
行1      0.0   0.3   0.9
```

找到最大数 0.9，行号为 1，列号为 2，所以通常写作 (x=2,y=1)。0.9 是峰值，不能拿它当坐标。如果把六个数摊平，最大值的下标是 5，用 5 除以每行的 3，商 1 是行号，余数 2 是列号。

这只是热力图上的格子。若约定每格对应输入的 4 × 4 小块，并取小块中心，示例点就是 (2 × 4 + 2, 1 × 4 + 2) = (10,6)。实际代码是否加半格、是否再修正峰值要看模型约定。然后还要从模型输入退回裁剪区域，最后回到原图。对齐时左眼、右眼、鼻尖的顺序也要相符，顺序错了，即使每个点都找得很准，脸也可能被转错方向。

## 5. 为什么关键点之后还要对齐

对于倾斜的人脸，矩形裁剪只知道四个边界。如果模型训练时眼睛总在大致固定的位置，斜脸直接缩放可能影响下游属性。

`CropResizeAlign` 就是"用关键点做几何对齐"的前处理算子：

- 配置里的 `align_mode` 支持 `Align81P`、`Align18P`、`Align5P`（对应不同点数/布局的对齐方案）；
- 它读取 `item.keypoints`，**没有关键点的目标直接跳过**（源码里 `let Some(kps) = item.keypoints.as_ref() else { continue; };`）；
- 根据关键点估计仿射变换，把脸/旋转目标对齐到标准姿态，再输出到固定尺寸；
- 点数相同也要核对点的**排列顺序和左右语义**（左眼和右眼不能互换，否则对齐会翻转）。

## 6. 排查："人框正确，脸属性却串人"

从源头一格格核对，不要只看最终全图：

```text
1. 原始目标的 item_id（21 和 31）
2. frame.binds 里是不是配对了 (21,22) 和 (31,32)？方向对不对？
3. 人脸目标的 item_idx 指向哪个 item_id？（裁剪图上的 idx）
4. 对齐/裁剪后的图是不是那张脸（不是另一张）？
5. 属性模型的 fill_item 写到了 frame.items[哪个 id]？域名字对不对？
6. 业务过滤器读的是哪个 item 的哪个域？
7. 跟踪传播：是不是靠 binds 把 track_id 传给了脸？如果两端都被跟踪会不会 panic？
```

## 7. 自测

1. `binds` 存的是 `item_id` 对还是 `track_id` 对？和跟踪传播有什么关系？
2. 关键点回归模型输出归一化点 `(0.25, 0.6)`，输入 200×100，预处理从原图 `(100,50)` 裁剪并缩小 0.5 倍，原图点是多少？
3. 热力图模型每个关键点输出的是什么？峰值位置和峰值大小各代表什么？
4. 为什么用普通 `Detector` 模板加载绑定模型可能会丢失 binds？

<details><summary>参考答案</summary>

1. 存的是同帧的 `item_id` 对 `(main_id, bind_id)`；跟踪器可以沿 binds 把被跟踪端的 `track_id`/`track_state` 复制给未跟踪端。
2. `(0.25×200, 0.6×100) = (50,60)`；逆变换除以 0.5 得 `(100,120)`，加回裁剪起点 `(100,50)` 得 `(200,170)`。
3. 输出一张响应图（heatmap）；峰值位置 `(x,y)` 是该关键点最可能在的位置，峰值大小是响应强度/置信度。
4. 普通 `Detector` 模板生成图时不会写出 `bind_relations` 等绑定参数，运行时 `params.bind_relations` 为空，自然就不会建立 binds；要用 `BindingDetectorStd` 模板。

</details>
