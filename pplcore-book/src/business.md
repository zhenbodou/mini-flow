# 合并、重复事件与最终报警

实际视频规则在冷却后又插入两个带 [megcity] 前缀的处理器。前缀属于完整注册名。当前仓库还有 `[megcity]threshold_filter`，但这条卡的 JSON 写的是无前缀的 `threshold_filter`。看到同名 Rust 文件先查宏注册字符串，否则很容易一路读错。

## 为什么同一堆物体需要合并框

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


例子里两块杂物属于同一堆。假设相交关系把它们归入一组，框一为 (100,100,200,180)，框二为 (180,120,270,230)。组的最左和最上取最小值，最右和最下取最大值，得到 (100,100,270,230)。代码还会按面积选代表、保留其分数、检查包含关系，再改写代表项。最终报警框可能比任何一个单独检测框都大。

这和 NMS 的区别可以手画出来。NMS 往往只留原有高分框。这里可能产生一个覆盖多个碎片的外接框，而且它发生在业务筛选之后。先前做过 ROI 判断，也不自动意味着新框的每个角仍在区域内。

## 为什么有了 cooldown 还要去重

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


轨迹断掉重建后，原来的 17 可能变成 36。按轨迹做冷却时，新 ID 可能没有历史。事件去重再看同 ROI、冷却时间内的历史位置，尽量防止同一处反复上报。当前 JSON 的 diff_thresh 为 0.01，代码使用严格小于。

**两处值得亲自设断点的细节**。这一版 combination_filter 重算 normed_rect 时，分母取的是合并框自己的宽高；这和标准检测器按整图宽高归一化不同。紧接着 event_duplicate_filter::get_diff 算的是 |Δx1| + |Δx2| + |Δ宽| + |Δ高|，没有单独使用 y1、y2。两个相同大小的矩形如果只竖直平移，这个公式可能得到 0。遇到上下两个位置被看成相似时，先记录合并前后 normed_rect 与最终 diff。这是静态阅读中能复核的风险，尚未在实际视频上验证误报或漏报。

## 最后一关，item 和 frame 怎样选择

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
//monitor新增：记录报警数目
if let Some(ref profile) = self.profile {
```

</details>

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


杂物卡用 item，目标本身承担报警信息。若业务是某区域无人值守，恰恰可能一个框也没有。此类设计可选 frame，业务判断成立时为相应 ROI 设置 alarm_flag。默认帧级逻辑会检查候选为空且标志为假的情况。只把输出类型改成 frame，不会自动产生「无人」这个业务判断。

**收尾练习**：原始画面上两个人、检测结果三个框、最后一条区域报警，三种数量是否必须相同？不必。框可以被过滤或合并，区域可以只产生一条帧级事件，业务结果数并不等于模型行数。
