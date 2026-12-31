# 为什么同一堆杂物需要跨帧身份

> **🎯 本章目标**  
> 检测器每帧只看一张图。第一帧杂物框左上角 `(100,100)`，下一帧变成 `(104,99)`——检测器只知道"这两张图里各有一个框"，不知道它们是不是同一堆。读完这一章你要能回答：  
> 1. 为什么"持续 10 秒"这种规则需要跟踪器？  
> 2. `track_id` 是怎么给同一目标续上身份的？  
> 3. 跟踪器怎么判断"这个新框属于哪条旧轨迹"？为什么不能贪心地一个个配？  
> 4. 跟踪器的几个参数（`sigma_iou`、`min_boxes`、`sigma_h`、`miss_tolerance`、`max_history_len`）各管什么？

## 1. 先解决一个前置问题：帧要按顺序到

在跟踪之前，图上通常先有一个 `Reorder`。它和 mini-flow 里你手推过的"按 `partial_id` 排序"是一回事的放大版。

<details class="source"><summary>读源码 · seq_id、cache 和释放连续段</summary>

**S · pplcore-std 0.6.65**　`src/nodes/reorder.rs` 第 46～95 行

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
            self.output_num,
            self.cache.len(),
            from_addr
        );
    } else {
        assert!(self.cache.is_empty());
    }
    Ok(())
}
```

</details>

把这段逻辑用纸笔角色扮演一下：

- 桌子上有一个按序号排好的暂存区 `cache`（`BTreeMap<id, msg>`），便签 `seq_id` 写着"下一封必须发出的序号"，初始为 0。
- 收到序号 2：不是当前期望的 0，放进暂存区。
- 收到序号 0：就是期望的 0 → 发出，`seq_id` 变 1；再扫暂存区，没有 1，停。
- 收到序号 1：发出 1，`seq_id` 变 2；扫暂存区发现有 2 → 也发出，`seq_id` 变 3。

和 mini-flow 相比，这版有几个值得注意的点：

1. **读了 `from_addr`**，但只用于日志的 `stream_id`，**不能由此推断一个实例内按地址分了多个独立队列**——`cache` 只按序号索引。
2. 对乱序下界用了 `assert!(id >= self.seq_id)`：如果收到已经发过的旧序号，会直接 panic。
3. 接收失败（通道关了）时 `assert!(self.cache.is_empty())`：如果暂存区里还有没发出去的乱序消息，会 panic。所以"只剩序号 2 在缓存、期待 1，然后流结束"这种情况，在这份实现里会被断言抓住。
4. 下章的城管生成图里用的是**裸名字 `Reorder`**（来自 `flow-rs`），和这里的完整注册名 `pplcore_std::Reorder` 是不同实现，不能断言行为完全一样。

## 2. 跟踪节点把一帧拆成几组

跟踪器 `IoUTracker` 的输入是一帧，输出还是同一帧，只是给部分目标的 `track_id` / `track_state` 填上了值。

### 2.1 先筛选、分组、排序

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

逐句读：

1. **选谁跟踪**：只处理 `process_classes` 里的类别（比如 `urban_sundry`），且目标的 `filtered_nodes` 里不包含本跟踪器地址。
2. **清空上一帧的临时数组**：`ids` 和 `rects` 按类别存，每帧先清掉。
3. **按类别分组**：同一帧里可能有多类目标，不同类别的跟踪器状态互不干扰。
4. **组内排序**：按 `rect.x1` 再按 `y1` 排序。为什么要排序？因为 `HashMap` 的遍历顺序不稳定；排序后 `ids` 和 `rects` 的插入顺序确定且一一对应。
5. **两个平行数组**：
   - `ids[类别] = [item_id, …]`
   - `rects[类别] = [rect, …]`
   - 例如 `ids = [21, 38]`、`rects = [A, B]`，下标 0 对 21/A，下标 1 对 38/B。
6. **拿原图宽高**：有些代价计算/预测会用到画面尺寸。

> **⚠️ 小白避坑：** 跟踪算法内部返回的是**这个组里的下标 `index`**，不是 `item_id`！代码要用 `ids[index]` 找到真正的目标 ID（比如返回 `index=1` 对应 `item_id=38`），不能拿去查 `frame.items[1]`。

### 2.2 写回结果

<details class="source"><summary>读源码 · 把内部结果写回 item</summary>

**S · pplcore-std 0.6.65**　`src/nodes/trackers/iou_tracker.rs` 第 129～163 行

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

`track` 返回三样东西：

- `results`：被跟踪上的目标结果（带 `index`、`track_id`、`track_state`、`motion_state`）；
- `filtered_item_ids`：**不合格、需要被过滤掉的**目标下标；
- `died_track_ids`：本帧结束（死亡）的轨迹 ID。

写回时：

- `frame.items[ self.ids[process_type][result.index] ]` → 用下标找到对应目标，写 `track_id`、`track_state`、`metas["motion_state"]`；
- 如果开了 `PPLCORE_STD_DESCRIBE`，加跟踪描述信息。

### 2.3 被筛掉的目标：写 `filtered_nodes`

后续源码（`iou_tracker.rs` 约 165～205 行）对 `filtered_item_ids` 做：

```rust,ignore
for index in filtered_item_ids.iter() {
    let item = frame.items.get_mut(&self.ids[process_type][*index]).unwrap();
    item.filtered_nodes.extend(self.related_nodes.to_owned());
}

for &track_id in died_track_ids.iter() {
    frame.failed_tracks.push(FailedItem {
        track_id,
        category: process_type.clone(),
    })
}
```

也就是说：

- 如果一条轨迹有效框数不足（`min_boxes`）或最大分数太低（`sigma_h`），本帧的这个目标会被标记为"过滤"：把跟踪器配置里的 `related_nodes`（例如报警节点地址）全部加进目标的 `filtered_nodes`。
- 下游报警节点在收集候选时会检查 `filtered_nodes.contains(&node_id)`，**看到就跳过**——所以"框还在 `frame.items` 里，但报警节点看不见它"。
- 死亡的轨迹放进 `frame.failed_tracks`，供有状态过滤器清理历史。

> **💡 重点：** "跟踪器把目标过滤掉"不是删除 `frame.items` 里的记录，而是**屏蔽给指定下游节点**。这是 `filtered_nodes` 的设计用途。

## 3. 跟踪器怎么决定"新框属于哪条旧轨迹"

### 3.1 先看配对代价和全局分配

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

用大白话拆解：

1. **每次 `update_trackers` 先 `frame_count += 1`**，记录当前是第几次更新。
2. **构造代价表**：行 = 已有轨迹（`tracks`），列 = 当前帧检测框 `rects`。每个格子 `(i, j)` 的代价由 `track.cost_generator.get_cost(...)` 算出来（默认基于 IoU 等）。代价越低表示"越像同一条轨迹"。
3. **求解全局最优配对**：`linear_sum_assignment`（匈牙利算法）给出一组一一配对的行列下标，使总代价最小。
4. **逐个检查门槛**：`if mat_cost[row][col] <= threshold`（门槛是 `1 - sigma_iou`）才算真正接受匹配；否则忽略，让该检测框变成新轨迹、该旧轨迹记为丢失。
5. 没匹配上的轨迹/检测框分别按新增或 Miss 处理（源码后续逻辑）。

### 3.2 为什么不能"每条旧轨迹贪心找最近的新框"？

看一张简化的代价表（行是旧轨迹，列是当前检测框）：

| | 当前框 A | 当前框 B |
|---|---:|---:|
| 旧轨迹 5 | 0.10 | 0.20 |
| 旧轨迹 9 | 0.11 | 0.90 |

- **贪心**：先给 5 挑最小代价的 A（0.10），9 只能选 B（0.90），总代价 = **1.00**。
- **全局最优**：5→B（0.20），9→A（0.11），总代价 = **0.31**。

全局分配虽然让 5 的代价稍微变大，但避免了 9 被迫接受一个完全不像的框（代价 0.90 能否通过还要看参数，下面用两组数比较）。**`linear_sum_assignment` 看的是整张表，不是一列一列地贪心。**

### 3.3 哪些轨迹能输出、哪些被过滤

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
            track_state: track.track_state,
```

</details>

`get_results` 的决定顺序：

1. `TrackState::Die` → 放进 `died_track_ids`（死亡），不输出；
2. `TrackState::Miss` → 本帧没匹配上，跳过（不输出，也不算过滤？见下）；
3. `num_valid < min_boxes` 或 `max_score < sigma_h` → 认为是误检/不稳定轨迹，把 `track.index` 放进 `filtered_item_ids`；
4. 其余 → 进入 `track_results`，写回目标的 `track_id` / `track_state`。

`TrackState` 常见取值：`New`（新出现）、`Update`（正常匹配更新）、`Miss`（这一帧没匹配上但还没死）、`Die`（结束）。

### 3.4 参数大白话

| 参数 | 默认/例子 | 管什么 | 调大/调小的直觉 |
|---|---|---|---|
| `sigma_iou` | 0.05 | `threshold = 1 - sigma_iou`，配对代价 ≤ 它才接受 | 调小会提高允许的最大代价，固定配对时更容易通过 |
| `min_boxes` | 1 | 一条轨迹累计有效命中次数少于它 → 过滤 | 调大 → 新出现一闪而过的框被过滤掉，更保守 |
| `sigma_h` | 0.0/0.3 | 轨迹历史最大分数低于它 → 过滤（当误检） | 调大 → 低分目标被过滤得更多 |
| `miss_tolerance` | 8/25 | 连续多少帧没匹配到后轨迹死亡 | 调大 → 目标短暂消失后更容易续上，但轨迹也可能挂太久 |
| `max_history_len` | 6/25 | 轨迹保留多少历史记录 | 和"报警持续秒数"不是一回事；主要影响跟踪内部预测/代价 |

> **注意：** 这些参数的默认值和具体语义在不同实现版本可能略有差异（`src/utils/tracker/iou_tracker.rs` 顶部注释、配置里的值以实际为准）。`max_history_len` **不是**让"持续 10 秒"自动成立的开关，时间规则是报警过滤器的事（见 [time.md](time.md)）。

把上面的代价 0.90 固定住，只修改一个参数，看看拒绝发生在哪里。

| sigma_iou | 允许的最大代价 | 0.90 这组配对 |
|---|---|---|
| 0.05 | 1 − 0.05 = 0.95 | 0.90 ≤ 0.95，通过 |
| 0.20 | 1 − 0.20 = 0.80 | 0.90 > 0.80，拒绝 |

这里先由配对算法挑选组合，再逐对比较代价。例子只解释选中这一对之后的门槛。不要把 0.90 当成模型说“这里有杂物”的分数。模型分数通常越大越可信，匹配代价越小越合适。

**容忍 8 次，为什么边缘目标可能更早消失？** 标准库 `src/utils/tracker/iou_tracker.rs` 中，未匹配时先增加 num_miss。普通分支用严格大于，容忍值为 8 时第 9 次才满足。若最后的框被 near_board 判为靠边，另有两项提前结束条件。8 整除 2 得 4，第 5 次未匹配可以结束。若还处于 Moving 状态，8 整除 5 得 1，和 1 取较大值仍是 1，第 2 次就可能结束。这里数的是跟踪器更新时的未命中次数。把 8 直接解释成视频里的 8 秒会算错。

## 4. 常见问题

**问：为什么不能把 NMS 当成跟踪？**  
NMS 在**同一张图**里给重叠框去重（两个框是不是同一个目标的重复检测）；跟踪在**不同帧**之间续接身份（这一帧的框和上一帧的哪个框是同一个物体）。两者都会用到 IoU，但比较对象和目的都不同。

**问：同一帧里为什么把 `ids` 和 `rects` 分开存还排序？**  
`HashMap` 遍历顺序不固定。排序保证每帧的输入顺序一致，且 `ids[i]` 和 `rects[i]` 一一对应，跟踪结果里的 `index` 才能准确映射回 `item_id`。

**问：目标被跟踪器过滤了，为什么 `frame.items` 里还能看到它？**  
过滤是往 `filtered_nodes` 里追加 `related_nodes`（比如报警节点地址），不是删除 item。报警节点看到地址就会跳过；日志打印 `frame.items` 时仍能看到这个框。

**问：`track_state = Miss` 的那帧为什么不算过滤，而是直接不输出？**  
Miss 表示这条轨迹本帧没匹配上（可能暂时被遮挡/漏检），它不在本帧的检测结果里，所以没有对应的 `item` 可写回；而过滤是"本帧有检测框，但轨迹质量不达标"，需要把该目标屏蔽给下游。

## 5. 自测

1. `Reorder` 的 `seq_id` 初始值是多少？缓存里只有序号 2、期待 1 时流关闭会怎样？
2. 跟踪器内部返回 `index=1`，`ids = [21, 38]`，应该给哪个 `item_id` 写 `track_id`？
3. 代价表（轨迹 5/9 vs 框 A/B：0.10/0.20、0.11/0.90），贪心和全局最优的总代价分别是多少？为什么？
4. `min_boxes` 和 `sigma_h` 分别过滤什么类型的轨迹？被过滤目标的 `filtered_nodes` 会多出什么？

<details><summary>参考答案</summary>

1. 初始 `seq_id = 0`，期待 0；缓存里只有 2、期待 1 时接收失败会走到 `assert!(self.cache.is_empty())`，触发 panic（这份实现在流结束时要求缓存已清空）。
2. `ids[1] = 38`，应该写给 `item_id = 38`，不能直接查 `frame.items[1]`。
3. 贪心：5→A(0.10)、9→B(0.90)，总 1.00；全局最优：5→B(0.20)、9→A(0.11)，总 0.31。因为 `linear_sum_assignment` 最小化整张表的总代价，而不是逐行贪心。
4. `min_boxes` 过滤累计有效命中数不足的轨迹（出现次数太少）；`sigma_h` 过滤历史最大分数低于阈值的轨迹（低分误检）。被过滤目标的 `filtered_nodes` 会追加跟踪器配置的 `related_nodes`（比如报警节点地址）。

</details>
