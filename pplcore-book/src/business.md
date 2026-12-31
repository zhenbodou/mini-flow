# 合并、重复事件与最终报警

> **🎯 本章目标**  
> 冷却之后，视频规则还插入了两个业务过滤器：一个把同一堆的碎框合成大框，一个防止轨迹断了重建导致重复上报。最后再由 postprocess 写报警结果。读完你要能回答：  
> 1. 为什么有了 NMS，还需要 `combination_filter`？  
> 2. `event_duplicate_filter` 在普通冷却之外防的是什么？  
> 3. `output_type = item` 和 `frame` 分别怎么写结果？"没有框也要报警"怎么表达？  
> 4. 为什么"两个人、三个框、一条报警"可以同时存在？

## 1. 先注意两个名字：注册名要带前缀

实际视频规则在冷却后又插入两个带 `[megcity]` 前缀的处理器：

```text
[megcity]combination_filter
[megcity]event_duplicate_filter
```

**前缀属于完整注册名。** 当前仓库里还有一个 `[megcity]threshold_filter`，但这条卡的 JSON 写的是**无前缀**的 `threshold_filter`。看到同名 Rust 文件，先查宏 `register_filter_v2!("...")` 里注册的完整字符串，否则很容易一路读错实现。

下面分别看这两个过滤器做了什么。

## 2. 为什么同一堆物体需要合并框：`combination_filter`

<details class="source"><summary>读源码 · 按类别挑选、计算关系和搜索分组</summary>

**C · megflow-city-std**　`src/filters/combination_filter.rs` 第 50～95 行

```rust,ignore
}

let mut item_list = vec![];
let mut keep_idx2 = vec![];

for (i, item_result) in item_results.iter_mut().enumerate() {
    let mut fuse = true;
    if let Some(categories) = &self.params.categories {
        fuse = false;
        for category in categories {
            if category == &item_result.category {
                fuse = true;
                break;
            }
        }
    }
    if fuse {
        item_list.push((item_result.rect, i));
    } else {
        keep_idx2.push(item_result.item_id);
    }
}

let box_length = item_list.len();

let box_status = intersection_area(item_list.clone(), self.params.gap);
let mut box_idx_set: Vec<_> = (0..box_length).collect();
let mut intersected_idx_list: Vec<Vec<usize>> = vec![];
let mut boxlen = box_idx_set.len();

while boxlen > 0 {
    let box_idx = box_idx_set.pop().unwrap();
    let mut intersected_set = vec![box_idx];
    dfs_search(
        box_idx,
        box_idx_set.clone(),
        &mut intersected_set,
        box_status.clone(),
    );
    box_idx_set.retain(|item| {
        if intersected_set.contains(item) {
            false
        } else {
            true
        }
    });
```

</details>

<details class="source"><summary>读源码 · 为一组框计算外接范围和代表</summary>

**C · megflow-city-std**　`src/filters/combination_filter.rs` 第 112～144 行

```rust,ignore
for i in intersected_box_list.iter() {
    let mut min_x = i[0].0.x1;
    let mut min_y = i[0].0.y1;
    let mut max_x = i[0].0.x2;
    let mut max_y = i[0].0.y2;
    for j in 0..i.len() {
        min_x = if min_x > i[j].0.x1 { i[j].0.x1 } else { min_x };
        min_y = if min_y > i[j].0.y1 { i[j].0.y1 } else { min_y };
        max_x = if max_x < i[j].0.x2 { i[j].0.x2 } else { max_x };
        max_y = if max_y < i[j].0.y2 { i[j].0.y2 } else { max_y };
    }
    let max_area = area((*i.clone()).to_vec());
    let largest = max_area
        .iter()
        .enumerate()
        .max_by_key(|x| *x.1 as i32)
        .unwrap()
        .0;
    merge_box_list.push((
        Rect {
            x1: min_x,
            y1: min_y,
            x2: max_x,
            y2: max_y,
            score: i[largest].0.score,
        },
        i[largest].1,
    ));
}
debug!("merge_box_list is {:?}", merge_box_list);

let delete_idx_set = filter_contained_boxes(merge_box_list.clone(), self.params.iou);
let mut merge_result = HashMap::new();
```

</details>

<details class="source"><summary>读源码 · 改写代表目标再保留候选</summary>

**C · megflow-city-std**　`src/filters/combination_filter.rs` 第 145～186 行

```rust,ignore
for (i, (mergebox, item_id)) in merge_box_list.iter_mut().enumerate() {
    if delete_idx_set.contains(&i) {
        continue;
    }
    let mut tmp = item_results[*item_id].clone();
    tmp.rect = *mergebox;
    let w = mergebox.x2 - mergebox.x1;
    let h = mergebox.y2 - mergebox.y1;
    tmp.normed_rect = Rect {
        x1: mergebox.x1 / w,
        y1: mergebox.y1 / h,
        x2: mergebox.x2 / w,
        y2: mergebox.y2 / h,
        score: mergebox.score,
    };
    merge_result.insert(tmp.item_id, (tmp.rect, tmp.normed_rect));
    debug!("{:?}", tmp.item_id);
}
let mut keep_idx = vec![];
for item in item_results.iter_mut() {
    if merge_result.contains_key(&item.item_id) {
        item.rect = merge_result.get(&item.item_id).unwrap().0;
        item.normed_rect = merge_result.get(&item.item_id).unwrap().1;
        keep_idx.push(item.item_id);
    }
}
let mut status = true;
debug!("idx1 {:?}  idx2 {:?}", keep_idx, keep_idx2);

item_results.retain(|item| {
    if !keep_idx2.contains(&item.item_id) && !keep_idx.contains(&item.item_id) {
        status = false;
        debug!("过滤 {:?}", item.item_id);
    } else if keep_idx.contains(&item.item_id) {
        status = true;
        keep_idx.retain(|&x| x != item.item_id);
        debug!("第一次 {:?}", item.item_id);
    } else {
        status = true;
    }
    debug!("item_id  {:?}  , status {:?}", item.item_id, status);
    status
```

</details>

用大白话走一遍：

1. **按类别挑选要合并的框**：
   - `params.categories = ["urban_sundry"]` → 只有 `urban_sundry` 进入 `item_list`（准备融合）；
   - 其他类别的 `item_id` 放进 `keep_idx2`，后续保留不动。
2. **算哪些框"相交/够近"**：`intersection_area(item_list, gap=102)` 根据 `gap` 参数判断两个框是否该算一组。
3. **DFS 找连通分组**：从某个框出发，把所有和它相交/够近的框递归找出来，成为一组；这一组从 `box_idx_set` 中移除，继续下一组。
4. **给每组算外接框**：
   - `min_x/min_y` 取该组所有框的左/上最小值；
   - `max_x/max_y` 取右/下最大值；
   - 于是得到一个覆盖整组的大框；
   - **选面积最大的那个框作为"代表"**，保留它的分数 `i[largest].0.score`。
5. **去掉被包含的重复组**：`filter_contained_boxes(merge_box_list, iou=0.7)` 把互相包含/高度重叠的合并框再去掉一部分（`delete_idx_set`）。
6. **改写代表目标**：把代表项的 `rect` 改成合并后的大框，并重新算 `normed_rect`。
7. **保留候选**：
   - 不在融合类别里的项（`keep_idx2`）保留；
   - 代表项（`keep_idx`）保留；
   - 被融合掉的其他碎片项（既不在 `keep_idx2` 也不在 `keep_idx`）**删除**。

### 手算一个合并例子

两块杂物属于同一堆，假设相交关系把它们归入一组：

```text
框一：(100, 100, 200, 180)   宽 100，高 80
框二：(180, 120, 270, 230)   宽 90， 高 110
```

外接框：

```text
min_x = min(100, 180) = 100
min_y = min(100, 120) = 100
max_x = max(200, 270) = 270
max_y = max(180, 230) = 230
合并框 = (100, 100, 270, 230)
```

代码还会按面积选代表框、保留代表的分数，最后把代表项的 `rect` 改写成 `(100,100,270,230)`。**最终报警框可能比任何一个单独检测框都大。**

### 它和 NMS 的区别

| | NMS（模型后处理） | combination_filter（业务） |
|---|---|---|
| 什么时候发生 | 模型解码完成后，**进入报警前** | 业务筛选（类别/大小/分数/ROI/mask/时间/冷却）**之后** |
| 目的 | 去掉同一个目标的重复检测框 | 把同一堆的多个碎片合成一个整体 |
| 结果 | 留原有高分框 | **可能产生新的外接框**，改写代表框 |
| 风险 | — | 先前 ROI 判断是对原框做的，合并后的新框四角可能超出 ROI——代码不会重新做 ROI 检查 |

**把 gap = 102 代进城管仓的实际函数。** 打开 C 的 `src/utils.rs`，找到 intersection_area。它先取两个框中较靠右的左边界、较靠左的右边界。用后者减前者，再加 gap。纵向也这样算。两个结果都严格大于 0 才返回正值。

假设 A 的横向范围为 0～100，B 为 180～280，竖直方向完全相同，都是 0～100。原本中间隔 80，横向计算得 100 − 180 + 102 = 22，纵向得 100 − 0 + 102 = 202。两者都为正，能连起来。把 B 向右挪到 202～302，横向正好为 0，就连不上。这个加过 gap 的数不能当作几何 IoU。

再放一个 C 在 360～460。沿用 B 在 180～280 的情况，A 能连到 B，B 能连到 C，A 与 C 直接连不上。dfs_search 会顺着已经找到的邻居继续找，所以三者可以进入同一组。最终还要看类别、代表项和后面的去重。看见一个跨度很大的合并框时，可以先找中间有没有把两边连起来的小框。

## 3. 为什么有了冷却还要去重：`event_duplicate_filter`

**场景：** 轨迹断掉重建后，原来的 `track_id = 17` 可能变成 `36`。按轨迹做冷却时，新 ID 没有历史，冷却拦不住。`event_duplicate_filter` 再按"同 ROI、冷却时间内、位置是否几乎没变"拦一层。

<details class="source"><summary>读源码 · 两个框的实际差异公式</summary>

**C · megflow-city-std**　`src/filters/event_duplicate_filter.rs` 第 39～45 行

```rust,ignore
    pub fn get_diff(rect1: &Rect, rect2: &Rect) -> f32 {
        (rect1.x1 - rect2.x1).abs()
            + (rect1.x2 - rect2.x2).abs()
            + (rect1.width() - rect2.width()).abs()
            + (rect1.height() - rect2.height()).abs()
    }
}
```

</details>

<details class="source"><summary>读源码 · 时间范围、ROI 与历史比较</summary>

**C · megflow-city-std**　`src/filters/event_duplicate_filter.rs` 第 80～116 行

```rust,ignore
let atom_fps = internal_info.atom_fps.unwrap();
let roi = internal_info.current_roi.to_owned().unwrap();
let roi_id = roi.id();
let frame_id = internal_info.frame_id.unwrap() as isize;
let mock_pts = (1000.0 / atom_fps) as usize * frame_id as usize;
let pts = internal_info.pts.unwrap_or(mock_pts) as isize;

// 将 cooldown_duration 转换为毫秒 ms 单位，方便与 PTS 进行计算
let cooldown_duration_ms = (rule.cooldown_duration * 1000.) as isize;

// 遍历 `self.events_history`，将在 cooldown_draution 时间窗口外的历史报警
// 记录清除掉
self.events_history
    .retain(|history_pts, _| pts - history_pts < cooldown_duration_ms);

// 遍历当前帧需要报警的每个 item，计算其与 events_history 内同 RoI 历史 items 的 diff
// 若 diff < diff_thresh，则认为过于相似，需要将其从报警中过滤掉
item_results.retain(|item| {
    let mut status = true;
    for (_pts, roi_items) in &self.events_history {
        if !status {
            break;
        }
        for (history_roi_id, history_rects) in roi_items.into_iter() {
            if history_roi_id == &roi_id {
                for history_rect in history_rects {
                    let diff = EventDuplicateFilter::get_diff(&item.normed_rect, &history_rect);
                    if diff < self.settings.diff_thresh {
                        status = false;
                        debug!("By {}, in pts {}, filter item ({:?}), which is similar to {:?} in pts {}", self.name, pts, item.normed_rect, history_rect, _pts);
                        break;
                    }
                }
            }
        }
    }
    status
```

</details>

读法：

1. 取 `atom_fps`（帧率配置，由 preprocess `set_atom_fps` 等准备），当 `pts` 缺失时按 `1000/atom_fps × frame_id` 估算时间；
2. `cooldown_duration_ms = cooldown_duration × 1000`；
3. **清理旧历史**：`events_history` 只保留 `pts - history_pts < cooldown_duration_ms` 的记录；
4. 对当前每个候选，遍历**同一 ROI** 的历史记录，算 `get_diff(item.normed_rect, history_rect)`；
5. 如果 `diff < diff_thresh`（严格小于，当前 JSON 配置 `0.01`），认为和刚报过的太相似 → 删除候选；
6. 当前帧通过的候选之后会写入 `events_history`（源码后续逻辑）。

### 两处需要亲自留意的细节（静态阅读发现的风险）

1. **`normed_rect` 的分母**：上一节 `combination_filter` 重算 `normed_rect` 时用的是
   ```text
   x1 / mergebox.width,  y1 / mergebox.height, ...
   ```
   ——**除以合并框自己的宽高**，而不是标准检测器那样除以**整图宽高**。这样得到的是"框相对于自身外接框"的比例。而 `event_duplicate_filter` 拿 `item.normed_rect` 去和 `history_rect` 比 diff，就可能在两套不同的归一化尺度之间比较。
2. **`get_diff` 的公式没有直接用到 y1/y2**：它算的是
   ```text
   |x1-x1'| + |x2-x2'| + |width-width'| + |height-height'|
   ```
   两个**大小相同**的矩形如果只是**竖直平移**（x、宽、高都不变，y 变了），这个公式可能得到 0，从而被误判为"重复"。

> **⚠️ 说明：** 这两点是针对当前版本源码的静态阅读发现，**尚未在实际视频上验证是否真的造成误报/漏报**。遇到"上下两个位置被当成相似"或"合并后去重异常"，先记录合并前后的 `normed_rect` 和最终 `diff` 值，再判断。

## 4. 最后一关：item 和 frame 两种输出

所有过滤器跑完后，进入报警后处理（`postprocess`）：

<details class="source"><summary>读源码 · 调用报警后处理</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/general_alarm.rs` 第 494～507 行

```rust,ignore
                filter_info.params = json!(filter_status);
                item_result.describe.add_filter_info(filter_info);
            }
        }
    }
    for postprocess in self.postprocess.iter_mut() {
        postprocess
            .clear_finished_track_ids(frame_id, &intermediate_info.finished_track_ids);
        debug!("running postprocess #{:?}", postprocess.name());
        postprocess.run(frame_result, &roi_items, rule, &mut intermediate_info);
    }
}
```

</details>

### 4.1 `output_type = "frame"`：报整帧（适合"没有目标"的事件）

<details class="source"><summary>读源码 · Frame 结果如何考虑候选与 alarm_flag</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/postprocesses/general_postprocess.rs` 第 295～355 行

```rust,ignore
let output_type = intermediate_info.current_output_type.as_ref().unwrap();
let schema_version = intermediate_info.schema_version.unwrap();
let image = &frame_result.images["original_image"];
let frame_width = image.width;
let frame_height = image.height;

match output_type {
    AlarmOutputType::Frame => {
        let roi_targets = items_mapping
            .iter()
            .map(|(roi, items)| {
                let targets = items
                    .map(frame_result, |item| {
                        self.item2target(
                            item,
                            frame_width,
                            frame_height,
                            roi.id(),
                            intermediate_info,
                        )
                    })
                    .collect_vec();
                (roi, targets)
            })
            .collect::<HashMap<_, _>>();
        match &schema_version {
            SchemaVersion::V1 | SchemaVersion::V1Server => {
                for (roi, candidates) in roi_targets.iter() {
                    debug!("candidates {:?}", candidates);
                    if candidates.is_empty()
                        && !intermediate_info
                            .alarm_flag
                            .get(&roi.id())
                            .unwrap_or(&false)
                    {
                        continue;
                    }
                    let output = json!([
                        {
                            "alertor_id": rule.alertor_id,
                            "area_id": roi.id(),
                            "alertor_type": intermediate_info.get_event_type(),
                            "targets": candidates
                        }
                    ]);
                    frame_result.push_alarm(output);
                }
            }
            SchemaVersion::V2 => {
                for (roi, candidates) in roi_targets.iter() {
                    if candidates.is_empty()
                        && !intermediate_info
                            .alarm_flag
                            .get(&roi.id())
                            .unwrap_or(&false)
                    {
                        continue;
                    }
                    let output = json!([
                        {
                            "ruleId": rule.alertor_id,
```

</details>

### 4.2 `output_type = "item"`：报在目标上

<details class="source"><summary>读源码 · Item 路径如何组织目标</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/postprocesses/general_postprocess.rs` 第 375～415 行

```rust,ignore
            item,
            frame_width,
            frame_height,
            roi.id(),
            intermediate_info,
        )
    })
    .unwrap()
    .collect_vec();
// 预报警
let mut sub_type = String::new();
let mut output_event_type = intermediate_info.get_event_type();
if let Some(metas) = intermediate_info.item_metas.get(id) {
    let subtype = metas.get("sub_type").unwrap().as_str().unwrap();
    match subtype.contains("PRE") {
        true => match &schema_version {
            SchemaVersion::V1 | SchemaVersion::V1Server => {
                output_event_type = subtype.to_lowercase()
            }
            SchemaVersion::V2 => sub_type = subtype.to_string(),
        },
        false => sub_type = subtype.to_string(),
    };
}
let item_result = frame_result.items.get_mut(id).unwrap();
match &schema_version {
    SchemaVersion::V1 | SchemaVersion::V1Server => {
        item_result.push_alarm(json!([
            {
                "alertor_id": rule.alertor_id,
                "area_id": roi.id(),
                "alertor_type": output_event_type,
                "targets": targets,
            }
        ]));
    }
    SchemaVersion::V2 => {
        let mut rois = vec![roi.id()];
        if let Some(extra_rois) = Some(
            intermediate_info
                .current_extra_rois
```

</details>

两者对比：

| | `item` 输出 | `frame` 输出 |
|---|---|---|
| 报警写在哪 | 每个通过的目标的报警字段（`item_result.push_alarm`） | 整帧的报警字段（`frame_result.push_alarm`） |
| 什么时候用 | 有明确目标的事件（杂物堆放、暴露垃圾……） | 没有目标也要报的事件（区域无人、未戴安全帽区域为空、物品消失……） |
| 没有候选时 | 不会有这条报警 | 默认跳过；除非过滤器给对应 ROI 设置了 `internal_info.alarm_flag[roi_id] = true` |
| 常见字段 | V2：`ruleId`、`areaIds`、`eventType`、`subType`、`targets`、`level`、`labels` | V2：`ruleId`、`areaIds`、`eventType`、`targets` 等 |

> **💡 重要：** 对于"某区域没人"这类**帧级事件**，需要：
> 1. 报警 JSON 里 `"output_type": "frame"`；
> 2. 业务过滤器在条件成立时设置 `alarm_flag[roi_id] = true`。
>
> **只把 `output_type` 改成 `frame` 不会自动产生"无人"这个业务判断。**

## 5. 数量不必相等

最后做一道收尾题：

> 原始画面上 2 个人、检测结果 3 个框、最后一条区域报警——这三个数量必须相同吗？

不必：

- 一个人身上可能有多个碎片框（合并/过滤后变少）；
- 一些框会被 ROI/mask/分数/时间/冷却删除；
- 帧级事件可以没有目标框，靠 `alarm_flag` 产生一条区域报警；
- 合并会改写代表框，一个框可能代表原来多个。

**业务结果数量不等于模型输出行数。**

## 6. 自测

1. `combination_filter` 和 NMS 都能"减少框"，它们的输入/时机/结果有什么不同？
2. `event_duplicate_filter` 解决冷却管不住的什么问题？它比较的是 `rect` 还是 `normed_rect`？
3. 帧级事件没有目标框时，postprocess 为什么会跳过？什么情况下不跳过？
4. 本章提到的 `combination_filter` 中 `normed_rect` 的计算和标准检测器有什么不同？可能导致什么后果？

<details><summary>参考答案</summary>

1. NMS 在模型后处理阶段、进入报警前，对同一目标的重复框保留高分框、压制重叠框；`combination_filter` 在业务筛选之后，把相邻同类碎片合成一个更大的外接框，可能产生新框并改写代表项，且合并后不再重新做 ROI 检查。
2. 解决轨迹 ID 重建（如 17→36）导致按轨迹冷却失效、同一处反复上报的问题；比较的是 `item.normed_rect`（与历史同 ROI 记录的 normed 框）。
3. 默认帧输出在 `candidates.is_empty()` 且对应 ROI 的 `alarm_flag` 不为 true 时 `continue` 跳过；如果过滤器把 `alarm_flag[roi_id]` 设为 true，就不会跳过。
4. 它用合并框自己的宽高做分母（`x1 / mergebox.width` 等），而标准检测器用整图宽高归一化；下游若拿两套 `normed_rect` 比较（如去重 diff），尺度可能不一致，需要实际验证。

</details>
