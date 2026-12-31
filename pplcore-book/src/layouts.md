# 输出布局、无锚点与分离输出

> **🎯 本章目标**  
> 上一章默认"一行里同时有分数和四个位置修正量 + 有锚点文件"。现实中的模型输出格式五花八门。读完这一章你要能：  
> 1. 看懂 `NCHW` → `NCM` → `NMC` 的零拷贝视图变换；  
> 2. 区分三类检测模型（有锚点 / 无锚点 / 分数框分离）分别用哪个 Filler、怎么读；  
> 3. 知道 `output_format` 默认是 NHWC 这个坑，以及为什么形状对上了也不代表解码正确。

## 1. 面对新模型，先列一张输出清单

不要一上来就翻代码。先写清楚：

| 项目 | 从哪看 | 例子 |
|---|---|---|
| 每个输出 tensor 的名字 | `param.json` 的 `outputs` / `output_infos[].tensor_name` | `post_process_out`、`index_out`、`bbox_out` |
| 每个 tensor 的 shape 和 dtype | 模型文件元数据、`debug_mode` 存的 `.npy`、monitor 的输入输出信息 | `[1, 20460, 6]` f32 |
| 哪一维是属性（最后一维？第一维？） | 对照 `output_mapping_table` 或模型文档 | 最后维 = 每行属性 |
| 每列的业务含义 | `output_mapping_table` | 分数字段、x1/y1/x2/y2 偏移 |
| 输出布局 | `output_infos[].output_format` | `NHWC` / `NCHW` / `NCM` / `NMC` |
| 是否有锚点 | `anchor_file_infos` 是否非空 | 有 → WithAnchorFile |

> **⚠️ 记住：** 模型**输入**是 NHWC，不代表所有**输出**也是 NHWC。两边要各自核对。

## 2. N、M、C 中的 M 是什么：零拷贝的 NMC 视图

假设 N=1，一张特征图高 2、宽 3，每个位置有 5 个属性（一个分数 + 4 个偏移）。位置总数 `M = 2 × 3 = 6`。

如果模型输出是 NCHW 布局，物理上长这样：

```text
NCHW       shape [1, 5, 2, 3]
合并 H 和 W  [1, 5, 6]   → 叫 NCM（通道在前，位置 M 在后）
交换后两轴  [1, 6, 5]   → 叫 NMC（每个位置一行，5 个属性一列）
```

我们解码时想按"第几个位置、第几个属性"来读每一行，所以希望逻辑上是 `[N, M, C]`。如果直接把它从 NCHW 真的重排+复制一份，内存和耗时都很高。

### 源码：用步长视图改变访问方式

<details class="source"><summary>读源码 · 用步长视图改变访问方式</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 54～78 行

```rust,ignore
/// Expose a contiguous NCHW/NCM tensor as a logical NMC view without copying.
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

理解这段测试：

- 原始存储是 12 个数 `0..12`，按 NCHW `[1,3,2,2]` 摆放。
- `nchw_to_nmc_view` 先把 `[1,3,2,2]` 展平成 `[1,3,4]`（NCM），再用 `permuted_axes([0,2,1])` 交换后两轴，得到 shape `[1,4,3]`（NMC）。
- **指针没变**（`nmc.as_ptr() == nchw.as_ptr()`）：没有复制数据，只是换了"怎么走"的方式。
- 所以第 0 行读出来是 `[0, 4, 8]`：在原始存储里，位置 0 的三个通道分别在偏移 0、4、8（因为每个通道占 4 个元素）。这 3 个数在物理上**不相邻**，是按步长跳着取的。
- `!nmc.is_standard_layout()` 提醒你：这个视图不是连续内存，不能把它当普通连续数组随便假设或传给只接受连续数据的地方。

> **💡 好处与代价：**  
> 好处：省掉了"分配一份新内存 + 全量拷贝一遍"（`O(N·C·H·W)`）。  
> 代价：每行是跨步访问的，缓存友好性变差；数据必须原本连续（源码用 `expect("...contiguous")` 检查）。是否更快要在真实模型和候选数上基准测试。

### 由此引出的配置坑：`output_format`

在检测器初始化时有：

```rust,ignore
let is_nhwc = if let Some(output_format) = &params.output_infos[0].output_format {
    matches!(output_format.as_str(), "NHWC" | "NMC")
} else { /* 默认按 NHWC 处理 */ };
```

也就是说：

- 如果模型输出是 NCHW（或三维的 NCM），必须在 `param.json` 的 `output_infos[0]` 明确写 `"output_format": "NCHW"`（三维写 `"NCM"`）；
- **不写这个字段会默认当 NHWC**，从而不走 NCHW 的零拷贝分支，或者直接解错；
- 不能为了"走快分支"而伪造格式——它必须和模型真实输出一致。

**用同一串数字检验读法。** 上面的例子把 0 到 11 放在三个通道里，每通道有四个位置。位置 2 分别去三层取数，得到 2、6、10。要找“位置 2 的通道 1”，在原存储里从开头跳过 1 × 4 + 2 = 6 个元素。若已经实际整理为连续的逐行表，就要跳过 2 × 3 + 1 = 7 个元素。两个位置里应当读出同一个值 6。步长就是告诉程序在每个方向迈一步要跨过几个元素。

**对照本机 0.6.69。** 在 `src/models/detector/detector_with_anchor_file.rs` 搜索 supports_nmc_view 和 prepare_output。前者会去掉首尾空白并转成大写，精确接受 AX650N、BW100、BW10，也接受 ATLAS 开头的名称。后者还要检查 use_nmc_view 和 is_standard_layout。哪怕设备名称符合，输出带行填充、布局不满足时仍需走换轴和整理分支。这里省下的是该次布局整理，整条推理链上其他复制仍要分别核对。

## 3. 三种检测输出形式，三种 Filler

| 输出长相 | 优先看哪个 Filler | 先验证什么 |
|---|---|---|
| 有锚点，分数和偏移在同一行 | `DetectorAnchorBaseWithAnchorFile` | 每层位置数、列号、锚点顺序、布局 |
| 模型已经直接给出框和分数 | `DetectorAnchorBaseWithoutAnchorFile` | bbox 行各列含义、类名下标、坐标尺度 |
| 分数和框各自在不同输出张量 | `IndividualDetectorAnchorBase` | 每对 tensor 的空间位置数和排列顺序是否一致 |

`DetectorAnchorBase` 只是转发器：有 `anchor_file_infos` 去 With，没有去 Without（见 [decode.md](decode.md)）。

### 3.1 无锚点：模型直接给框

<details class="source"><summary>读源码 · 无锚点分支怎样读取分数</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_without_anchor_file.rs` 第 116～150 行

```rust,ignore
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

无锚点模型的输出行为（以 `bbox_out` 为例）：

```text
一行 6 列：[x1, y1, x2, y2, score, class_index]
```

- `class_name = class_names[bbox[5] as usize]`：最后一列是**类别下标**，去 `class_names` 里查名字；
- 如果该类配置了 `score_thresh`，而且 `bbox[4] > *score_thres`，才保留；
- `Rect::from_xyxy(...)` 直接得到框，乘 `mat` 的逆矩阵回到原图；
- `rect_valid` 检查合法性，不合法打 warn 丢弃。

注意：

1. 这里是**严格大于 `>`** 阈值；上一章有锚点的粗筛用的是 `>=`。设计边界测试时要把略低、恰好相等、略高三组都放进去。
2. 如果 `class_names` 里没有该 `bbox[5]` 下标（越界），程序会直接 panic；换模型时类别表和模型输出必须对齐。
3. `score_thresh` 字典里**没有配置的类别**不会被保留（`if let Some(score_thres)` 不满足就跳过）。

### 3.2 分离输出：分数和框各一张表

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
```

</details>

<details class="source"><summary>读源码 · 重排后检查每层是否对齐</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/individual_detector_anchor_base.rs` 第 171～196 行

```rust,ignore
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

`IndividualDetectorAnchorBase` 的处理方式：

1. 遍历 `output_infos`，跳过 `centerness` / `objectness` 开头的；
2. 看 `output_mapping_table` 第一个字段名是否以 `_offset` 结尾：
   - 是 → 放进 **rect（框）** 组；
   - 否 → 放进 **score（分数）** 组；
3. `assert_eq!(rect_tensors.len(), score_tensors.len())`：两组张量数量必须相等；
4. 按顺序 `zip` 配对，并把每个 tensor 展平成 `[rows, cols]`，检查分数张量和框张量的行数能对齐（否则 panic 提示检查 `param.json` 顺序）。

**形状对上了不代表框就对**：如果 `score_tensors` 和 `rect_tensors` 的顺序排错（比如 P3 分数配了 P4 的框），行数可能不同会 panic；但如果恰好行数相同，就会静默地把不同特征层的分数和框拼在一起。所以必须核对每一对的**空间位置数量/层号**是否匹配。

## 4. 形状正确 ≠ 解码正确：核对清单

遇到一个新检测模型，按这个顺序核对：

1. `model_type` 是否对应到正确的 Filler（WithAnchor / WithoutAnchor / Individual）？
2. `anchor_file_infos` 是否有、数量、宽高、md5 是否匹配？
3. `output_infos` 的 `tensor_name` 是否和模型实际输出名一致？
4. `output_mapping_table` 的列号顺序是否匹配模型输出（`fire_score` 在第几列？）？
5. `score_norm`、`offset_norm`、`offset_reverse`、`output_format` 是否和模型训练/导出时一致？
6. `score_thresh`、`nms_thresh` 的键是不是 `class_names_enum` 里的名字（大小写是否一致）？
7. 输入/输出布局：`axes_order`、`output_format`（默认 NHWC 容易踩坑）？
8. 输出 shape 每层行数是否与锚点行数（或模型给出的数量）对得上？

## 5. 自测

1. NCHW `[1,3,2,2]` 转成 NMC 视图后 shape 是什么？为什么 `nmc.as_ptr() == nchw.as_ptr()`？第 0 行为什么是 `[0,4,8]`？
2. 无锚点模型的 `bbox_out` 每行 6 列各是什么？它比较分数阈值用 `>` 还是 `>=`？
3. IndividualDetectorAnchorBase 怎么区分分数张量和框张量？如果 `rect_tensors` 和 `score_tensors` 数量不同会怎样？
4. `param.json` 里的 `output_format` 不写，默认当作什么？写错会有什么后果？

<details><summary>参考答案</summary>

1. shape `[1,4,3]`；`permuted_axes` 只改步长视图，没有重新分配/拷贝数据；原始 NCHW 中每个通道连续 4 个位置，所以位置 0 的 3 个属性分别在偏移 0、1×4、2×4，即 0、4、8。
2. `[x1, y1, x2, y2, score, class_index]`；用严格大于 `>`。
3. 看 `output_mapping_table[0].name` 是否以 `_offset` 结尾；数量不相等会 `assert_eq!` panic（`assert_eq!(rect_tensors.len(), score_tensors.len())`）。
4. 默认按 NHWC 处理；如果模型实际是 NCHW/NCM，可能不走 NCHW 分支或直接解错，框/分数会异常。

</details>
