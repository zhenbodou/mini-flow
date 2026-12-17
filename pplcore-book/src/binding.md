# 关联、关键点和对齐怎样接起来

一张图里两个人、两张脸。若分别找到分数最高的人和分数最高的脸，它们不一定属于同一人。关联模型还要回答「谁属于谁」。

```text
items[21] 人 A ── binds ── items[22] 脸 A ── 关键点 ── 对齐后的小图
items[31] 人 B ── binds ── items[32] 脸 B ── 关键点 ── 对齐后的小图
```

这是一条讲解组合方式的示意链。杂物卡没有这条人脸流程。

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
}
```

</details>


GeneralBindingDet 的实现会判断关联目标是否已有对应记录，必要时创建新 item，再把主目标与关联目标的 ID 组成一对写入 binds。读取时还要对照配置确定关系方向。不要把绑定对里的数当成 track_id。跟踪节点在满足条件时可以沿关联对把跟踪端的 track_id 与状态传给另一端，前提是代码里的跟踪类别和已有 ID 条件都满足。

## 两种常见关键点输出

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


回归方式直接输出成对数字。输入宽 200 高 100，归一化点 (0.25,0.6) 先变成 (50,60)。假设预处理是从原图 (100,50) 起裁剪、缩小到 0.5 倍，逆变换后是 (200,170)。少乘一次输入宽高，所有点都会挤到角落。

热力图方式为一个关键点提供一张响应图。先找最高响应所在的格子，再按实现做位置修正、尺度变化和坐标反算。峰值位置与峰值大小要分开看，前者告诉你点在哪里，后者提供响应强度。项目还有 keypointer.rs 的另一套实现，具体类型名见附录。

## 为什么关键点之后还要对齐

对于倾斜的人脸，矩形裁剪只知道四个边界。若模型训练时眼睛总在大致固定的位置，斜脸直接缩放仍可能影响下游属性。CropResizeAlign 结合指定点集做几何对齐，支持的模式名包括 Align81P、Align18P、Align5P。点数相同仍要核查点的排列与左右语义。

遇到「人框正确，脸属性串人」时，从原始 item_id → binds 对 → 脸的 item_idx → 对齐小图 → 结果域 → 业务过滤器读取对象逐项核对。只看一张最终全图很难看出中间哪一步换了人。
