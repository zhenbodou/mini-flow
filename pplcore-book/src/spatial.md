# 第一轮筛选，类别、大小、区域和遮罩

> **🎯 本章目标**  
> 一棵候选框从模型出来以后，要过很多道"静态关卡"。读完这一章你要能：  
> 1. 跟着 6 个候选（A～F）走完：类别 → 大小 → 分数 → 区域 → 屏蔽；  
> 2. 知道每一关是哪个过滤器、按什么公式判断；  
> 3. 分清 **ROI**（只保留区域内）和 **mask**（排除屏蔽区）；  
> 4. 知道几个反直觉的点：大小按**面积**算不是按边长，阈值非法时会直接放行。

## 1. 先给出同一帧的教学输入

把视频 sundry 的 `filters` 当作一张检查表。假设：

- 当前事件匹配，目标没有被 `filtered_nodes` 屏蔽；
- 原图和规则都是 `1000 × 1000`；
- 规则 `target_min = 0.1`、`target_max = 1`，内置最小像素要求不比它严格；
- 报警有效分数门槛暂定为 `0.50`（下一章拆它从哪来）。

| 编号 | 类别 | 框大小（像素） | 分数 | 位置 |
|---|---|---|---:|---|
| A | urban_building_garbage | 200×200 | 0.97 | 区域内 |
| B | urban_sundry | 50×100 | 0.92 | 区域内 |
| C | urban_sundry | 200×200 | 0.42 | 区域内 |
| D | urban_sundry | 200×200 | 0.78 | 区域外 |
| E | urban_sundry | 200×200 | 0.88 | 位于屏蔽区 |
| F | urban_sundry | 200×200 | 0.83 | 区域内且未屏蔽 |

### 原始配置顺序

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

**记得上一章的顺序规则：** `alarms[0].filters` 里的 `itemresult_filter`（类别表达式）会在根级 `filters` 之前执行，所以这章的完整顺序是：

```text
itemresult_filter（类别）
→ rect_size_filter（大小）
→ threshold_filter（分数）
→ roi_filter（区域）
→ mask_filter（屏蔽区）
→ window_duration_filter（时间，后面章节）
→ cooldown_filter（冷却）
→ [megcity]combination_filter（合并）
→ [megcity]event_duplicate_filter（去重）
```

## 2. 第一关 `itemresult_filter`：只看类别

表达式 `category == 'urban_sundry'` 先淘汰 A。

- A 的分数 0.97 再高也没用，因为类别是 `urban_building_garbage`，不是这张卡要的类别；
- 如果你这时打开 `frame.items` 还能看到 A，别惊讶——`retain` 只是把它移出了"候选引用列表"，底层目标还在（回忆 [alarm.md](alarm.md) 的 `ItemList`）。

现在候选：`B C D E F`。

## 3. 第二关 `rect_size_filter`：按面积而不是边长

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

把公式翻译成人话：

1. **算横纵最小比例**：
   - `obj_ratio_min_w = max(rule.target_min, 内置最小像素宽 / 画面宽)`
   - `obj_ratio_min_h = max(rule.target_min, 内置最小像素高 / 画面高)`
   - 也就是"业务规则的最小比例"和"内置最低像素要求换算的比例"取更严格的那个。
2. **最大比例**就是 `rule.target_max`（横纵都用它）。
3. **异常阈值直接放行**：当某一维的 min 和 max 同时为负、同时大于 1，或 `min > max` 时，代码认为配置无效，`return true`（**放行**，不筛）。
4. **把比例换算成面积范围**：

```text
min_area = obj_ratio_min_w × obj_ratio_min_h × 画面宽 × 画面高
max_area = obj_ratio_max_w × obj_ratio_max_h × 画面宽 × 画面高
```

5. **算框面积**：`area = 宽 × 高 = (x2 - x1) × (y2 - y1)`。
6. `area < min_area || area > max_area` → 删除（返回 false）。

用本章数据算：

```text
min_area = 0.1 × 0.1 × 1000 × 1000 = 10,000 像素²
max_area = 1.0 × 1.0 × 1000 × 1000 = 1,000,000 像素²
B 面积 = 50 × 100 = 5,000 < 10,000 → 被过滤
```

> **⚠️ 两个反直觉点：**
> 1. **它是按面积比较，不是要求两条边都大于 100 像素。** 一个 `20×600` 的细长框面积是 `12,000`，在本题条件下也能通过（虽然宽只有 20）。
> 2. 阈值非法时是**放行**（`return true`），不是拦掉全部。

现在候选：`C D E F`。

## 4. 第三关 `threshold_filter`：看分数

暂按有效门槛 `0.50` 计算：

- C 的分数 `0.42 < 0.50` → 被删除；
- D/E/F 通过。

这个 0.50 到底从哪来、报警 JSON 里写的是 0.3 而 schema 里是 0.5，下一章 [threshold.md](threshold.md) 专门推演。

现在候选：`D E F`。

## 5. 第四关 `roi_filter`：只在关心区域内找

**ROI = Region of Interest（感兴趣区域）**，一般是一个多边形。`roi_filter` 只保留落在 ROI 里面的目标，在 ROI 外面的目标被删掉。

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

要点：

1. 取当前规则对应的 ROI（`internal_info.current_roi`）——**没有 ROI 会 unwrap panic**，所以依赖报警 preprocess 把当前 ROI 准备好。
2. **只有多边形 ROI 才做过滤**：`roi.roi_type() != &RoiType::Polygon` 直接放行（其他类型默认不过滤）。
3. `judge_position_helper.judge_position_type(roi, &item.rect.into())` 判断框与多边形的位置关系，只有 `PositionType::InPolygon` 才保留。
4. 打开 describe 时记录通过/拒绝。

本例子中 D 完全位于多边形外 → 被删掉。

> **⚠️ 小白避坑：** 碰到"框刚好压在多边形边界上"时，不要一概用"框中心在不在多边形里"去猜。要检查 `shrink` 参数、类别和 `judge_position_type` 的具体实现（它可能基于框的收缩/采样点等）。

现在候选：`E F`。

## 6. 第五关 `mask_filter`：排除明确不想看的区域

**mask_areas 是屏蔽区**：落在里面的目标即使其他条件都满足也要删掉。可以理解成"ROI 的反面"：ROI 是"只留里面"，mask 是"里面不要"。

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

        // filter by shrinked rect interesection cases with mask area
        let (_, position_type) = helper.judge_position_type(mask_area, &rect);
```

</details>

要点：

1. **先看尺寸是否一致**：如果 `frame_shape`（实际帧宽高）和规则的 `rule.frame_width/height` 不一样，按比例 `scale_x = 实际宽/规则宽`、`scale_y = 实际高/规则高` 缩放屏蔽多边形。
   - 例：配置按 1920 宽画的，实际帧只有 960 宽，配置里 `x=600` 的点应该落到 `x=300` 左右。
   - **不要对已经变换过的点再缩一次**（例如已经在别处缩过，这里又按比例缩一遍）。
2. 缩放完对每个候选调用 `item_masked`：
   - 先用默认的"框与屏蔽区相交"判断（`judge_rect_position`）；
   - 再用 `judge_position_helper` 对收缩后的框做判断；
   - 只要落在屏蔽区（`InPolygon`）就 `warn!("skipped by default mask...")` 并返回 true（被屏蔽）。
3. `retain(!item_masked(...))`：被屏蔽的目标从候选里移除。

本例子中 E 位于屏蔽区 → 被删掉；F 不在 → 留下。

现在候选：`F`。

**给区域规则设计一道能辨出实现差异的题。** 令关注区为画面左半边，分界 x = 500。候选框从 x = 480 跨到 x = 580，且竖直方向完全在区域内。

- 按“碰到就算”，左侧有 20 像素宽重叠，应算命中。
- 按中心点判断，中心在 (480 + 580) ÷ 2 = 530，应算未命中。
- 按目标自身被覆盖的比例判断，覆盖比例是 20 ÷ 100 = 20%。若要求至少一半，也不够。

三种结论是在比较规则定义。要知道本任务采用哪种，还要核对上面的参数和执行分支。验证时先放一个完全在内的框、一个完全在外的框，再放这个跨界框。前两个都不对，优先排查坐标单位、原图尺寸和区域是否加载。只有跨界框不对，再查取点和收缩逻辑。

## 7. 这一轮筛选的"流水账"

```text
开始     A B C D E F   （6 个候选）
类别后   B C D E F     （A 类别不符）
大小后   C D E F       （B 面积 5000 < 10000）
分数后   D E F         （C 分数 0.42 < 0.50）
区域后   E F           （D 在 ROI 外）
屏蔽后   F             （E 在 mask 内）
```

F 现在只是一条**通过了静态筛选的候选**。视频后面还有时间、冷却、合并和去重（[time.md](time.md)、[business.md](business.md)）。去[实验台](lab.md)调分数门槛，观察 C 和 F 怎样变化。

## 8. ROI vs mask 一张表

| | ROI（`roi_filter`） | mask（`mask_filter`） |
|---|---|---|
| 语义 | 只关心这里面 | 这里面明确不管 |
| 判定 | 目标在 ROI 内才**保留** | 目标在屏蔽区内就**删除** |
| 空/非多边形 | 非多边形默认放行 | 没有 mask_areas 时自然不删任何东西 |
| 典型配置 | 平台画的一块布控区域 | 平台画的"树木/招牌/装饰"等误报区域 |

## 9. 自测

1. B 是 `50×100`、画面 `1000×1000`、`target_min=0.1`，为什么被过滤？如果框是 `20×600` 呢？
2. `rect_size_filter` 的阈值非法（比如 min > max）时会怎样？
3. ROI 和 mask 分别对"区域内"的目标做什么处理？
4. 实际帧尺寸和规则尺寸不一致时，`mask_filter` 会缩放什么？为什么不能缩两次？

<details><summary>参考答案</summary>

1. `min_area = 0.1×0.1×1000×1000 = 10,000`；B 面积 `50×100 = 5,000 < 10,000` 被过滤。`20×600 = 12,000 ≥ 10,000` 会通过——它按面积算，不要求每条边都 ≥100。
2. 认为阈值无效，`return true` 直接放行。
3. ROI：只保留落在多边形内的目标（区域外删除）；mask：删除落在屏蔽区内的目标（区域内反而被删）。
4. 缩放的是 `rule.mask_areas` 里的屏蔽多边形，比例是 `实际帧宽高 / 规则宽高`；如果同一个点已经被缩放过一次再缩一次，位置会偏移两次，坐标就错了。

</details>
