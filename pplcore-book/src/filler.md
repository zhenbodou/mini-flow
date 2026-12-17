# Filler 怎样把一行数字交还给正确的人

假设两帧里有三张人脸小图。模型执行一次，返回三行分类分数。你拿到一个 3×2 数组，怎样知道第三行是给谁的？关键是进入模型之前，BatchInput 保留了分组和 item_idx。

```text
帧 A → [图 a，idx=21] [图 b，idx=24]
帧 B → [图 c，idx=15]

展平后的行     输出示例          回填位置
0             [0.9, 0.1]       A.items[21]
1             [0.2, 0.8]       A.items[24]
2             [0.6, 0.4]       B.items[15]
```

<details class="source"><summary>读源码 · Filler 接口的三个入口</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 33～65 行

```rust,ignore
pub trait Filler: Sync {
    /// 返回当前 Filler 会写入 ItemResult 的分类域和回归域，供并发安全的推理图片转储精确筛选结果。
    #[cfg(feature = "image_rs")]
    fn inference_dump_domains(&self, _tag: &str) -> (Vec<String>, Vec<String>) {
        // 非分类 Filler 默认没有需要声明的域，避免要求所有现有模型实现额外方法。
        (Vec::new(), Vec::new())
    }

    /// 返回已处理输出的偏移量
    #[allow(unused_variables)]
    fn fill_frame(
        &self,
        result_view: &ResultView,
        mat: &BlobProxy<f64>,
        frame_result: &mut FrameResult,
        bind_id: usize,
    ) -> usize {
        0
    }

    #[allow(unused_variables)]
    fn fill_item(
        &self,
        result_view: &ResultView,
        mat: &BlobProxy<f64>,
        tag: &str,
        item_result: &mut ItemResult,
        frame_height: usize,
        frame_width: usize,
    ) {
    }

    async fn fill<'a>(
```

</details>

<details class="source"><summary>读源码 · 默认 fill 准备数组和写锁</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 65～100 行

```rust,ignore
async fn fill<'a>(
    &self,
    mut output_list: OutputList<'a>,
    datas: &[(Vec<&'a Image>, &'a ArcFrameResult)],
) {
    if output_list.is_empty() || output_list[0].2 == 0 {
        return;
    }

    let output_list = output_list
        .iter_mut()
        .map(|(name, shadow, size)| {
            shadow.to_host();
            let tensor = shadow.origin();
            (name, tensor.cast(mpp::DType::float32()), size)
        })
        .collect::<Vec<_>>();

    let output_list = output_list
        .iter()
        .map(|(name, tensor, size)| {
            let ndarray = tensor.sync_to_array().wait().unwrap();
            (name, ndarray, size)
        })
        .collect::<Vec<_>>();

    let mut results_view = HashMap::new();
    let mut offset = 0;
    for (datas, frame) in datas {
        if datas.is_empty() {
            continue;
        }

        let mut frame = frame.write().await;
        let (frame_height, frame_width) = {
            let image = frame.images.get("original_image").unwrap();
```

</details>

<details class="source"><summary>读源码 · 两遍遍历、切片与偏移</summary>

**S · pplcore-std 0.6.65**　`src/models/mod.rs` 第 101～161 行

```rust,ignore
    (image.height, image.width)
};

let mut datas_size = 0;
for data in datas.iter() {
    for (k, v, &&mut size) in output_list.iter() {
        results_view.insert(
            k.as_str(),
            v.slice_axis(
                Axis(0),
                Slice {
                    start: (offset + datas_size) as _,
                    end: Some(size as _),
                    step: 1,
                },
            ),
        );
    }
    let item_idx = data
        .item_idx
        .as_ref()
        .expect("preprocessed image should have item_idx")
        .idx;
    let data_size = self.fill_frame(&results_view, &datas[0].mat, &mut frame, item_idx);
    datas_size += data_size;
}
if datas_size == 0 {
    // 如果fill_frame没有新增items，假定输出的layout非平铺
    // 目前没有办法获知平铺输出时，每帧输出的长度
    datas_size = datas.len();
}
let data_span = datas_size / datas.len();

for (i, data) in datas.iter().enumerate() {
    for (k, v, _) in output_list.iter() {
        results_view.insert(
            k.as_str(),
            v.slice_axis(
                Axis(0),
                Slice {
                    start: (offset + i * data_span) as _,
                    end: Some((offset + (i + 1) * data_span) as _),
                    step: 1,
                },
            ),
        );
    }

    if let Some(item_idx) = &data.item_idx {
        self.fill_item(
            &results_view,
            &data.mat,
            &item_idx.tag,
            frame.items.get_mut(&item_idx.idx).unwrap(),
            frame_height,
            frame_width,
        );
    }
}

offset += datas_size;
```

</details>


## 默认 fill 的第一遍和第二遍

第一遍准备可读结果。空输出或首个输出记录大小为零时会提前返回。默认实现把输出拿到 Host、转为 float32 数组视图。按帧分组拿写锁，从 original_image 取得原图尺寸。`results_view` 是按输出名字查数组切片的字典。

接下来尝试 fill_frame。这类逻辑可以在帧上新增目标，并告诉外层用了多少输出位置。若累计 datas_size 为 0，代码按本组图片数作为跨度，再算 `data_span = datas_size / datas.len()`。第二遍按 i 取出每张图对应的范围，再把 data.mat、tag 和 frame.items 中对应的可修改目标交给 fill_item。

用上面三张图，假设每张只占一行，fill_frame 没有消耗额外行：

| 正在处理 | 组起点 offset | data_span | 本组 i | 结果行的半开区间 |
|---|---:|---:|---:|---|
| A 的图 a | 0 | 1 | 0 | [0,1) |
| A 的图 b | 0 | 1 | 1 | [1,2) |
| B 的图 c | 2 | 1 | 0 | [2,3) |

[0,1) 表示取第 0 行，不包含第 1 行。这里 offset 属于**模型输出数组**，上一章 Batching.offset 属于**等待发送的输入容器**。两个变量同名，生命周期和单位不同。

## 必须再看具体实现

默认路径第一遍传给 fill_frame 的是 datas[0].mat，第二遍给 fill_item 的才是当前 data.mat。默认跨度还假设一组内能均分。遇到每张样本结果长度不同、输出布局特殊或需要设备端筛选时，先搜具体类型是否重写 async fn fill。DetectorAnchorBase 会把整个 fill 转给另一个对象，不能直接拿这张三行分类表解释所有检测模型。

**记住两个动作**：检测常向帧里新增若干 ItemResult；属性模型通常找到已有 item，在它身上新增一个属性域。后一种情况下 items.len() 完全没变化，模型仍可能正确执行。
