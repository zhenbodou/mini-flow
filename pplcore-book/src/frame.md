# 一帧里装了哪些东西

假设摄像头送来第 42 帧。把它想成一份大家接力填写的记录。左栏放图片，右栏放每个目标的结果。下面的 ID 为讲解自定，源码不保证 IMAGE 恰好是 0。

```text
Envelope.info    partial_id=7   from_addr=3   skipped=false
└─ ArcFrameResult
   ├─ frame_id=42   pts=1680
   ├─ images["original_image"] → 宽、高、像素格式、像素存储、矩阵
   ├─ items[10] → IMAGE，覆盖整张图
   ├─ items[21] → person，框 A，track_id=5
   ├─ items[22] → face，框 B，属性字典、关键点……
   └─ binds → [(21,22)]
```

<details class="source"><summary>读源码 · FrameResult 与 ArcFrameResult</summary>

**M · flow-message 0.8.42**　`src/algo_base/frame.rs` 第 10～39 行

```rust,ignore
#[derive(Default)]
pub struct FrameResult {
    // -- const --
    pub frame_id: usize,
    pub usr_frame_id: usize,
    pub pts: usize,
    pub recv_ts: usize,
    pub task_info: MetaInfo,
    // const container, mutable value
    pub items: HashMap<usize, crate::dr::Dr<ItemResult>>,
    // -- mutable container, const value --
    pub failed_tracks: RecordVec<FailedItem>,
    pub binds: RecordVec<(usize, usize)>,
    pub images: HashMap<String, Image>,
    pub output_images: HashMap<String, Image>,
    // -- mutable --
    pub metas: MetaInfo,
    pub metas_record: HashMap<String, usize>,
}

pub type FrameResultWithLock = RwLock<crate::dr::Dr<FrameResult>>;
#[cfg(feature = "python")]
pub type ArcFrameResult = crate::with::With<Arc<FrameResultWithLock>, pyo3::PyObject>;
#[cfg(not(feature = "python"))]
pub type ArcFrameResult = crate::with::With<Arc<FrameResultWithLock>>;

impl From<FrameResult> for ArcFrameResult {
    fn from(value: FrameResult) -> Self {
        let frame = Arc::new(RwLock::new(crate::dr::Dr::new(value)));
        #[cfg(not(feature = "python"))]
```

</details>

<details class="source"><summary>读源码 · 一个目标能附带哪些结果</summary>

**M · flow-message 0.8.42**　`src/algo_base/item.rs` 第 13～37 行

```rust,ignore
#[derive(Clone)]
pub struct ItemResult {
    // -- const --
    pub frame_id: usize,
    pub item_id: usize,
    pub category: String,
    pub normed_rect: Rect,
    pub rect: Rect,
    pub quality: f32,
    pub confidence: f32,
    pub track_id: usize,
    pub track_state: TrackState,
    pub keypoints: Option<Keypoints>,
    pub segmentation: Option<Segmentation>,
    pub ocr_text: Option<OCR>,
    // -- mutable container, const value --
    pub filtered_nodes: HashSet<u64>,
    pub regressed_results: HashMap<String, Regression>,
    pub classified_results: HashMap<String, Classify>,
    pub features: HashMap<String, Feature>,
    // -- mutable --
    pub metas: MetaInfo,
    pub metas_record: HashMap<String, usize>,
    pub describe: DescribeItem,
}
```

</details>

<details class="source"><summary>读源码 · 图像的存储与描述</summary>

**M · flow-message 0.8.42**　`src/algo_base/image.rs` 第 84～95 行

```rust,ignore
pub struct Image {
    pub blob: BlobProxy<u8>,
    pub mat: BlobProxy<f64>,
    pub batch_size: usize,
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub nbytes: usize,
    pub pixel_format: PixelFormat,
    pub image_format: ImageFormat,
    pub item_idx: Option<ItemIdx>,
}
```

</details>


## 这几个 ID 不可互换

| 名称 | 回答什么 | 用错时的表现 |
|---|---|---|
| from_addr | 这封信从哪个地址来 | 把不同流的日志串在一起 |
| partial_id | 这个信封应排在哪 | 用它查 items 可能查不到 |
| frame_id / pts | 哪一帧、对应哪个时间位置 | 跳帧后用帧数直接代替秒数 |
| item_id | 这条结果记录是哪一个 | 属性写到另一个人身上 |
| track_id | 跨帧看，哪些检测属于同一条轨迹 | 每帧都把同一人当新目标，持续时间累计异常 |
| item_idx.idx | 裁剪图来自哪个 item_id | 分类结果找不到原对象 |
| batch_index | 本次模型输入的第几个样本 | 同一帧里多人取到了同一张裁剪图 |

在 42 帧里，item 21 和 22 同时出现，用 binds 表示人体和脸的关联。到了 43 帧，人体可能变成另一条 item 记录，跟踪器仍能给它 track_id 5。**同帧的关联和跨帧的连续性是两种不同关系。**

## 为什么到处是 read().await、write().await、drop(frame)

先从里面读别名。FrameResult 放在 Dr 包装中，外面是读写锁，再用 Arc 共享，最外层还有 With 包装，启用 Python 时类型也有区别。第一遍把它读成「多处能持有同一份帧记录，需要按读写规则访问」。

```rust,ignore
let frame = arc_frame.read().await;
let ids: Vec<_> = frame.items.values().map(|x| x.item_id).collect();
drop(frame); // 释放本次读锁，ids 里的整数仍可用
```

读锁允许多个读者。写入新框时要获得写锁。如果还握着读锁，又去等待同一份数据的写锁，可能把自己堵住。SyncInference 先收集整数 ID，再释放读锁，后续按 ID 找回目标。`drop(frame)` 放掉本次访问资格，底层帧仍由其他把手持有。

注意 `frame.items.values()` 来自 HashMap，遍历次序不应当成业务顺序。拿第一个人和第一张脸配对很危险。找回填关系看 item_idx 和 binds，找轨迹看 track_id。
