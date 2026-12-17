# OCR、分割和输出图片分别做什么

## OCR 把一串位置解释成文字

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

    // https://git-core.megvii-inc.com/FaceTeam/snapx/baseocr/-/blob/39c780e6cd05bc2ba74f48a7b2cbf124f061f37a/baseocr/models/textrecog/decoders/crnn_decoder.py#L87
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

            debug!("row scores after softmax: {:?}", ndarray);
            debug!(
                "max_idx: {}, dict_str: {}, max_score: {}",
                max_idx, self.dictionary.dict[max_idx], ndarray[max_idx]
            );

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


OcrRec 使用字典把索引解释成字符。读这里先看四维数组怎样重排，再看沿哪个轴逐个位置遍历。每个位置对候选做 softmax，拿最大索引查字典，还会处理前一个字符和特殊 token。举个简化例子，连续两个位置都偏向字母 A，解码器需要判断它是一个字符跨两个位置，还是确实有两个 A。要核查 padding token 和重复字符规则。字典顺序错误时，置信度可以很高而整串文字全错。

## 分割为每个位置分配类别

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


检测框只描述外围矩形，语义分割还给每个空间位置一个类别。这里在类别轴上找最大项，索引加一以留出 0，再对最大原始值做 sigmoid。超过 mask_threshold 才保留该标签，否则变成 0。假设三个通道最大值在下标 1，转换后分数 0.82，门槛 0.7，就得到标签 2。还要看后续区域处理和最小像素数量。这个 mask 是模型输出，与报警规则中「屏蔽某片区域」的 mask_filter 意义不同。

## Encode 何时会产生 JPEG

<details class="source"><summary>读源码 · 检查上下文与报警状态</summary>

**S · pplcore-std 0.6.65**　`src/nodes/encode.rs` 第 75～107 行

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
                        // 这里不会卡住，因为 encoder 目前不是并行节点，不会和别人争抢读写锁
```

</details>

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
            }
        }
    }
    {
        let mut frame = frame.write().await;
        frame.output_images.extend(output_images.into_iter());
    }
}
self.out.send(envelope).await.ok();
```

</details>


Encode 检查跳过标记、上下文是否被识别成图片模式、帧或目标是否已有报警。当前这个实现的 has_alarm 条件包含 !self.is_image。命中后再根据 targets 提取要编码的图，成功编码后把 JPEG 记录写入 output_images。这个阶段发生在业务输出侧。模型调试图的存储走另一条路径，打开模型 dump 不会替业务生成报警。

**三个排障方向**：文字乱码看标签表，分割区域全黑看输出轴和阈值，有框却没有报警 JPEG 则先确认图里是否接了 Encode、上下文类型和报警标志。
