# 为什么同一堆杂物需要跨帧身份

现在把画面从单帧切换到视频。第一帧中杂物框的左上角为 (100,100)，下一帧为 (104,99)。检测器只知道两张图片里各有一个框。若报警要求杂物持续出现 10 秒，谁负责判断它们是不是同一堆？这就是跟踪器要提供的联系。

## 跟踪之前先理顺次序

标准库自己的 `pplcore_std::Reorder` 以 seq_id=0 开始，用 BTreeMap 暂存未来的消息。输入序号 2、0、1 时，2 暂存，0 直接发出，1 到达后再把连续的 2 释放。与 mini-flow 相比，注意它读了 from_addr，并且对乱序下界和结束缓存使用断言，不要照搬 mini-flow 的错误类型。

<details class="source"><summary>读源码 · seq_id、cache 和释放连续段</summary>

**S · pplcore-std 0.6.65**　`src/nodes/reorder.rs` 第 46～89 行

```rust,ignore
async fn exec(&mut self, _: &Context) -> Result<()> {
    if let Ok(msg) = self.inp.recv_any().await {
        self.input_num += 1;
        let id = msg
            .info()
            .partial_id
            .expect("partial_id required by reorder");
        let from_addr = msg.info().from_addr.unwrap();
        assert!(id >= self.seq_id);
        if id == self.seq_id {
            self.seq_id += 1;
            self.out.send_any(msg).await.ok();
            self.output_num += 1;
        } else {
            self.cache.insert(id, msg);
        }

        let mut stop = self.seq_id;
        for &id in self.cache.keys() {
            assert!(id >= self.seq_id);
            if id == self.seq_id {
                self.seq_id += 1;
            } else {
                stop = id;
                break;
            }
        }
        if stop != self.seq_id {
            let rest = if stop > self.seq_id {
                let rest = self.cache.split_off(&stop);
                std::mem::replace(&mut self.cache, rest)
            } else {
                std::mem::take(&mut self.cache)
            };

            for (_, msg) in rest {
                self.out.send_any(msg).await.ok();
                self.output_num += 1;
            }
        }
        info!(
            "node[{:?}] input num: {}, output num: {}, cache len: {}, stream_id: {}",
            self.name,
            self.input_num,
```

</details>


举一个断点思考题。只有 2 在缓存，当前期待 1，接收结束时会发生什么？标准库这份实现的接收失败分支断言缓存为空。另一个容易读错的点是 cache 按序号索引，from_addr 在这段中用于日志，不能由此推断一个实例内按地址分了很多独立队列。

下章的城管生成图使用裸名字 `Reorder`。与本节完整注册名不同，本节只用来学习原理，不能断言它们调用了同一个实现。

## 跟踪节点把一帧拆成几组

<details class="source"><summary>读源码 · 按处理类别和节点屏蔽信息挑选并排序</summary>

**S · pplcore-std 0.6.65**　`src/nodes/trackers/iou_tracker.rs` 第 92～137 行

```rust,ignore
async fn exec(&mut self, _: &Context) -> Result<()> {
    if let Ok(ea) = self.inp.recv().await {
        self.input_num += 1;
        if !self.skip(&ea).await {
            let result = ea.get_ref();
            let filter_fn = |v: &ItemResult| {
                !v.filtered_nodes.contains(&self.hash_name)
                    && (self.process_classes.iter().any(|c| c == &v.category))
            };
            for vec in self.ids.values_mut() {
                vec.clear();
            }

            for vec in self.rects.values_mut() {
                vec.clear();
            }

            let (width, height): (usize, usize) = {
                let frame = &*result.read().await;
                // 按 category 分组，每组内按 rect 坐标 (x1, y1) 排序，
                // 保证 ids/rects 的插入顺序确定且一一对应
                let mut by_category: HashMap<&str, Vec<&ItemResult>> = HashMap::new();
                for x in frame.items.values().filter(|x| filter_fn(x)) {
                    by_category.entry(x.category.as_str()).or_default().push(x);
                }
                for items in by_category.values_mut() {
                    items.sort_by(|a, b| {
                        a.rect
                            .x1
                            .partial_cmp(&b.rect.x1)
                            .unwrap_or(std::cmp::Ordering::Equal)
                            .then_with(|| {
                                a.rect
                                    .y1
                                    .partial_cmp(&b.rect.y1)
                                    .unwrap_or(std::cmp::Ordering::Equal)
                            })
                    });
                }
                for x in by_category.values().flatten() {
                    self.ids.get_mut(&x.category).unwrap().push(x.item_id);
                    self.rects.get_mut(&x.category).unwrap().push(x.rect);
                }
                let original_image = &frame.images["original_image"];
                (original_image.width, original_image.height)
            };
```

</details>

<details class="source"><summary>读源码 · 把内部结果写回 item</summary>

**S · pplcore-std 0.6.65**　`src/nodes/trackers/iou_tracker.rs` 第 139～163 行

```rust,ignore
let (results, filtered_item_ids, died_track_ids) = self
    .tracker
    .get_mut(process_type)
    .unwrap()
    .track(self.rects[process_type].as_slice(), width, height);
{
    let mut frame = result.write().await;
    for result in results.iter() {
        let item = frame
            .items
            .get_mut(&self.ids[process_type][result.index])
            .unwrap();
        item.track_id = result.track_id;
        item.track_state = result.track_state;
        item.metas.insert(
            "motion_state".to_string(),
            Value::String(result.motion_state.to_string()),
        );

        if *PPLCORE_STD_DESCRIBE {
            add_tracker_info(item)
        }

        debug!("item metas: {:?}", item.metas);
    }
```

</details>

<details class="source"><summary>读源码 · 从 sigma_iou 计算代价门槛</summary>

**S · pplcore-std 0.6.65**　`src/utils/tracker/iou_tracker.rs` 第 209～221 行

```rust,ignore
impl Tracker {
    pub fn new(config: Arg) -> Self {
        let params: TrackerParams = config.try_into().unwrap();
        let threshold = 1f32 - params.sigma_iou;

        Self {
            params,
            threshold,
            frame_count: 0,
            track_count: 0,
            tracks: HashMap::new(),
        }
    }
```

</details>

<details class="source"><summary>读源码 · 构造配对代价与求解</summary>

**S · pplcore-std 0.6.65**　`src/utils/tracker/iou_tracker.rs` 第 228～264 行

```rust,ignore
fn update_trackers(&mut self, rects: &[Rect], frame_width: usize, frame_height: usize) {
    self.frame_count += 1;
    let mut updated_track_ids: HashSet<usize> = HashSet::new();
    let mut matched_det_ids: HashSet<usize> = HashSet::new();

    // Step 1: match tracker and det_boxes
    if !self.tracks.is_empty() {
        // Step 1.1: generate cost matrix
        let mut track_ids = Vec::new();
        let (height, width) = (self.tracks.len(), rects.len());
        let mut mat_cost: Array2<f32> = Array::zeros((height, width));

        for (i, (&track_id, track)) in self.tracks.iter_mut().enumerate() {
            track_ids.push(track_id);
            let min_frame_id = track.frame_ids[0];
            for (j, rect) in rects.iter().enumerate() {
                let result = DetectionResult::from_rect(rect);
                let c = track
                    .cost_generator
                    .get_cost((self.frame_count - min_frame_id) as f32, &result);
                mat_cost[[i, j]] = c.main_cost;
            }
        }

        // Step 1.2: match cost with linear_sum_assignment
        let (row_indexes, col_indexes) = linear_sum_assignment(mat_cost.view());

        for (&row_index, &col_index) in row_indexes.iter().zip(col_indexes.iter()) {
            let track_id = track_ids[row_index];
            let matched_rect = rects[col_index];

            if mat_cost[[row_index, col_index]] <= self.threshold {
                let track = self.tracks.get_mut(&track_id).unwrap();
                track.update(
                    self.frame_count,
                    DetectionResult::from_rect(&matched_rect),
                    self.params.max_history_len,
```

</details>

<details class="source"><summary>读源码 · 轨迹是否可以输出</summary>

**S · pplcore-std 0.6.65**　`src/utils/tracker/iou_tracker.rs` 第 340～367 行

```rust,ignore
fn get_results(&mut self) -> (Vec<IOUTrackResult>, Vec<usize>, Vec<usize>) {
    let (mut track_results, mut died_track_ids) = (vec![], vec![]);
    let mut filtered_item_ids: Vec<usize> = vec![];

    for (&track_id, track) in self.tracks.iter_mut() {
        if let TrackState::Die = track.track_state {
            died_track_ids.push(track_id);
            continue;
        }

        if let TrackState::Miss = track.track_state {
            continue;
        }
        if track.num_miss > 0 {
            warn!(
                "track({}) num_miss({}) > 0, state: {:?}",
                track.track_id, track.num_miss, track.track_state
            );
        }
        if track.num_valid < self.params.min_boxes || track.max_score < self.params.sigma_h {
            debug!("[real vs thres] track({}) skipped, num_vaild({} >= {}), max_score({} >= {}), num_miss({} <= 0)", track.track_id, track.num_valid, self.params.min_boxes, track.max_score, self.params.sigma_h, track.num_miss);
            filtered_item_ids.push(track.index);
            continue;
        }

        track_results.push(IOUTrackResult {
            index: track.index,
            track_id,
```

</details>


先按类别挑选，并保持 ids 与 rects 的下标一一对应。假设某组 ids=[21,38]、rects=[A,B]。内部算法返回 index=1 时，要用 ids[1] 找到 38，不能直接去 frame.items[1]。这也是为什么调试时要把内部下标和 item_id 一起记下来。

跟踪器为历史轨迹和当前框计算配对代价，行是旧轨迹，列是当前检测。下面用简化代价表学习线性分配，实际代价由 cost_generator 决定。

| | 当前框 A | 当前框 B |
|---|---:|---:|
| 旧轨迹 5 | 0.10 | 0.20 |
| 旧轨迹 9 | 0.11 | 0.90 |

若先给 5 挑最小的 A，9 只好选 B，总代价 1.00。若 5 挑 B、9 挑 A，总代价只有 0.31。`linear_sum_assignment` 要考虑整张表，之后代码还会对匹配项检查代价门槛。未匹配检测和历史轨迹还要分别处理新增和丢失。

| 参数 | 读代码时看哪里 |
|---|---|
| sigma_iou | threshold 初始化为 1−sigma_iou，配对代价小于等于它才接纳 |
| min_boxes | 有效命中次数不足会进入过滤列表 |
| sigma_h | 轨迹历史最大分数仍低于它也会被筛掉 |
| miss_tolerance | 跟丢后的状态更新，需看 track 状态机 |
| max_history_len | 向历史记录保留多少信息，与报警持续秒数不同 |

当前标准库还会对部分绑定的 face、head、plate 联动处理。track_state 是 Miss 或 Die 时要看不同分支，死亡轨迹 ID 会供后续状态清理使用。

**为什么不能把 NMS 当作跟踪？** NMS 在同一张图里去重，跟踪在不同帧之间续接身份。两处都可能出现 IoU，比较对象和目的不同。
