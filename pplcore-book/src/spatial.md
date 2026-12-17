# 第一轮筛选，类别、大小、区域和遮罩

把视频 sundry 的 filters 当作一张检查表。下面是同一帧的教学输入。假设当前事件匹配、没有节点屏蔽、原图和规则都是 1000×1000，最小比例 0.1、最大比例 1，内置最小像素要求不比它严格，报警有效分数门槛暂定为 0.50。

| 编号 | 类别 | 框大小 | 分数 | 位置 |
|---|---|---|---:|---|
| A | urban_building_garbage | 200×200 | 0.97 | 区域内 |
| B | urban_sundry | 50×100 | 0.92 | 区域内 |
| C | urban_sundry | 200×200 | 0.42 | 区域内 |
| D | urban_sundry | 200×200 | 0.78 | 区域外 |
| E | urban_sundry | 200×200 | 0.88 | 位于屏蔽区 |
| F | urban_sundry | 200×200 | 0.83 | 区域内且未屏蔽 |

<details class="source"><summary>读源码 · 通用与业务过滤器的真实顺序</summary>

**C · megflow-city-std**　`configs/v4.0.1/t4/video/sundry.json` 第 64～116 行

```json
    "filters": [
        {
            "process_name": "rect_size_filter",
            "params": {}
        },
        {
            "process_name": "threshold_filter",
            "params": {
                "threshold_type": "model",
                "default_threshold": {
                    "SUNDRYSTACK__URBAN_SUNDRY": 0.3
                }
            }
        },
        {
            "process_name": "roi_filter",
            "params": {}
        },
        {
            "process_name": "mask_filter",
            "params": {}
        },
        {
            "process_name": "window_duration_filter",
            "params": {
                "with_track": true,
                "window_nums": 0.0
            }
        },
        {
            "process_name": "cooldown_filter",
            "params": {
                "with_track": true
            }
        },
        {
            "process_name": "[megcity]combination_filter",
            "params": {
                "gap": 102,
                "categories": [
                    "urban_sundry"
                ],
                "iou": 0.7
            }
        },
        {
            "process_name": "[megcity]event_duplicate_filter",
            "params": {
                "diff_thresh": 0.01
            }
        }
    ]
}
```

</details>


## 第一关 itemresult_filter

表达式 `category == 'urban_sundry'` 先淘汰 A。0.97 很高也救不了它，因为类别不同。如果现在打开 frame.items 仍能看见 A，请回忆上一章的可变引用列表。

## 第二关 rect_size_filter

<details class="source"><summary>读源码 · 比例怎样换成面积范围</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/rect_size_filter.rs` 第 67～100 行

```rust,ignore
pub fn check_rect_size(rect: &Rect, limit_min_h: f32, limit_min_w: f32, rule: &AlarmRule) -> bool {
    // get thresholds
    let obj_ratio_min_w = rule.target_min.max(limit_min_w / rule.frame_width as f32);
    let obj_ratio_min_h = rule.target_min.max(limit_min_h / rule.frame_height as f32);
    let obj_ratio_max_w = rule.target_max;
    let obj_ratio_max_h = rule.target_max;

    // check invalid threshold
    if obj_ratio_min_w < 0. && obj_ratio_max_w < 0.
        || obj_ratio_min_h < 0. && obj_ratio_max_h < 0.
        || obj_ratio_min_h > 1. && obj_ratio_max_h > 1.
        || obj_ratio_min_w > 1. && obj_ratio_max_w > 1.
        || obj_ratio_min_w > obj_ratio_max_w
        || obj_ratio_min_h > obj_ratio_max_h
    {
        debug!("invalid target_size threshold provided, passed filter");
        return true;
    }
    let min_area =
        obj_ratio_min_w * obj_ratio_min_h * rule.frame_width as f32 * rule.frame_height as f32;
    let max_area =
        obj_ratio_max_w * obj_ratio_max_h * rule.frame_width as f32 * rule.frame_height as f32;

    let area = (rect.x2 - rect.x1) * (rect.y2 - rect.y1);
    debug!(
        "target_min: {}, target_max: {}, min_area: {},max_area {}, rect area {}",
        rule.target_min, rule.target_max, min_area, max_area, area
    );
    if area < min_area || area > max_area {
        return false;
    }

    true
}
```

</details>


这里把横纵最小比例分别与最低像素要求换算后的比例取较大值，再乘以画面宽高，得到最小面积。例子里是 0.1×0.1×1000×1000=10,000。B 面积仅 5,000 被过滤。这个版本最后按面积比较，不能简单理解成两条边分别必须大于 100。20×600 的面积为 12,000，在本题条件下可以通过。异常阈值还有直接放行的分支。

## 第三关 threshold_filter

暂按已经解析好的 0.50 计算，C 的 0.42 不足，其余通过。这个数字到底从哪儿来，下一章单独推演。

## 第四关 roi_filter

ROI 是 Region of Interest，表示我们希望判断的区域。假设是一个多边形，D 完全位于多边形外。当前实现使用 judge_position_helper 判断框与 ROI 的关系，保留 InPolygon 类型。非多边形 ROI 在此分支直接放行。碰到边界框时不能一概用框中心来猜，检查 shrink 参数、类别和位置判断实现。

<details class="source"><summary>读源码 · 位置判断和 describe</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/roi_filter.rs` 第 57～85 行

```rust,ignore
    fn run(
        &mut self,
        item_results: &mut ItemList<'_>,
        _: &AlarmRule,
        internal_info: &mut AlarmIntermediateInfo,
        _: &mut RelatedItems,
    ) {
        item_results.retain(|item| {
            let roi = internal_info.current_roi.as_ref().unwrap();
            // 只有 Polygon roi 才可做 roi_filter，其他的默认不过滤
            if roi.roi_type() != &RoiType::Polygon {
                return true;
            }
            let (_, position_type) = self
                .judge_position_helper
                .judge_position_type(roi, &item.rect.into());
            debug!(
                "current roi {:?}, rect postion {:?}",
                roi.id(),
                position_type
            );
            let status = position_type == PositionType::InPolygon;
            if *PPLCORE_RS_DESCRIBE {
                describe_filter(self.name.to_owned(), item.item_id, status, internal_info);
            }
            status
        })
    }
}
```

</details>


## 第五关 mask_filter

mask_areas 是刻意排除的区域。E 在区域内但被屏蔽，F 留下。画面与规则宽高不一致时，该实现可能先按横纵比例缩放屏蔽多边形，再用原框和辅助位置判断检查遮挡。若配置按 1920 宽绘制而实际帧宽为 960，配置中 x=600 的位置应先落到 x=300 左右。把已经变换过的点再缩一次也会出错。

<details class="source"><summary>读源码 · 缩放与两类位置判断</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/mask_filter.rs` 第 69～118 行

```rust,ignore
        let mut mask_areas = rule.mask_areas.to_owned();
        let frame_shape = &info.frame_shape;
        for roi in mask_areas.iter_mut() {
            // 配置和输出图片流不一致，需要重新 scale
            if let Some(frame_shape) = frame_shape {
                if frame_shape.0 != rule.frame_width as usize
                    || frame_shape.1 != rule.frame_height as usize
                {
                    let (scale_x, scale_y) = (
                        frame_shape.0 as f32 / rule.frame_width as f32,
                        frame_shape.1 as f32 / rule.frame_height as f32,
                    );
                    roi.scale(scale_x, scale_y)
                }
            }
        }

        item_results.retain(|item_result| {
            !item_masked(
                item_result,
                &mask_areas,
                self.mask_region_threshold,
                &self.judge_position_helper,
            )
        });
    }
}

register_filter_v2!("mask_filter", MaskFilter);

fn item_masked(
    item: &ItemResult,
    mask_areas: &[Roi],
    mask_region_threshold: f32,
    helper: &JudgePositionHelper,
) -> bool {
    let rect: crate::core::Rect = item.rect.into();
    for mask_area in mask_areas {
        // filter by default rect intersection with mask area
        let (_, pos_type) = mask_area.judge_rect_position(&rect, mask_region_threshold);
        if pos_type == PositionType::InPolygon {
            warn!("skipped by default mask({})", mask_area.id());
            return true;
        }

        // filter by shrinked rect interesction cases with mask area
        let (_, position_type) = helper.judge_position_type(mask_area, &rect);

        debug!(
            "current mask_area {:?}, position type {:?}",
```

</details>


```text
开始 A B C D E F → 类别 B C D E F → 大小 C D E F
→ 分数 D E F → 区域 E F → 屏蔽 F
```

F 现在只是一条候选。视频后面还有时间、合并和去重。去[实验台](lab.md)调门槛，观察 C 和 F 怎样变化。
