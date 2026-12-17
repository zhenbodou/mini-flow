# 从原图裁一张模型图，再把点移回去

先把两套坐标分开。原图宽 1920 高 1080，模型输入宽 1280 高 768。原图里的右下角不能直接解释成模型图上的坐标，模型输出的框也必须移回来。

![保持比例缩放示意](geometry.svg)

## 第一遍，只看尺子

`CropResize` 的默认 PadMode 是 KeepRatio。在这里先按 `PadMode::apply` 的矩阵算连续坐标，忽略后端整数取整和插值差异。

```text
横向能缩到 1280 / 1920 = 2/3
纵向能缩到  768 / 1080 ≈ 0.7111
为了两边都能容纳，取较小的 2/3
有效内容变为 1280 × 720，目标画布纵向还剩 48
```

矩阵的 KeepRatio 分支只有缩放和扣除裁剪起点，公式里没有额外加 24。不要套用其他框架的居中补边假设。像素实际怎样填、用什么颜色，要再读后端分支。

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

<details class="source"><summary>读源码 · 具体图像后端怎样选择路径</summary>

**S · pplcore-std 0.6.65**　`src/image_ops/crop_resize.rs` 第 195～226 行

```rust,ignore
let rect = rect.into_mpp();
let mut mpp_tensor = mem_block.as_mpp_mut();

let pad_mode = pad_mode(pixel_format);

match self.params.backend {
    Backend::CropResize => {
        let mut dst_image = mpp_tensor.to_image_mut(
            self.params.height,
            self.params.width,
            pixel_format,
        );
        let (horizontal, vertical) = match &self.params.pad_mode {
            PadMode::KeepRatio => {
                (mpp::cv::PadDirection::Right, mpp::cv::PadDirection::Bottom)
            }
            #[allow(unused_variables)]
            PadMode::Extend { params, keep_ratio } => match keep_ratio {
                true => (
                    mpp::cv::PadDirection::Right,
                    mpp::cv::PadDirection::Bottom,
                ),
                false => (
                    mpp::cv::PadDirection::Invalid,
                    mpp::cv::PadDirection::Invalid,
                ),
            },
            _ => (
                mpp::cv::PadDirection::Invalid,
                mpp::cv::PadDirection::Invalid,
            ),
        };
```

</details>


## 第二遍，换成局部裁剪

原图中目标左上角 (300,150)，右下角 (900,450)。裁剪宽 600、高 300，送入 300×300 的模型。KeepRatio 取 0.5。拿原图一个点 (500,250) 做正反两次计算：

| 步骤 | x | y |
|---|---:|---:|
| 原图点 | 500 | 250 |
| 先减裁剪起点 | 200 | 100 |
| 乘以 0.5 得模型图坐标 | 100 | 50 |
| 模型给回这个点，除以 0.5 | 200 | 100 |
| 加回起点 | 500 | 250 |

先平移再缩放就是 `scale.dot(translate)` 的含义，作用到点上先看右边。矩阵把这两步记在一起。用逆矩阵逆向走，先消掉缩放，再加回起点。漏加起点时，每个框都像是被拉到了左上角。

若使用 Distortion，同一裁剪宽缩到一半，高保持原样，模型图点为 (100,100)。Extend 先扩大截取范围，再按 keep_ratio 选择等比或分别缩放。ByCenter 会计算新的中心扩展框。人脸等场景另有 CropResizeAlign，利用关键点估计对齐变换；框中心一致不代表眼睛位置一致。

## 第三遍，看每一张 Image 随身带着什么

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

        {
```

</details>


如果上一步已经产生 prev_mat，先用它把目标放到当前图像的坐标系，本次变换再左乘旧矩阵。比如原图先缩一半，随后在缩小图上裁掉左侧 20，原图 x=100 最后变成 30。只保存第二步，会误以为原来的 x 是 50。把两步组合起来，才能一次反推原始位置。

Image 的 blob 解决像素存在哪里，mat 解决坐标怎样往返，item_idx 解决写给哪个目标。三者任何一个出错，都可能在结果图上表现为「框不对」。先确认图片内容，再确认几何，再核对归属。

**动手**：把目标改成 (100,100) 到 (300,500)，输出 100×100。比例为 0.25，原图点 (180,300) 变成 (20,50)。如果你算成 (40,50)，检查是否不小心走了分别缩放的 Distortion。
