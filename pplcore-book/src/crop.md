# 从原图裁一张模型图，再把点移回去

先用[两步缩放与补边算例](pixels.md)把中心点算回来。下面每看到一个矩阵，都问它把点从哪张图送到哪张图。

> **🎯 本章目标**  
> 前处理里有大量的坐标换算，初学者最容易晕。读完这一章，你要能：  
> 1. 说清"原图坐标系"和"模型图坐标系"为什么是两把不同的尺子；  
> 2. 手算 `KeepRatio` 的缩放比例、有效内容和补边；  
> 3. 理解 3×3 变换矩阵 `mat` 是怎么把点从原图搬到模型图、再用逆矩阵搬回来的；  
> 4. 知道 `Image` 上为什么同时带着 `blob`、`mat`、`item_idx`。

![保持比例缩放示意](geometry.svg)

## 1. 先把两套坐标分开

原图宽 1920、高 1080。模型输入要求宽 1280、高 768。

**原图里的右下角 `(1920, 1080)` 不能直接当作模型图上的坐标来用**；同样，模型输出的框坐标是在模型图上的，必须搬回原图才能和 `items` 里的框对齐。

> **💡 一句话记住：**  
> **模型只认识"模型图坐标系"；业务只认识"原图坐标系"。中间靠 `mat` 矩阵和它的逆矩阵来回搬。**

## 2. 第一遍：只看尺子（KeepRatio）

`CropResize` 的默认补边模式是 `KeepRatio`（保持比例）。先按 `PadMode::apply` 的矩阵公式算**连续坐标**（忽略后端整数取整和插值差异）：

```text
横向能缩到：1280 / 1920 = 2/3 ≈ 0.6667
纵向能缩到： 768 / 1080 ≈ 0.7111
为了两边都装得下，取较小的比例：2/3
有效内容变成：1280 × (1080 × 2/3 = 720)
目标画布是 1280 × 768，纵向还剩 48 行
```

**注意一个很容易想当然的地方**：矩阵的 `KeepRatio` 分支只有"缩放 + 减去裁剪起点"，**公式里没有额外加 24 去居中补边**。不要套用"其他框架默认居中 padding"的假设。像素实际怎么填、填什么颜色，要再看具体图像后端。

<details class="source"><summary>读源码 · 模式定义和默认值</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize.rs` 第 51～83 行

```rust,ignore
#[derive(Deserialize, Default, Debug)]
#[serde(tag = "name")]
pub enum PadMode {
    #[default]
    KeepRatio,
    Extend {
        params: Extend,
        #[serde(default = "get_true")]
        keep_ratio: bool,
    },
    Distortion,
    ByCenter {
        #[serde(default = "get_default_extend")]
        extendx: f32,
        #[serde(default = "get_default_extend")]
        extendy: f32,
    },
}

#[derive(Deserialize)]
struct Params {
    device: Option<String>,
    #[serde(deserialize_with = "deser_width")]
    width: usize,
    #[serde(deserialize_with = "deser_height")]
    height: usize,
    #[serde(default)]
    pad_mode: PadMode,
    #[serde(default)]
    backend: Backend,
    // 如果不存在就直接图片输入的 pixel_format
    pixel_format: Option<String>,
}
```

</details>

### 四种 PadMode 用大白话说

| 模式 | 做法 | 什么时候用 | 风险 |
|---|---|---|---|
| **KeepRatio** | 横纵用**同一个**比例，取 `min(宽比, 高比)`，内容完整装下，剩余空间按后端规则填充 | 整图检测、默认选择 | 补边位置/颜色取决于后端，不要假设居中 |
| **Distortion** | 横纵**分别**缩放，硬拉到目标尺寸 | 模型训练时就是拉伸的 | 图像会变形，框的高宽比也会跟着变 |
| **Extend** | 先把截取范围按参数扩大，再按 `keep_ratio` 选择等比缩放或分别缩放 | 需要多留一点周边上下文 | 参数没配好会放大过多 |
| **ByCenter** | 以目标中心为基准扩展裁剪框（extendx/extendy），再等比缩放 | 目标中心重要、想保留对称上下文 | 中心计算错了会偏 |

<details class="source"><summary>读源码 · 四种矩阵分支</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize.rs` 第 512～547 行

```rust,ignore
        let sw = rect.width() as f64;
        let sh = rect.height() as f64;

        let mat = match self {
            #[allow(unused_variables)]
            PadMode::Extend { params, keep_ratio } => {
                let (ratio_w, ratio_h) = match keep_ratio {
                    true => {
                        let ratio = (tw / sw).min(th / sh);
                        (ratio, ratio)
                    }
                    false => (tw / sw, th / sh),
                };
                Mat::scale(ratio_w, ratio_h).dot(&Mat::translate(-rect.x1 as f64, -rect.y1 as f64))
            }
            PadMode::KeepRatio => {
                let ratio = (tw / sw).min(th / sh);
                Mat::scale(ratio, ratio).dot(&Mat::translate(-rect.x1 as f64, -rect.y1 as f64))
            }
            PadMode::Distortion => {
                Mat::scale(tw / sw, th / sh).dot(&Mat::translate(-rect.x1 as f64, -rect.y1 as f64))
            }
            PadMode::ByCenter { extendx, extendy } => {
                // https://git-core.megvii-inc.com/reng/relib/snapcvt/-/blob/master/snapcvt/adsm/data/util.py#L22
                let extended_rect =
                    extend_by_center(&rect, (target_height, target_width), *extendx, *extendy);
                let ratio = tw / extended_rect.width() as f64;
                Mat::scale(ratio, ratio).dot(&Mat::translate(
                    -extended_rect.x1 as f64,
                    -extended_rect.y1 as f64,
                ))
            }
        };
        (rect, mat)
    }
}
```

</details>

### 读矩阵前，认识一个 3×3 矩阵

代码里的 `Mat` 是 3×3 仿射矩阵，作用在点 `(x, y, 1)` 上：

```text
Mat::scale(sx, sy) = [ sx  0   0 ]      Mat::translate(dx, dy) = [ 1  0  dx ]
                     [ 0   sy  0 ]                               [ 0  1  dy ]
                     [ 0   0   1 ]                               [ 0  0  1  ]
```

- `Mat::scale(sx, sy).dot(&Mat::translate(dx, dy))` 表示：**先平移，再缩放**。
- 为什么？矩阵乘法作用在列向量上是从右往左算的：`scale * (translate * p)`。
- 先减裁剪起点 `(rect.x1, rect.y1)`，把目标挪到原点；再乘缩放比例，就得到模型图上的连续坐标。

## 3. 第二遍：换成局部裁剪

原图中目标框：左上 `(300, 150)`，右下 `(900, 450)`，即宽 600、高 300。送入 300×300 的模型，`KeepRatio` 比例 = `min(300/600, 300/300) = 0.5`。

拿原图上的一个点 `(500, 250)` 做正反两次计算：

| 步骤 | x | y | 说明 |
|---|---:|---:|---|
| 原图点 | 500 | 250 | 业务坐标 |
| 先减裁剪起点 `(300,150)` | 200 | 100 | 挪到裁剪框局部坐标 |
| 乘以 0.5 | **100** | **50** | **模型图坐标** |
| 模型给回这个点，除以 0.5 | 200 | 100 | 逆变换第一步 |
| 加回起点 `(300,150)` | **500** | **250** | 回到原图 |

**这就是 `mat` 的逆矩阵在做的事**：先消掉缩放，再加回起点。如果忘记加起点，所有框都会像被拉到了左上角。

如果换成 `Distortion`：宽 600 缩到 300（比例 0.5），高 300 保持 300（比例 1），同一个点 `(500,250)` 会变成 `((500-300)×0.5, (250-150)×1) = (100, 100)`。所以"框没对齐"时，先确认用的到底是哪种 pad mode。

### 第三步、第四步：走一遍实际源码

<details class="source"><summary>读源码 · 已经存在的矩阵与本次裁剪</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize.rs` 第 167～187 行

```rust,ignore
for (i, item) in items.iter().enumerate() {
    let mut mem_block = cache.sub(i * block_size);
    mem_block.reshape(&[1, target_shape[0], target_shape[1], target_shape[2]]);

    let frame_width = image.width() as f32;
    let frame_height = image.height() as f32;
    let rect = if let Some(mat) = prev_mat.as_ndarray() {
        MatView::try_from(mat)?.apply_rect(&item.rect)
    } else {
        item.rect
    };
    debug!("rect before padding {:?}", rect);
    let (rect, mat) = self.params.pad_mode.apply(
        &rect,
        self.params.width as f32,
        self.params.height as f32,
        frame_width,
        frame_height,
    );
    debug!("rect after padding {:?}", &rect);
    debug!("warp affine mat {:?}", &[mat.row(0), mat.row(1)]);
```

</details>

<details class="source"><summary>读源码 · 新矩阵、像素与归属</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize.rs` 第 269～294 行

```rust,ignore
        let mat: BlobProxy<f64> = if let Some(prev_mat) = prev_mat.as_ndarray() {
            mat.dot(&MatView::try_from(prev_mat)?).into()
        } else {
            mat.into()
        };

        let nbytes = mem_block.nbytes();
        dst.push(Image {
            blob: mem_block,
            mat,
            batch_size: 1,
            width: self.params.width,
            height: self.params.height,
            nbytes,
            stride: nbytes / self.params.height,
            pixel_format: PixelFormat::from_mpp(pixel_format),
            image_format: ImageFormat::Raw,
            item_idx: Some(ItemIdx {
                idx: item.item_id,
                tag: "".to_owned(),
            }),
        });
    } else {
        warn!("rect is invalid, skipped to process cv: {:?}", rect);
    }
}
```

</details>

<details class="source"><summary>读源码 · 对齐算子取用的输入</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize_align.rs` 第 89～114 行

```rust,ignore
async fn proc(
    &mut self,
    cache: &BlobProxy<u8>,
    raw_image: &Image,
    items: &[&ItemResult],
) -> Result<Vec<Image>> {
    let target_shape = self.target_shape(raw_image);
    let block_size: usize = target_shape.into_iter().product();
    let pixel_format = self.pixel_format(raw_image).into_mpp();
    let prev_mat = &raw_image.mat;
    let image = raw_image.as_mpp_ref();
    let mut dst = vec![];

    for (i, item) in items.iter().enumerate() {
        let mut mem_block = cache.sub(i * block_size);
        mem_block.reshape(&[1, target_shape[0], target_shape[1], target_shape[2]]);
        let nbytes = mem_block.nbytes();

        let Some(kps) = item.keypoints.as_ref() else {
            continue;
        };

        let mut mat = self.params.align_mode.apply(kps);
        mat.0 *= target_shape[1] as f64;
```

</details>

#### `prev_mat` 是什么？为什么要相乘？

如果上一步已经对图像做过变换（例如原图先缩小了一半，得到了当前的 `image` 和一个 `prev_mat`），那么本次裁剪产生的新矩阵是：

```rust
new_mat = 本次矩阵.dot(旧的 prev_mat)
```

为什么？因为一个点要先经过旧矩阵变成**当前图**的坐标，再经过本次矩阵变成**模型图**坐标。矩阵从右往左作用，所以旧矩阵在右边。

举例：原图先整体缩到 0.5 倍，再在缩小后的图上裁掉左侧 20 像素。原图上的 `x=100`：
1. 经过旧矩阵：`100 × 0.5 = 50`；
2. 经过本次矩阵：`50 - 20 = 30`。

如果你只保存第二步的矩阵，就会误以为原来的 `x` 是 `50`。**把两步组合起来，才能一次从模型图反推回原图。**

#### `Image` 随身带着的三样东西

| 字段 | 解决什么 | 出错的表现 |
|---|---|---|
| `blob` | 像素存在哪里（谁的内存） | 图全黑/全绿/上次的数据 |
| `mat` | 坐标怎么从这张图往返原图 | 框偏移、被拉伸、全部堆在左上角 |
| `item_idx` | 这张图是从哪个 `item_id` 裁出来的 | 分类属性写到别人身上、结果串人 |

**排障顺序建议：先看像素内容对不对（blob/前处理），再看坐标 (mat)，最后核对归属 (item_idx)。**

**把矩阵翻译回两次小学算术。** 假设先从原图横向 100、纵向 40 的位置开始裁，再把内容放大 2 倍，暂时没有补边。原图点 (130,65) 先减起点得到 (30,25)，再乘 2 得到 (60,50)。

```text
x 新 = 2 × x 原 + 0 × y 原 − 200
y 新 = 0 × x 原 + 2 × y 原 − 80
```

把两行里的系数排好，第一行是 [2,0,−200]，第二行是 [0,2,−80]。最后一个数已经包含了“先减起点再放大”。这就是矩阵能把好几步运算记在一起的直觉。若先放大再减 100，横坐标会得到 160，和正确的 60 差了整整 100。读到两个变换相乘时，可以拿裁剪左上角验算，它应该映到内容的起点。

再做一次反向检查。把 60 除以 2，加回 100，得到 130。如果图像上边另补了 10 个像素，模型看到的纵坐标会变为 60。还原时应先减掉 10，再除以 2，再加 40。右边或下边的填充不会把内容起点往右或往下推。不要把居中补边的算例套到只在右、下补边的实现上。

## 4. 对齐（CropResizeAlign）和普通裁剪的区别

普通 `CropResize` 只看矩形框。对于**倾斜的人脸**，矩形框只知道四个边界；如果模型训练时眼睛总在固定位置，直接缩放假脸可能影响下游属性。

`CropResizeAlign` 会用 `item.keypoints`（关键点）估计一个对齐变换，把脸"摆正"再裁。代码里：

- `let Some(kps) = item.keypoints.as_ref() else { continue; };`——**没有关键点的目标会被跳过**；
- `self.params.align_mode.apply(kps)` 根据关键点生成对齐矩阵；
- 支持的模式名包括 `Align81P`、`Align18P`、`Align5P`；
- 点数相同也要核对点的**排列顺序和左右语义**（左眼和右眼不能互换）。

源里 `mat.0 *= target_shape[1] as f64;` 是把归一化坐标映射到目标宽度的尺度修正（具体以各 align_mode 的实现为准）。

## 5. 常见陷阱汇总

1. **把 `rect` 和 `normed_rect` 混用**：`rect` 的单位是像素，`normed_rect` 是 0～1 的比例。拿 `normed_rect.y2` 和像素数 `540` 比，肯定错。
2. **忘记加裁剪起点**：逆变换时只除缩放、忘了加回 `(x1, y1)`。
3. **重复缩放**：已经用 `prev_mat` 变换过的坐标，又乘一次同一个比例。
4. **Distortion 当 KeepRatio**：图像被拉伸，高宽比变了，框自然变形。
5. **矩阵乘法顺序反了**：`本次.dot(旧)` 和 `旧.dot(本次)` 不一样，作用到点上顺序不同。
6. **忽略不同后端的 padding 行为**：矩阵算的是连续坐标，像素填充是后端行为。

## 6. 动手算一算

目标框改成 `(100, 100)` 到 `(300, 500)`，输出 `100×100`。

- 裁剪宽 = 200，高 = 400；
- KeepRatio 比例 = `min(100/200, 100/400) = 0.25`；
- 原图点 `(180, 300)`：
  - 减起点：`(80, 200)`；
  - 乘 0.25：`(20, 50)`。

如果你算成 `(40, 50)`，检查是不是不小心走了分别缩放的 `Distortion`（横向 100/200=0.5，纵向 0.25）。

**再试一道**：原图 1920×1080，整图缩到 1280×768 KeepRatio，模型图上的点 `(640, 360)` 对应原图哪里？

<details><summary>答案</summary>

百分比 2/3，缩放比例 2/3（有效内容 1280×720）。逆变换除以 2/3 得 `(960, 540)`。注意 `y=360` 在有效内容范围内（0～720）且小于 720，映射回原图 `y=540`；若模型图上的 y 落在 720～768 的补边区域，则超出原图有效内容，需要按后端的填充规则处理。

</details>

## 7. 自测

1. `KeepRatio` 下 1920×1080 送进 1280×768，有效内容是多宽多高？剩多少？
2. 前处理为什么要把 `mat` 和 `item_idx` 塞进 `Image`？各解决什么问题？
3. 旧矩阵 `prev_mat` 和本次矩阵为什么要相乘？顺序是什么？

<details><summary>参考答案</summary>

1. 缩放比例 `min(1280/1920, 768/1080) = 2/3`；有效内容 `1280×720`，纵向剩 48 行（按后端规则填充）。
2. `mat` 负责把模型图坐标搬回原图坐标；`item_idx` 指明这张图是从哪个 `item_id` 裁的，推理结果据此写回正确目标。
3. 因为一个点要先经过旧矩阵变到当前裁剪图坐标，再经过本次矩阵变到模型图坐标；写成 `本次矩阵.dot(prev_mat)`，作用到点上时旧矩阵在右边先算。

</details>
