# 火焰检测，一行模型输出怎样变成框

先拖动[两个候选框](pixels.md)，看看分数不变时为何最终框数也会变化。

> **🎯 本章目标**  
> 这是"模型后处理"最长、也最核心的一章。读完你要能回答：  
> 1. 检测模型的输出表为什么有 20460 行？**锚点（anchor）**到底是什么？  
> 2. 一行数字 `[0.82, -4, 3, 6, 9]` 怎样变成原图上的框 `(150,150,300,300)`？  
> 3. Sigmoid/Softmax、阈值、`offset_norm`、`offset_reverse` 各自影响什么？  
> 4. NMS 怎么给重叠框去重？为什么调高 NMS 阈值反而会留下更多框？  
> 5. 不同模型的输出列号为什么不能混用？

![从一行数字到原图上的框](decode.svg)

## 1. 先把范围缩小：看哪一条实现

本章专看火焰同步测试的路径：

- 后处理在 **host（CPU）** 上算（配置里有 `postprocess_device = "host"`）；
- 模型输出用**锚点文件**（`anchor_file_infos` 非空）；
- `filter_mode = false`（模型已经把所有候选位置都输出了，不需要用末尾两列反查位置）。

异步测试里如果把 `postprocess_device` 写成 `cuda`，会进入另一条实现。**先别把 GPU 分支和下面这套 CPU 步骤混在一起。**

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

## 2. 一、从 `model_type` 跳到真正的解码器

`param.json` 里写的是 `model_type = "DetectorAnchorBase"`。打开它的注册：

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

**`DetectorAnchorBase` 是个"路由器"**：它自己不解析数字，只看 `anchor_file_infos` 数组是否非空：

- 有锚点文件 → 取 `DetectorAnchorBaseWithAnchorFile`；
- 没有 → 取 `DetectorAnchorBaseWithoutAnchorFile`（见 [layouts.md](layouts.md)）。

> **⚠️ 源码里的小坑：** 两条分支打印的日志文字在 0.6.65 里**是同一句**（else 分支也写了 `WithAnchorFile`）。不要只看日志猜走了哪条路，要看配置里有没有非空的 `anchor_file_infos`。

**为什么模型要先有一堆参考框？** 想象把透明方格纸放在画面上。每格先约定一个或几个矩形，再问模型两件事：“这里像火焰吗？”“矩形四条边还要怎么修？”预先约定的矩形就是 anchor。它属于模型的坐标约定，和帧上那条代表整张图的 IMAGE 记录是两种东西。

大格子数量少，小格子数量多。用多种粗细的网格观察同一幅画面，可以给不同尺寸的目标提供候选位置。一个位置有几种预设框，就要算几行。读下面的 20,460 时，单位是每张图待解释的位置数，绝不能拿来当火焰数量。即便一张图里一团火也没有，固定形状的输出仍可能有这么多行。

## 3. 二、20,460 从哪里来：锚点是什么

先别怕"锚点"这个词。可以这样想：

> **🏭 打个比方：**  
> 假设你给画面盖上一层密集的"网点"，每个网点上提前放好一个参考框（anchor）。  
> 模型看到这个网点附近像不像目标、像的话框要往四周挪多少，然后输出"分数 + 四个修正量"。  
> 解码器把**参考框 + 修正量**相加，就得到了模型图上真正的框。

火焰模型的 5 个特征层：

| 层 | 宽 × 高 | 位置数 |
|---|---|---:|
| P3 | 160 × 96 | 15,360 |
| P4 | 80 × 48 | 3,840 |
| P5 | 40 × 24 | 960 |
| P6 | 20 × 12 | 240 |
| P7 | 10 × 6 | 60 |
| **合计** | | **20,460** |

每个位置一个锚点，所以 `anchor_num = 20460`。**这是"候选位置数"，不是"有多少处着火"。** 20,460 行里绝大多数分数都很低，会先被分数阈值筛掉。

`output_infos` 负责把两样东西对起来：

- `tensor_name` → 这个输出张量对应哪个锚点文件（`anchor_config`）；
- `output_mapping_table` → 每一列的业务含义（第 0 列是 `fire_score`，第 1～4 列是四个偏移）。

**张量名、行顺序、列语义任何一个错位，结果都可能完全错掉。**

### 行数检查和 filter_mode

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

读法：

1. 把输出张量 reshape 成 `[rows, cols]` 的二维表。
2. `filter_mode=false`：`active_rows = rows`；然后**断言输出行数等于锚点行数**，逐行与锚点配对。
3. `filter_mode=true`：先扫描表，看末尾两列（`cols-2`、`cols-1`）给出的位置是否有效，只处理前面的有效行；并且用末尾两列反查锚点下标：`x = 列[cols-1]-1`、`y = 列[cols-2]-1`、`index = anchor.width * y + x`。**这个分支要求模型真的输出位置列，单纯把布尔值改成 true 是不会凭空多出两列的。**
4. 粗筛：有多类分数时，只要**任意一列**分数 ≥ 对应阈值就保留这一行（后续再决定类别）；没有配置过滤信息则全部通过。

## 4. 三、先粗筛，再修正坐标

假设教学模型的一行写成 `[0.82, -4, 3, 6, 9]`（第 0 列 `fire_score`，后面四个修正），对应的锚点行是 `(104, 97, 194, 191)`。为了好算，假设 `offset_multiplier = 1`、没有额外的 `offset_norm` 非线性。正式读取时要用真实 mapping 和 `offset_norm`。

```text
分数      0.82 ≥ 0.5，进入候选
左上角    (104 + (-4), 97 + 3) = (100, 100)
右下角    (194 + 6, 191 + 9)   = (200, 200)
模型框    (100, 100, 200, 200)
原图框    若模型图相对原图缩放了 2/3，则乘 1.5 → (150, 150, 300, 300)
```

### 源码里的偏移处理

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
            },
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
```

</details>

逐个解释：

| 步骤 | 源码里的东西 | 白话说 |
|---|---|---|
| 1. 乘倍率 | `row[rect_offset] * offset_multiplier` | 有些模型输出的是归一化偏移，要乘一个系数换算成像素 |
| 2. 偏移归一化 | `offset_norm`: `RELU` / `SMART_RELU` | `RELU` 把负偏移截成 0；`SMART_RELU` 对左上角取 **min(0, x)**（只允许向左上扩），右下角取 max(0, x)（只允许向右下扩），对应源码里的 `minus_relu` / `relu` |
| 3. 反向 | `offset_reverse` | 如果模型学的是"锚点减偏移"，把 x1、x2 的符号翻回来 |
| 4. 加参考框 | `offset + anchor_array` | 锚点行本身是 `(x1,y1,x2,y2)`，四列逐一相加 |
| 5. 算逆矩阵 | `mat.invert()` | `mat` 是"原图 → 模型图"；框在模型图上，要乘它的逆矩阵回原图 |
| 6. 反变换 | `mat.apply_rect(...)` | 对四个角做坐标变换（注意框的变换不能简单只变左上右下，实现里会处理方向） |
| 7. 裁剪边界 | `boundary_limit(&rect, img_rect)` | 把框限制在原图范围内，防止出界 |
| 8. 合法性检查 | `rect_valid(&rect)` | 宽高无效/NaN 的框会被拒绝并打 warn |

### 分数归一化：别对概率再做 Sigmoid

这个例子的 `score_norm = "NONE"`，意思是模型输出已经是分数，直接用。

如果 `score_norm = "Sigmoid"`：

- 模型原始输出可能是 **logit**（还没压到 0～1 的数）；
- 0.8 的概率大约对应 `ln(0.8/0.2) ≈ 1.386` 的 logit；
- 所以代码先用 `rev_sigmoid(阈值)` 把 0.5 反变换到 logit 空间，再和原始行比较（避免每行都先做 sigmoid 再比）；
- 生成最终分数时再 `sigmoid(row[score_offset])` 变回概率。

**不要对已经是概率的值再套一遍 Sigmoid**（0.8 会变成 0.69）。另外，这个 host 分支里遇到 `Softmax` 阈值直接 `unimplemented!()`——枚举里有这个名字，不代表每条路径都实现了它。

### 多类别：先粗筛，再选最大

<details class="source"><summary>读源码 · 多类别时选择最终类别</summary>

**S · pplcore-std 0.6.65**　`src/models/detector/detector_with_anchor_file.rs` 第 330～393 行

```rust,ignore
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
            push_rect(scores[index], anchor.class_names_enum[index].to_owned())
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
        )
    }
}
```

</details>

多类检测要区分两件事：

1. **粗筛**：`filter_infos.iter().any(|v| ...)` —— 这一行里**任意一个**类别分数过阈就留下；
2. **定类别**：取这一行里**分数最大**的那个类别（`argmax`）作为最终类别。

如果每一类的阈值不同，"任意一类过阈"和"最大那一类过阈"不是同一个条件。例如两个类阈值分别是 `{A:0.5, B:0.9}`，一行分数 `(0.6, 0.3)` 会通过粗筛（A 过了），`argmax` 也是 A；但如果一行 `(0.6, 0.85)`，B 是 argmax，但 B 没过自己的 0.9 门槛——最终类别是否合理要看实现和阈值配置，排查时别只看最大分数。

**为什么零也可能代表一半？** 原始打分 logit 可以为负。若配置要求 sigmoid，就用 1 ÷ (1 + exp(−x)) 把它映到 0 和 1 之间。exp 表示以约 2.718 为底的指数运算。把 x 换成 0，exp(0) 是 1，结果正好为 0.5。把 x 换成 1.386，exp(−1.386) 约为 0.25，结果约为 0.8。

要判断原始值 1.0 能不能通过 0.8 的概率门槛，可以把它转成约 0.731 再比较，也可以把门槛反算为约 1.386，再比较原始的 1.0。两种方法都判为不通过。直接看 1.0 大于 0.8 会判反。先查输出已经做过什么变换，再决定用哪条路径。

## 5. 四、同一团火周围有三个框怎么办：NMS

**NMS = Non-Maximum Suppression，非极大值抑制。** 模型常常在同一个目标周围给出多个重叠的框，NMS 负责只留最靠谱的那个。

先认识 **IoU（交并比）**：

```text
IoU = 两个框的交集面积 ÷ 两个框的并集面积
```

两个面积都是 100 的框，交集是 80，并集是 `100 + 100 - 80 = 120`，所以 `IoU = 80 / 120 ≈ 0.667`。完全不相交是 0，完全重合是 1。

![同一处的两个框与远处的另一个框](nms.svg)

举三个同类的框：A 分数 0.92，B 分数 0.81，C 分数 0.70；A 与 B 的 IoU = 0.667，C 离得远（IoU 为 0）。`nms_thresh = 0.3`：

1. 按分数从高到低排序：A (0.92)、B (0.81)、C (0.70)。
2. 先保留 A；B 和 A 的 IoU 0.667 ≥ 0.3 → **压制 B**；C 与 A 的 IoU 0 < 0.3 → **保留 C**。
3. 结果：留下 **A 和 C**。

**反直觉的地方**：把 `nms_thresh` 从 0.3 调到 0.8，要求更"重叠"才压制，结果反而会**多留下一个 B**。所以"调高 NMS 阈值"通常让框变多，不是变少。

### NMS 源码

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

`cpu_nms` 有三种配置：

- `Single(thresh)`：所有框一起做 NMS（**不区分类别**，注意这一点！）；
- `Multi(map)`：按阈值字典里的类别名挑出对应索引，每个类别分别做 NMS。**字典里漏写的类别不会被处理、也不会保留**，因为循环只遍历 `thresh_map` 的键；
- `None`：不做任何抑制，所有框都保留。

### 写回帧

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

- `add_normed_item(category, rect, normed_rect)` 会分配新的 `item_id` 并写入 `frame.items`。`normed_rect` 是用原图宽高做的归一化（`Rect::to_norm`）。
- 开 `PPLCORE_STD_DESCRIBE` 时，会把检测信息写进该目标的 `describe`。
- 若 `params.bind_item` 为真，会把 `(新目标 ID, 来源目标 ID bind_id)` 压进 `frame.binds`（用于记录"这个框是从哪个目标裁图检测出来的"）。
- 最后返回 `1` 作为输出偏移：因为这里每个来源目标对应的是"一帧的完整输出维度"（已带 batch 维），不是平铺的每图多行。这个返回值和默认 `fill` 的 `data_span` 机制配合（见 [filler.md](filler.md)）。

## 6. 火与杂物：列号不能混用

再看城管仓杂物卡（后面 [city.md](city.md) 会详细讲）的 `output_infos` 第一层：

| 列号 | 火焰测试第一层 | 杂物卡第一层 |
|---:|---|---|
| 0 | `fire_score` | `urban_building_garbage_score` |
| 1 | `x1_offset` | `urban_sundry_score` |
| 2 | `y1_offset` | `x1_offset` |
| 3 | `x2_offset` | `y1_offset` |
| 4 | `y2_offset` | `x2_offset` |
| 5 | 这张表无此列 | `y2_offset` |

如果把火焰的映射表直接套在杂物模型上：杂物分数会被当成 `x1` 的位移，**程序不一定崩，但框会全错**。所以每个模型的 `output_mapping_table` 必须按那张表自己的列顺序核对。

## 7. 自测

1. 20,460 是"有多少处着火"吗？它和 5 个特征层是什么关系？
2. 一行分数 0.82、锚点 `(104,97,194,191)`、偏移 `(-4,3,6,9)`，模型图框是多少？若模型图缩放 2/3，原图框是多少？
3. `score_norm = "Sigmoid"` 时，为什么比较阈值前要做 `rev_sigmoid`？对概率再做一次 Sigmoid 会怎样？
4. 三个同类框 A(0.92)、B(0.81)、C(0.70)，A/B IoU=0.667、C 很远。`nms_thresh=0.3` 留谁？改成 0.8 呢？
5. `nms_thresh` 配成 `Multi` 时，漏写了某个类别会发生什么？

<details><summary>参考答案</summary>

1. 不是；20,460 是 P3(160×96=15360)+P4(3840)+P5(960)+P6(240)+P7(60) 五个特征层的候选位置（锚点）总数。每行是一个位置，不代表有目标。
2. 模型框 `(100,100,200,200)`；逆矩阵缩放 1.5 后原图框 `(150,150,300,300)`。
3. 因为模型原始输出是 logit，阈值需要反向变换到 logit 空间再比较，省去每行先 sigmoid；对已经是概率的值再做 Sigmoid 会改变数值（0.8→~0.69），导致阈值判断错误。
4. 0.3 时留 A、C（B 与 A 的 IoU 0.667≥0.3 被压制）；改成 0.8 时 B 不被压制，留下 A、B、C 三个（调高 NMS 阈值反而更多框）。
5. Multi 分支只遍历 `thresh_map` 里出现的键；字典里没有的类别不会被单独做 NMS，对应的框不会出现在结果里（也不会和别的类别一起比）。

</details>
