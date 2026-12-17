# 火焰检测，一行模型输出怎样变成框

现在回到第一条主线，专看同步测试的 host、有 anchor、filter_mode=false 路径。异步测试把 postprocess_device 写成 cuda，会进入另一条实现。先别把 GPU 分支和下面这套 CPU 步骤混在一起。

<details class="source"><summary>读源码 · 同步测试中的模型契约</summary>

**S · pplcore-std 0.6.65**　`tests/01-detect-inference.rs` 第 291～314 行

```rust,ignore
batch_size=8
timeout=1000
device="cuda"
[nodes.params.image_process]
op_type="CropResize"
class_names = ["IMAGE"]
device = "cuda"
width = 1280
height = 768
[nodes.params.model_params]
axes_order = "NHWC"
model_type="DetectorAnchorBase"
model_framework="mge"
model_path="resources/models/cuda/xy_ais_fire_20230316/xy_ais_fire_20230316.mge"
device="lite_cuda"
class_names=["fire"]
anchor_num=20460
score_norm="NONE"
score_thresh={ fire= 0.5 }
nms_thresh={ fire= 0.3 }
filter_mode=false
postprocess_device = "host"
[[nodes.params.model_params.anchor_file_infos]]
name="anchors"
```

</details>

<details class="source"><summary>读源码 · 五级锚点的尺寸</summary>

**S · pplcore-std 0.6.65**　`tests/01-detect-inference.rs` 第 315～354 行

```rust,ignore
anchor_coordinate_interleave=true
[[nodes.params.model_params.anchor_file_infos.files]]
index=0
md5="3cf6b0a3a75580c4138bd1107bcaf988"
filepath="resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P3.txt"
width=160
height=96
kind=1
[[nodes.params.model_params.anchor_file_infos.files]]
index=1
md5="d76c7fc136d7622b83096b268ed9849f"
filepath="resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P4.txt"
width=80
height=48
kind=1
[[nodes.params.model_params.anchor_file_infos.files]]
index=2
md5="f2810687db5c0944c2f70a8a334ffd61"
filepath="resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P5.txt"
width=40
height=24
kind=1
[[nodes.params.model_params.anchor_file_infos.files]]
index=3
md5="0bb173f374bbe92b307293f592053ed1"
filepath="resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P6.txt"
width=20
height=12
kind=1
[[nodes.params.model_params.anchor_file_infos.files]]
index=4
md5="4312faa14d4c09dcfc78728dc7834c96"
filepath="resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P7.txt"
width=10
height=6
kind=1
[[nodes.params.model_params.output_infos]]
tensor_name="index_out"
class_names_enum = ["fire"]
anchor_config = {anchor_filename = "resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P3.txt", anchor_kind_index = 0}
```

</details>

<details class="source"><summary>读源码 · 第一张输出表怎样命名各列</summary>

**S · pplcore-std 0.6.65**　`tests/01-detect-inference.rs` 第 355～378 行

```rust,ignore
score_norm = "NONE"
filter_mode = false
[[nodes.params.model_params.output_infos.output_mapping_table]]
name="fire_score"
offset=0
[[nodes.params.model_params.output_infos.output_mapping_table]]
name="object_x1_offset"
offset=1
[[nodes.params.model_params.output_infos.output_mapping_table]]
name="object_y1_offset"
offset=2
[[nodes.params.model_params.output_infos.output_mapping_table]]
name="object_x2_offset"
offset=3
[[nodes.params.model_params.output_infos.output_mapping_table]]
name="object_y2_offset"
offset=4

[[nodes.params.model_params.output_infos]]
tensor_name = "bbox_out"
class_names_enum = [ "fire" ]
anchor_config = { anchor_filename = "resources/models/cuda/xy_ais_fire_20230316/anchors/anchor_P4.txt", anchor_kind_index = 0}
score_norm = "NONE"
filter_mode = false
```

</details>


## 一、从模型类型跳到真正的解码器

<details class="source"><summary>读源码 · 用 anchor_file_infos 分派</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/mod.rs` 第 17～48 行

```rust,ignore
impl DetectorAnchorBase {
    fn new(arg: Arg) -> Result<Self> {
        let has_anchor = !arg["anchor_file_infos"]
            .as_array()
            .unwrap_or(&vec![])
            .is_empty();
        if has_anchor {
            info!("DetectorAnchorBase using DetectorAnchorBaseWithAnchorFile");
            Ok(Self {
                filler: FillerRegistry::get("DetectorAnchorBaseWithAnchorFile", arg)?,
            })
        } else {
            info!("DetectorAnchorBase using DetectorAnchorBaseWithAnchorFile");
            Ok(Self {
                filler: FillerRegistry::get("DetectorAnchorBaseWithoutAnchorFile", arg)?,
            })
        }
    }
}

#[async_trait::async_trait]
impl Filler for DetectorAnchorBase {
    async fn fill<'a>(
        &self,
        output_list: OutputList<'a>,
        datas: &[(Vec<&'a Image>, &'a ArcFrameResult)],
    ) {
        self.filler.fill(output_list, datas).await;
    }
}

register!(DetectorAnchorBase => FillerRegistry);
```

</details>


DetectorAnchorBase 检查 anchor_file_infos 数组是否非空。有内容时取 DetectorAnchorBaseWithAnchorFile，否则取 WithoutAnchorFile。注意两条分支的日志文字在这份源码里相同，实际构造器键不同。不要只看日志猜走了哪条路。若字段缺失或格式错误，还要检查访问该配置时是否已失败。

## 二、20,460 从哪里来

Anchor 是事先准备的参考位置或框。可以先把它看成一张有行号的底表。网络针对各位置吐出分数和坐标修正量，解码器需要知道某一行对应底表里的哪一行。测试的 P3 到 P7 每个位置一种 anchor。

| 层 | 宽 × 高 | 位置数 |
|---|---|---:|
| P3 | 160 × 96 | 15,360 |
| P4 | 80 × 48 | 3,840 |
| P5 | 40 × 24 | 960 |
| P6 | 20 × 12 | 240 |
| P7 | 10 × 6 | 60 |
| 合计 | | 20,460 |

这是候选位置数。它不能告诉你有多少处着火。`output_infos` 把 tensor_name 对到对应的锚点配置，又用 output_mapping_table 指定每个属性在一行中的列号。张量名、行顺序、列语义任何一个错位，都可能导致结果异常。

<details class="source"><summary>读源码 · 行数检查、分数粗筛和位置索引</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 229～278 行

```rust,ignore
let cols = *shape.last().unwrap();
let out_tensor = out_tensor.view();
let output_arr = out_tensor.into_shape([rows, cols]).unwrap();

// filter mode
let active_rows = self.parse_active_index(output_arr, self.params.filter_mode);
let img_out_arr = output_arr.slice(s![..active_rows, ..]);

info!(
    "detector old out_arr shape: {:?}, anchor_arr shape: {:?}",
    img_out_arr.shape(),
    anchor.array.shape()
);
if !self.params.filter_mode {
    assert_eq!(
        img_out_arr.shape()[0],
        anchor.array.shape()[0],
        "anchor 文件和 output_tensor 不是一一对应的，请检查！"
    );
}
for (row, anchor_array) in img_out_arr
    .rows()
    .into_iter()
    .zip(anchor.array.rows())
    // filter score(row[0]) by sigmoid
    .filter(|(row, _)| {
        // 不过滤
        if filter_infos.is_empty() {
            return true;
        }
        // 多分类检测，任意一个开启过滤的值超过阈值就算
        filter_infos.iter().any(|v| row[v.0] >= v.1)
    })
{
    // 有 filter mode 的情况下找对应位置的 anchor
    let anchor_array = match self.params.filter_mode {
        true => {
            let x = row[[cols - 1]] as usize - 1;
            let y = row[[cols - 2]] as usize - 1;
            let index = anchor.width * y + x;
            anchor.array.row(index)
        }
        false => anchor_array,
    };

    // process rect
    let rect_offset = anchor.offsets["object_x1_offset"];
    let offset_multiplier = anchor.offset_multiplier.unwrap_or(1.0);
    let mut offset_values = [
        row[rect_offset] * offset_multiplier,
```

</details>


filter_mode=false 时，源码断言当前输出行数和对应的 anchor 行数一致，随后逐行配对。开启 filter_mode 的另一分支使用末尾两列提供的位置，减一后再按宽度计算索引。直接翻转布尔值无法替模型增加这两列。

## 三、先粗筛，再修正坐标

假设教学模型一行写成 `[0.82, -4, 3, 6, 9]`，第一列是 fire_score。只为演示，假设 offset_multiplier 为 1、无额外偏移非线性、参考行是 (104,97,194,191)。正式读取时要用真实 mapping 和 offset_norm。

```text
分数      0.82 ≥ 0.5，进入候选
左上角    (104 - 4, 97 + 3)   = (100,100)
右下角    (194 + 6, 191 + 9)  = (200,200)
模型框    (100,100,200,200)
原图框    若原图到模型图只有 2/3 缩放，则乘 1.5 得 (150,150,300,300)
```

<details class="source"><summary>读源码 · 逆矩阵与阈值所在的数值域</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 183～213 行

```rust,ignore
    x2: width,
    y2: height,
    score: Some(1.),
};
let mat = mat
    .as_ndarray()
    .and_then(|mat| {
        MatView::try_from(mat)
            .expect("mat shape is invalid")
            .invert()
    })
    .unwrap_or_else(Mat::one);

let mut rects_map = HashMap::new();
for (output_name, out_tensor) in result_view {
    let anchor = &self.output_tensor_anchors[output_name.to_owned()];

    // 拿过滤信息
    let mut filter_infos = vec![];
    let mut score_offsets = vec![];
    for name in anchor.class_names_enum.iter() {
        let thres = match self.params.score_thresh.get(name) {
            Some(thr) => match anchor.score_norm {
                Some(ScoreNorm::Sigmoid) => rev_sigmoid(*thr),
                Some(ScoreNorm::Softmax) => unimplemented!(),
                _ => *thr,
            },
            None => match &anchor.score_norm {
                Some(ScoreNorm::Sigmoid) => f32::MIN,
                Some(ScoreNorm::Softmax) => unimplemented!(),
                _ => 0.,
```

</details>

<details class="source"><summary>读源码 · 偏移量、参考行、反变换与裁边</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 275～322 行

```rust,ignore
let rect_offset = anchor.offsets["object_x1_offset"];
let offset_multiplier = anchor.offset_multiplier.unwrap_or(1.0);
let mut offset_values = [
    row[rect_offset] * offset_multiplier,
    row[rect_offset + 1] * offset_multiplier,
    row[rect_offset + 2] * offset_multiplier,
    row[rect_offset + 3] * offset_multiplier,
];
if let Some(norm) = &anchor.offset_norm {
    match norm.as_str() {
        "RELU" => {
            offset_values[0] = relu(offset_values[0]);
            offset_values[1] = relu(offset_values[1]);
            offset_values[2] = relu(offset_values[2]);
            offset_values[3] = relu(offset_values[3]);
        }
        "SMART_RELU" => {
            offset_values[0] = minus_relu(offset_values[0]);
            offset_values[1] = minus_relu(offset_values[1]);
            offset_values[2] = relu(offset_values[2]);
            offset_values[3] = relu(offset_values[3]);
        }
        _ => {
            unimplemented!()
        }
    }
}
if anchor.offset_reverse {
    offset_values[0] = -offset_values[0];
    offset_values[1] = -offset_values[1];
}
let rect = [
    offset_values[0] + anchor_array[0],
    offset_values[1] + anchor_array[1],
    offset_values[2] + anchor_array[2],
    offset_values[3] + anchor_array[3],
];
let mut push_rect = |score, key| {
    // 对回原始图片坐标
    let rect = mat.apply_rect(&Rect::from_slice(&[
        rect[0], rect[1], rect[2], rect[3], score,
    ]));
    // boundary_limit
    let rect = boundary_limit(&rect, img_rect);

    if !rect_valid(&rect) {
        warn!("reject a bad rect({:?}) for category: {key}", rect);
        return;
```

</details>

<details class="source"><summary>读源码 · 多类别时选择最终类别</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 330～365 行

```rust,ignore
// debug!("rect score: {:?}", row[[score_offsets[0]]]);
match &anchor.score_norm {
    Some(ScoreNorm::Sigmoid) => {
        if score_offsets.len() == 1 {
            push_rect(
                sigmoid(row[[score_offsets[0]]]),
                anchor.class_names_enum[0].to_owned(),
            )
        } else {
            let scores = score_offsets
                .iter()
                .map(|&offset| sigmoid(row[offset]))
                .collect::<Vec<_>>();
            let scores = Array1::from_shape_vec(scores.len(), scores).unwrap();
            let index = ndarray_stats::QuantileExt::argmax(&scores).unwrap();
            push_rect(scores[index], anchor.class_names_enum[index].to_owned());
        }
    }
    // sigmoid calculated, get argmax only
    _ => {
        let mut max_score = -f32::INFINITY;
        let mut max_score_index = 0;
        for (index, key) in anchor.class_names_enum.iter().enumerate() {
            let offset = anchor.offsets[key];
            if max_score < row[[offset]] {
                max_score = row[[offset]];
                max_score_index = index;
            }
        }

        push_rect(
            max_score,
            anchor.class_names_enum[max_score_index].to_owned(),
        );
    }
}
```

</details>


这个例子的 score_norm 为 NONE。若选择 Sigmoid，模型原始输出可能是 logit，即还没压到 0～1 的数。0.8 的概率约等于 1.386 的 logit。实现会把阈值反变换到同一尺度再比较，并在生成分数时做相应转换。不要对已经是概率的值再套一遍 Sigmoid。这个 host 分支处理 Softmax 阈值的位置还有 unimplemented!，枚举里存在该名字不代表每条分支都实现了它。

多类别时还要区分「本行有任何一列过门槛」和「最后分数最大的类别是哪一个」。这里先用 any 粗筛，再取最大分数。若各类别门槛不同，不能想当然地认为两步是同一个判断。

## 四、同一团火周围有三个框怎么办

NMS 是非极大值抑制。先按分数从高到低看框，再压掉与高分框过于重叠的低分框。IoU 是交集面积除以并集面积。两个面积为 100 的框，交集 80，并集为 100+100−80=120，IoU 约 0.667。

![同一处的两个框与远处的另一个框](nms.svg)

A 分数 0.92，B 分数 0.81，C 分数 0.70。若三者同类、A 与 B 的 IoU 为 0.667、C 在远处，门槛为 0.3，那么先留 A，压掉 B，再留 C。把 NMS 门槛改为 0.8，反而会多留一个 B。调高分数门槛和调高 NMS 门槛的直觉正好不同。

<details class="source"><summary>读源码 · 排序与大于等于比较</summary>

**S · pplcore-std 0.6.65**　`src/utils/nms.rs` 第 6～38 行

```rust,ignore
pub fn nms(rects: &[Rect], nms_threshold: f32) -> Vec<usize> {
    let mut order: Vec<_> = (0..rects.len()).collect();
    order.sort_by(|&a, &b| rects[b].score.partial_cmp(&rects[a].score).unwrap());

    let ndets = rects.len();
    let mut suppressed = vec![false; ndets];
    let mut keep = vec![];

    assert!(order.len() >= ndets);
    for i in 0..ndets {
        let n = order[i];
        if suppressed[n] {
            continue;
        }

        keep.push(n);

        for &m in order.iter().skip(i) {
            if suppressed[m] {
                continue;
            }

            let rect_m = &rects[m];
            let rect_n = &rects[n];
            let ovr = get_iou(rect_n, rect_m);
            if ovr >= nms_threshold {
                suppressed[m] = true
            }
        }
    }

    keep
}
```

</details>

<details class="source"><summary>读源码 · 单阈值、分类型阈值和未配置三种情况</summary>

**S · pplcore-std 0.6.65**　`src/utils/nms.rs` 第 123～163 行

```rust,ignore
pub fn cpu_nms(
    rects: Vec<Rect>,
    class_names: Vec<String>,
    nms_thresh: &Option<NMSThresh>,
) -> (Vec<Rect>, Vec<usize>, Vec<String>) {
    debug!("Rects num before nms: {}", rects.len());
    // nms
    let keep_indices = match nms_thresh {
        Some(NMSThresh::Single(thresh)) => nms(&rects, *thresh),
        Some(NMSThresh::Multi(thresh_map)) => {
            // multi-class nms
            let mut keep_indices = vec![];
            for (key, value) in thresh_map {
                let mut indices = vec![];
                class_names.iter().enumerate().for_each(|(i, name)| {
                    if name == key {
                        indices.push(i);
                    }
                });
                let mut single_cls_keep_ids = vec![];
                if !indices.is_empty() {
                    let mut process_rects = vec![];
                    for i in indices.iter() {
                        process_rects.push(rects[*i]);
                    }
                    single_cls_keep_ids = nms(&process_rects, *value);
                }
                let keep_ids: Vec<_> = single_cls_keep_ids.iter().map(|i| indices[*i]).collect();
                keep_indices.extend(keep_ids);
            }
            keep_indices
        }
        None => range(0, rects.len()).collect(),
    };
    let nms_rects = keep_indices.iter().map(|i| rects[*i]).collect();
    let nms_class_names = keep_indices
        .iter()
        .map(|i| class_names[*i].clone())
        .collect::<Vec<_>>();
    (nms_rects, keep_indices, nms_class_names)
}
```

</details>

<details class="source"><summary>读源码 · 回写原图框、归一化框和可选关联</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 376～398 行

```rust,ignore
debug!("Rects num before nms: {}", rects.len());
let (nms_rects, _, nms_class_names) = cpu_nms(rects, class_names, &self.params.nms_thresh);
debug!("Rects num after nms: {}", nms_rects.len());
// 拿原图的长宽来做归一化
let (image_w, image_h) = (img_rect.width(), img_rect.height());
// put items into target.items
for i in 0..nms_rects.len() {
    let normed_rect = Rect::to_norm(&nms_rects[i], image_w, image_h);
    let new_id = target
        .add_normed_item(nms_class_names[i].clone(), nms_rects[i], normed_rect)
        .item_id;

    if *PPLCORE_STD_DESCRIBE {
        let update_item = target.items.get_mut(&new_id).unwrap();
        add_detector_info(update_item, true);
    }
    if self.params.bind_item {
        target.binds.push((new_id, bind_id));
    }
}
debug!("postprocess end {:?}", target.frame_id);
// 由于模型结果已经具备了 batch_size 的维度，所以直接返回 1 作为 offset 即可
1
```

</details>


cpu_nms 的 Single 分支对整个列表一起做，Multi 分支按阈值字典的键挑出对应类别，None 分支保留全部索引。Multi 里漏写某类时要特别小心，循环只遍历字典已有的键。最后 add_normed_item 同时保存实际坐标与按原图宽高归一化的坐标。bind_item 开启时还会保存与来源目标的关系。

**读完自测**：把 score_thresh 从 0.5 改成 0.9，例中 0.82 的框在哪消失？粗筛时。此时把报警阈值改成 0.1 也无法救回它。
