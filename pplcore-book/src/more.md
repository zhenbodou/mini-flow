# OCR、分割和输出图片分别做什么

> **🎯 本章目标**  
> 除了最常用的检测 + 属性 + 关键点，标准库还支持文字识别、像素级分割和报警图片编码。读完你要能回答：  
> 1. OCR 模型输出怎样变成一串文字？  
> 2. 分割模型给每个像素分配什么，`mask` 和报警里的 `mask_filter` 为什么不是一回事？  
> 3. `Encode` 节点在什么条件下才会把画面编码成 JPEG？

## 1. OCR：把一串位置解释成文字

文字识别模型（如 `OcrRec`）一般是"给一张文字条小图，按位置输出每个字符最可能是什么"。它不直接认识汉字/字母，认识的是**字典下标**。

<details class="source"><summary>读源码 · 从输出张量取每个位置最可能的字符</summary>

**S · pplcore-std 0.6.65**　`src/models/ocr.rs` 第 178～232 行

```rust,ignore
fn fill_item(
    &self,
    result_view: &super::ResultView,
    _: &BlobProxy<f64>,
    _: &str,
    target: &mut ItemResult,
    _: usize,
    _: usize,
) {
    let tensor_name = self.params.outputs[0].tensor_name.clone();
    let out_arr = &result_view[tensor_name.as_str()];

    let mut pred_index_array = vec![];
    let mut scores_array = vec![];

    let out_arr = out_arr.view().permuted_axes(IxDyn(&[0, 3, 1, 2]));
    let (n, w, c, h) = (
        out_arr.shape()[0],
        out_arr.shape()[1],
        out_arr.shape()[2],
        out_arr.shape()[3],
    );
    let out_arr = out_arr.into_shape([n, w, c * h]).unwrap();

    debug!("output shape: {:?}", out_arr.shape());
    debug!("dict len: {}", self.dictionary.dict.len());
    for batch in out_arr.axis_iter(Axis(0)) {
        debug!(
            "batch len: {}, batch.shape: {:?}",
            batch.len(),
            batch.shape()
        );
        let mut prev_char = &self.dictionary.padding_token;
        for row in batch.axis_iter(Axis(0)) {
            let ndarray = softmax(row);
            let max_idx = ndarray.argmax_skipnan().unwrap();
            let tmp_char = &self.dictionary.dict[max_idx];

            if tmp_char != &self.dictionary.padding_token
                && tmp_char != prev_char
                && (self.dictionary.unknown_token.as_ref() != Some(tmp_char))
            {
                pred_index_array.push(max_idx);
                scores_array.push(ndarray[max_idx]);
            }
            prev_char = &self.dictionary.dict[max_idx];
        }
    }
```

</details>

按顺序理解：

1. 取输出张量（通常形状是某种 `(N, T, ...)` 的时间步 × 字符类别），`permuted_axes` 把轴重排到方便遍历的 `(N, W, ...)`，再 reshape 成每个时间步一行。
2. 字典里存了所有可能的字符（包括两个特殊 token：`padding_token` 填充符、`unknown_token` 未知符）。**字典的顺序必须和模型训练时的字符表一致**。
3. 对每个时间步 `row` 做 `softmax` 得到每个字符的概率，取最大值的下标 `max_idx`，再从字典查出字符 `tmp_char`。
4. 过滤规则：
   - 不是 `padding_token`；
   - 不是 `unknown_token`；
   - 和**前一个字符不同**（`tmp_char != prev_char`）——这是 CTC 类解码常见规则：连续重复的字符合并成一个，避免"两个时间步都偏爱 A"被读成 "AA"。
5. 满足条件的加入 `pred_index_array` / `scores_array`，最后组成识别文本。

> **⚠️ 小白避坑：** 如果字典顺序错了（比如模型训练用 `0->空格, 1->A`，配置里把顺序写反了），模型置信度会很高，但整串文字全错。遇到"OCR 输出乱码"，先核对字典文件和模型是否配对。

**车牌上连续两个 8 会不会被吃掉？** 按上面的循环，把占位符记为 □，逐个读 `8、8、□、8、A、A`。第一次读到 8，写出 8。第二个与前一个相同，跳过。□ 自己不写进结果，但它也会更新 prev_char。第四步的 8 与 □ 不同，所以还会写出一个 8。两个 A 只写一次，最终得到 88A。

如果先把占位符全删掉，再把重复字符合并，就会错误地得到 8A。还有一个容易混淆的词叫“时间步”。这里是在同一张文字图里按位置读取序列，不需要真的输入六帧视频。

## 2. 分割：给每个像素分配类别

检测框只描述"外围矩形"；**语义分割**给图像上每个空间位置都分配一个类别标签。

<details class="source"><summary>读源码 · 类别轴最大值和掩码门槛</summary>

**S · pplcore-std 0.6.65**　`src/models/segmentation/solo_semantic.rs` 第 178～214 行

```rust,ignore
fn postprocess(
    masks_pred: ArrayView4<f32>,
    class_names: Arc<[String]>,
    input_height: usize,
    input_width: usize,
    frame_height: usize,
    frame_width: usize,
    mask_threshold: f32,
    min_mask_num_per_object: usize,
) -> Segmentation {
    let semantic_labels_pred = masks_pred.map_axis(Axis(1), |arr| {
        let index = arr.argmax_skipnan().unwrap() + 1;
        let max = sigmoid(arr[index - 1]);
        match max > mask_threshold {
            true => index as f32,
            false => 0.,
        }
    });
    let semantic_labels_pred = semantic_labels_pred.insert_axis(Axis(0));
    let semantic_labels_pred =
        resize_nearest(semantic_labels_pred.view(), input_height, input_width).unwrap();
    let semantic_labels_pred =
        resize_nearest(semantic_labels_pred.view(), frame_height, frame_width).unwrap();

    let mut total_masks = vec![];
    let mut total_labels = vec![];
    let mut total_scores = vec![];

    let label_max = *semantic_labels_pred.max_skipnan() as usize;
    for label in 1..label_max + 1 {
        let single_class_masks_pred = semantic_labels_pred.map(|v| *v as usize == label);
        if single_class_masks_pred.iter().filter(|&v| *v).count() > min_mask_num_per_object {
            total_masks.extend_from_slice(single_class_masks_pred.as_slice().unwrap());
            total_labels.push(label);
            total_scores.push(1f32);
        }
    }
```

</details>

读法：

1. 模型输出 `masks_pred` 形状类似 `[N, C, H, W]`（每个像素在 C 个类别上的分数）。
2. 沿**类别轴（Axis(1)）**找最大值 `argmax`：
   - `+1` 是为了给"背景/无目标"留出标签 0；
   - 用最大值对应的原始值做 `sigmoid` 当置信度；
   - 超过 `mask_threshold` 才保留该类别标签，否则赋 0（背景）。
3. 先 `resize_nearest` 到模型输入尺寸 `(input_height, input_width)`，再 resize 到原图 `(frame_height, frame_width)`。
4. 对每个标签 `1..=max`，统计该类别像素数量，**超过 `min_mask_num_per_object`** 才作为有效 mask 输出（太小的碎片不要）。
5. 最终收集 `masks`、`labels`、`scores` 组成 `Segmentation`。

**手算简化例子：** 某个像素的三个类别原始值分别是 `(0.2, 0.9, 0.4)`：

- `argmax` 是下标 1（值 0.9），加 1 得到标签 2；
- `sigmoid(0.9) ≈ 0.71`（如果原始值不是 logit 而是已经过 sigmoid 的要按具体实现核对）；
- 若 `mask_threshold = 0.7`，`0.71 > 0.7` → 保留标签 2；否则变成 0。

### 分割 mask vs 报警 mask_filter

这是两个完全不同的东西，只是中文都叫"掩码"：

| | 分割模型的 mask | 报警 `mask_filter` 的屏蔽区 |
|---|---|---|
| 是什么 | 模型输出的像素级类别/区域 | 平台上画的"不想管"多边形 |
| 存在哪 | `ItemResult.segmentation` | 动态布控规则 `AlarmRule.mask_areas` |
| 谁用 | 下游业务（面积统计、区域判断等） | 报警过滤器链：落在屏蔽区里的目标被删掉 |

## 3. `Encode`：什么时候生成报警 JPEG

前面讲的是模型推理链。最后输出侧还有一步：把**报警画面**编码成 JPEG 放进 `output_images`，供客户端展示。这个节点是 `pplcore_std::Encode`。

<details class="source"><summary>读源码 · 检查上下文与报警状态</summary>

**S · pplcore-std 0.6.65**　`src/nodes/encode.rs` 第 75～164 行

```rust,ignore
async fn initialize(&mut self, ctx: &Context, _: ResourceCollection) {
    // 图片仓不需要进行编码
    self.is_image = ctx.name.contains("image");
}

async fn exec(&mut self) -> Result<()> {
    if let Ok(envelope) = self.inp.recv().await {
        if !self.skip(&envelope).await {
            let mut output_images = HashMap::new();
            let frame = envelope.get_ref();
            {
                let frame = frame.read().await;

                debug!(
                    "running encoder for frame {:?}, metas keys {:?}",
                    frame.frame_id,
                    frame.metas.keys().collect::<Vec<&String>>()
                );

                let has_alarm = {
                    let mut alarm_found = false;
                    for item in frame.items.values() {
                        if item.has_alarm() {
                            alarm_found = true;
                            break;
                        }
                    }
                    (alarm_found || frame.has_alarm()) && !self.is_image
                };
                if has_alarm {
                    for target in &self.params.targets {
                        let images = target.extract(&self.params, &frame);
                        ...
                    }
                }
            }
            {
                let mut frame = frame.write().await;
                frame.output_images.extend(output_images.into_iter());
            }
        }
    }
    self.out.send(envelope).await.ok();
}
```

</details>

关键条件：

1. `!self.skip(&envelope).await`：帧带 `skipped` 标记就跳过编码；
2. `self.is_image` 在 `initialize` 里看节点上下文名是否包含 `"image"`——图片仓不需要编码；
3. `has_alarm`：遍历所有 `frame.items`，任一目标 `has_alarm()`，或者整帧 `frame.has_alarm()`，**且不是图片仓**，才进入编码；
4. 否则 `has_alarm` 为假，**不会生成任何 JPEG**。

命中后：

<details class="source"><summary>读源码 · 编码并合并到 output_images</summary>

**S · pplcore-std 0.6.65**　`src/nodes/encode.rs` 第 108～140 行

```rust,ignore
let mut worker = self.encoder.worker.lock().await;
for (uri, image) in images {
    debug!("frame_id({}) encode image({uri})", frame.frame_id);
    let image = image.as_ref();
    if let Some(encoded_image) = worker.encode(image.as_mpp_ref()).await
    {
        output_images.insert(
            uri,
            Image {
                nbytes: encoded_image.len(),
                stride: encoded_image.len(),
                blob: encoded_image.into(),
                pixel_format: PixelFormat::BGR,
                image_format: ImageFormat::Jpeg,
                width: image.width,
                height: image.height,
                mat: vec![].into(),
                batch_size: 1,
                item_idx: None,
            },
        );
    }
    debug!("frame_id({}) encoded", frame.frame_id);
}
```

</details>

- 按 `params.targets`（默认是整帧，也可按类别裁剪目标图）提取要编码的图；
- 用编码器 worker 编码成 JPEG 字节，放进 `Image`（`image_format = Jpeg`、`pixel_format = BGR`、`mat` 为空）；
- 写入 `frame.output_images[uri]`，下游输出节点会把它们带回客户端。

> **⚠️ 和模型调试图的区别：** 模型调试图（`PPLCORE_STD_DUMP_MODELS`、`debug_mode`）是**排障旁路**，不走 `Encode`，也不会因为报警标志而生成；`Encode` 是**业务输出**，只有出现报警（或帧报警）且不是图片仓时才编码。两者不要混淆。

**同一张图能同时产生三种大小完全不同的结果。** 一行“88A”是文字序列。分割图是很多格的类别编号，还得知道每格对应原图的哪一块。JPEG 是压缩后的一串字节，字节长度取决于图像内容和编码设置。三者都可能伴随同一帧返回。

要算区域面积，先确定拿到的是类别编号图，还是仅供显示的彩色叠加图。若一张 4 × 4 标签图中有 3 格为目标，且它恰好无补边地覆盖原图 8 × 8，每一格代表 2 × 2 个像素，粗略面积是 12 个原图像素。若输入补过边，就得先去掉不对应原画面的区域。不能把 JPEG 文件大小或彩色叠加图里某个颜色的数量直接当成目标面积。

## 4. 三个排障方向

| 现象 | 先查什么 |
|---|---|
| OCR 结果乱码/全是错字 | 字典顺序、特殊 token、时间步重排与连续重复过滤规则 |
| 分割结果全黑/区域全空 | 输出轴顺序（NCHW/NHWC）、类别轴 `argmax`、`mask_threshold`、`min_mask_num_per_object` |
| 有框、有报警，但没有报警 JPEG | 图里有没有接 `Encode` 节点、节点上下文名是否被识别为图片仓、`has_alarm`（目标/帧）是否真的为真、是否被 `skipped` |

## 5. 自测

1. OCR 解码时为什么要过滤 `padding_token`、`unknown_token` 和"和前一个字符相同"？
2. 分割输出里 `argmax + 1` 的 `+1` 是为了什么？`mask_threshold` 不满足时会怎样？
3. 分割 `ItemResult.segmentation` 和报警 `mask_filter` 有什么区别？
4. `Encode` 在什么条件下不会生成 JPEG？至少说出三种。

<details><summary>参考答案</summary>

1. 过滤填充符/未知符避免把无意义占位和未知字符拼进文本；过滤与前一个字符相同的重复项用于处理 CTC 式解码中连续时间步输出同一字符的情况。
2. 给背景/无目标保留标签 0；不满足阈值时该像素标签被置为 0（背景）。
3. 前者是模型输出的像素级类别/区域，存在 `ItemResult.segmentation`；后者是平台规则里画的"屏蔽区"多边形，由报警 `mask_filter` 删除落在其中的目标。
4. 帧带 `skipped`；节点上下文名包含 `image`（图片仓）；目标与帧都没有报警标志（`has_alarm` 为假）。

</details>
