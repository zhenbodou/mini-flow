# 输出布局、无锚点与分离输出

上一章默认一行里能同时读到分数和四个位置修正量。面对新模型，先写出输出清单：每个 tensor 的名字、shape、dtype、哪一维是属性、每列的业务含义。模型输入是 NHWC 不能推出所有输出也都是 NHWC。

## N、M、C 中的 M 是什么

假设 N=1，一张特征图高 2 宽 3，每个位置 5 个属性。位置一共有 M=6。想执行逐行解码，最好能用「第几个位置、第几个属性」访问数据。

```text
NCHW       [1,5,2,3]
合并 H W   [1,5,6]   NCM
交换视图轴  [1,6,5]   NMC
```

<details class="source"><summary>读源码 · 用步长视图改变访问方式</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 55～78 行

```rust,ignore
///
/// NCHW is first flattened to NCM, then the channel and spatial axes are
/// exchanged. The returned NMC view is strided: each row is one spatial
/// position and each column is one detector output attribute.
fn nchw_to_nmc_view<'a>(tensor: ArrayViewD<'a, f32>) -> ArrayViewD<'a, f32> {
    let tensor = match tensor.ndim() {
        4 => {
            let shape = tensor.shape();
            let (batch, channels, spatial) = (shape[0], shape[1], shape[2] * shape[3]);
            tensor
                .into_shape(IxDyn(&[batch, channels, spatial]))
                .expect("NCHW detector output should be contiguous")
        }
        3 => tensor,
        _ => unreachable!(
            "unknown postprocess for output tensor shape: {:?}",
            tensor.shape()
        ),
    };

    tensor.permuted_axes(IxDyn(&[0, 2, 1]))
}

impl DetectorAnchorBaseWithAnchorFile {
```

</details>

<details class="source"><summary>读源码 · 作者怎样验证视图与原始存储的关系</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 804～829 行

```rust,ignore
#[test]
fn nchw_output_is_exposed_as_zero_copy_nmc_rows() {
    let nchw = Array::from_shape_vec((1, 3, 2, 2), (0..12).map(|value| value as f32).collect())
        .unwrap();

    let nmc = nchw_to_nmc_view(nchw.view().into_dyn());
    assert_eq!(nmc.shape(), &[1, 4, 3]);
    assert_eq!(nmc.as_ptr(), nchw.as_ptr());
    assert!(!nmc.is_standard_layout());

    let rows = nmc
        .slice_axis(
            Axis(0),
            Slice {
                start: 0,
                end: Some(1),
                step: 1,
            },
        )
        .into_shape([4, 3])
        .unwrap();

    assert_eq!(rows.row(0).to_vec(), vec![0., 4., 8.]);
    assert_eq!(rows.row(1).to_vec(), vec![1., 5., 9.]);
    assert_eq!(rows.row(2).to_vec(), vec![2., 6., 10.]);
    assert_eq!(rows.row(3).to_vec(), vec![3., 7., 11.]);
```

</details>


想象原存储先连续放六个分数，再放六个 x1。逻辑上第一个位置的分数和 x1 是邻列，物理位置却相隔六个元素。交换轴后的视图可以通过步长访问，不一定需要重新复制整块数据。代价是不能随意假定每一行物理连续。源码对四维展平还有连续性前提。

## 三种输入给解码器的形式

| 输出长相 | 在本项目优先查看 | 先验证什么 |
|---|---|---|
| 有锚点，分数与偏移在同一行 | DetectorAnchorBaseWithAnchorFile | 每层位置数、列号、锚点顺序 |
| 模型已经给出框和分数 | DetectorAnchorBaseWithoutAnchorFile | 实际 bbox 行含义、类名、坐标尺度 |
| 分数和框各在不同输出 | IndividualDetectorAnchorBase | 每一对 tensor 的空间位置数量和排列顺序 |

<details class="source"><summary>读源码 · 无锚点分支怎样读取分数</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_without_anchor_file.rs` 第 116～150 行

```rust,ignore
    .idx;

// 投影矩阵 Blob -> Mat
let mat = data
    .mat
    .as_ndarray()
    .and_then(|mat| {
        MatView::try_from(mat)
            .expect("mat shape is invalid")
            .invert()
    })
    .unwrap_or_else(Mat::one);

let mut rects_map: HashMap<String, Rects> = HashMap::new();
for bbox in bbox_list[batch_index].iter() {
    let class_name = &self.params.class_names[bbox[5] as usize];
    if let Some(score_thres) = self.params.score_thresh.get(class_name) {
        if bbox[4] > *score_thres {
            let rects = rects_map.entry(class_name.to_string()).or_default();
            let rect = Rect::from_xyxy(bbox[0], bbox[1], bbox[2], bbox[3], bbox[4]);
            let rect = mat.apply_rect(&rect);
            if !rect_valid(&rect) {
                warn!("reject a bad rect({:?}) for category: {class_name}", rect);
                continue;
            }
            rects.push(rect);
        }
    }
}
let mut rects = vec![];
let mut class_names = vec![];
for (key, value) in rects_map {
    value.iter().for_each(|&v| {
        rects.push(v);
        class_names.push(key.clone());
```

</details>

<details class="source"><summary>读源码 · 分开收集两种输出再配对</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/individual_detector_anchor_base.rs` 第 119～148 行

```rust,ignore
let mut score_tensors = vec![];
let mut rect_tensors = vec![];

for output_info in self.params.output_infos.iter() {
    let first_name = &output_info.output_mapping_table[0].name;
    if first_name == "centerness" || first_name == "objectness" {
        continue;
    }

    match first_name.ends_with("_offset") {
        true => {
            rect_tensors.push((output_info, &result_view[output_info.tensor_name.as_str()]))
        }
        false => score_tensors
            .push((output_info, &result_view[output_info.tensor_name.as_str()])),
    }
}

assert_eq!(rect_tensors.len(), score_tensors.len());

for ((score_info, score_tensor), (rect_info, rect_tensor)) in
    score_tensors.iter().zip(rect_tensors.iter())
{
    let anchor: &TensorAnchor = &self.output_tensor_anchors[&rect_info.tensor_name];

    // 拿过滤信息
    let mut filter_infos = vec![];
    let mut score_offsets = vec![];
    for (offset, name) in self.class_names_enum.iter().enumerate() {
        let thres = match self.params.score_thresh.get(name) {
```

</details>

<details class="source"><summary>读源码 · 重排后检查每层是否对齐</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/individual_detector_anchor_base.rs` 第 171～184 行

```rust,ignore
};
let cols = *rect_shape.last().unwrap();
let rect_tensor = rect_tensor.view();
let rect_arr = rect_tensor.into_shape([rows, cols]).unwrap();

let score_shape = score_tensor.shape();
let cols = *score_shape.last().unwrap();
let score_tensor = score_tensor.view();
let score_arr = score_tensor.into_shape([rows, cols]).unwrap_or_else(|_| panic!("score 和 rect tensor feature map 没对齐，请检查 param.json 顺序，rect shape: {rect_shape:?}, score shape: {score_shape:?}"));

for ((row, scores), anchor_array) in rect_arr
    .rows()
    .into_iter()
    .zip(score_arr.rows().into_iter())
```

</details>


Individual 路径会看映射表首个名字是否以 _offset 结尾，再将两组按顺序配对。两边各五个 tensor 只能证明数目一样。若把 P3 的分数配上 P4 的框，行数可能不等；如果恰好相同，仍要确认空间位置含义。形状正确、没有 panic 并不证明框就是对的。

另一处细节是无锚点示例里可看到严格大于门槛的判断，而上一章粗筛用大于等于。设计边界测试时，把略低、恰好相等、略高三组都放进去。
