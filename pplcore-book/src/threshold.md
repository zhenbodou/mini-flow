# 0.1、0.3、0.3 和 0.5 各管什么

> **🎯 本章目标**  
> 杂物业务链里同时出现 0.1、0.3、0.3、0.5 四个数字，初学者最容易搞混"改了哪个才生效"。读完这一章你要能回答：  
> 1. 这四个数字分别在哪个阶段、拿什么数去比较？  
> 2. 为什么模型解码门槛删掉的框，报警侧再怎么调也救不回来？  
> 3. `SUNDRYSTACK__URBAN_SUNDRY` 和 `SUNDRYSTACK` 两个键是什么关系？  
> 4. 要确定"真正生效的阈值"，最少要记录哪几样东西？

## 1. 先把四个数字排队

它们都来自同一条杂物检测业务链，但**不是一个东西**：

| 来自哪里 | 值 | 比较对象 | 改动影响 |
|---|---:|---|---|
| 生成图 `model_params.score_thresh.urban_sundry` | 0.1 | 模型候选分数 | 哪些位置**有机会成为框**（解码阶段粗筛） |
| 生成图 `model_params.nms_thresh.urban_sundry` | 0.3 | 候选之间的**重叠率 IoU** | 同类重复框如何抑制（不是分数门槛！） |
| 视频 `sundry.json` 的 `default_threshold` | 0.3 | 报警阶段对应检测分数 | 未被任务配置替换时的**报警阶段**候选门槛 |
| 视频输入 schema 的 `threshold.SUNDRYSTACK.default` | 0.5 | 对外声明的**建议默认值** | 客户端/任务是否采用要看**实际下发值** |

> **⚠️ 最常见的误会：** 把 `nms_thresh = 0.3` 当成"模型置信度门槛 0.3"。不是！NMS 阈值比较的是**两个框的重叠比例 IoU**，0.3 表示"本书所引 NMS 分支在重叠达到 30% 时就会压制低分框"。

## 2. 看四份原始配置

### 2.1 模型解码的两个门槛

<details class="source"><summary>读源码 · 两个模型门槛</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 6928～6934 行

```toml
name = "KeepRatio"
[nodes.params.model_params.score_thresh]
urban_building_garbage = 0.1
urban_sundry = 0.1
[nodes.params.model_params.nms_thresh]
urban_building_garbage = 0.3
urban_sundry = 0.3
```

</details>

- `score_thresh`：检测 Filler 在解码每一行时，分数低于它的位置不生成框；
- `nms_thresh`：NMS 里 IoU ≥ 0.3 的低分重复框被压制。

### 2.2 报警 JSON 的默认阈值

<details class="source"><summary>读源码 · 报警默认键</summary>

**C · megflow-city-std**　`configs/v4.0.1/t4/video/sundry.json` 第 69～80 行

```json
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
```

</details>

注意键名是 `SUNDRYSTACK__URBAN_SUNDRY`：**`事件__类别`（双下划线分隔）**，全大写。

### 2.3 对外接口 schema 的默认值

<details class="source"><summary>读源码 · 输入接口中的事件键</summary>

**C · megflow-city-std**　`specs/v4.0.1/t4/assets/video/inputs/sundrystack_in_schema.json` 第 363～380 行

```json
"threshold": {
  "additionalProperties": {
    "type": "number"
  },
  "type": "object",
  "description": "阈值设置的接口，用于传入阈值",
  "title": "threshold",
  "properties": {
    "SUNDRYSTACK": {
      "type": "number",
      "title": "SUNDRYSTACK",
      "description": "杂物堆放阈值;高灵敏度阈值0.40，中灵敏度阈值0.45，低灵敏度阈值0.50",
      "default": 0.5,
      "minimum": 0.0,
      "maximum": 1.0
    }
  }
}
```

</details>

这里只有事件名 `SUNDRYSTACK`，没有类别后缀，默认值 0.5。它是对外接口声明的建议默认值；**任务实际下发的 `rule.threshold` 才是运行时生效的输入**。

## 3. 两个键不一样，运行时怎么找

静态默认键是 `SUNDRYSTACK__URBAN_SUNDRY`，动态接口键是 `SUNDRYSTACK`。它们能对应上吗？要看 `threshold_filter` 的合并逻辑。

<details class="source"><summary>读源码 · 生成检测键，检查类别和已有默认值</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/threshold_filter.rs` 第 991～1028 行

```rust,ignore
let push_detection = |result: &mut HashMap<String, Threshold>,
                      event_type: &str,
                      threshold_category: Option<&str>,
                      threshold: f32|
 -> bool {
    // 如果找不到或者和配置不相等，说明找错了，直接丢弃
    let category = item.category.to_uppercase();
    let threshold_key = format!("{event_type}__{category}");

    // category 和配置不匹配就自动丢弃
    if let Some(threshold_category) = threshold_category {
        // 和配置（默认配置 + 报警配置）不相等，就自动丢弃
        if category != threshold_category {
            warn!(
                "category({category}) != threshold_category({threshold_category}), skipped",
            );
            return false;
        }
    } else {
        // category 为空需要保证配置填过默认配置
        if !result.contains_key(&threshold_key) {
            warn!("threshold_category is missing, skipped",);
            return false;
        }
    }

    let thres = result.entry(threshold_key).or_insert_with(|| Threshold {
        threshold_type: ThresholdType::Detection(item.category.to_owned()),
        threshold,
    });
    thres.threshold = threshold;

    true
};

// key 全转大写，所有东西都跟小写没关系
let thresholds: HashMap<String, f32> =
    HashMap::from_iter(default.iter().map(|(k, &v)| (k.to_uppercase(), v)));
```

</details>

<details class="source"><summary>读源码 · 处理动态阈值、旧键和精确覆盖</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/threshold_filter.rs` 第 1146～1177 行

```rust,ignore
// 再遍历报警阈值，存在默认阈值就直接覆盖
// 需要 sort key，否则优先级可能会受到影响
for (key, &threshold) in alarm.iter().sorted_by(|a, b| a.0.cmp(b.0)) {
    let key = key.to_uppercase();
    let key = match self.legacy_keys.get(&key) {
        Some(key) => key.to_owned(),
        None => key,
    };
    if let Some(thres) = result.get_mut(&key) {
        // 完全一样，直接覆盖
        thres.threshold = threshold;
        continue;
    }

    let keys = key.split("__").collect::<Vec<_>>();
    if keys.is_empty() {
        warn!("unknown threshold pattern: {key}, skip");
        continue;
    }

    // 同样，第一个 key 一定是 event_type
    let event_type = keys[0];
    if let Some(paths) = paths.get(event_type) {
        match keys.len() {
            1 => {
                let mut contains = false;
                // 只有 event_type，可能出现在各种模型阈值上，优先级:
                // classification = regression(包括 pf) > detection
                // 需要先扫一遍所有 pattern 保证不存在属性
                // FIXME: 覆盖顺序没法准确覆盖最后一层的属性，目前只能全部都覆盖
                for (domain_name, class_name) in paths.iter() {
```

</details>

<details class="source"><summary>读源码 · 单段事件键的属性与检测分支</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/without_status/threshold_filter.rs` 第 1195～1222 行

```rust,ignore
                class_name.to_owned(),
            )),
        );
        contains = true;
        continue;
    }

    let domain_name = domain_name.to_lowercase();

    // 小写 attr 阈值
    if attr_keys.contains_key(&domain_name) {
        push_attr(
            &mut result,
            event_type,
            threshold,
            ThresholdType::Attr((
                item.category.to_owned(),
                domain_name,
                class_name
                    .as_ref()
                    .map(|class_name| class_name.to_lowercase()),
            )),
        );
        contains = true;
    }
}

// 在属性中存在，就不覆盖检测了
```

</details>

把这段阈值解析逻辑用步骤概括：

1. **先处理默认值**：键全部转大写（`thresholds`），对有意义的检测/属性路径建立初始阈值表。对杂物目标，类别大写是 `URBAN_SUNDRY`，所以完整键是 `SUNDRYSTACK__URBAN_SUNDRY`。
2. **再处理报警阈值**（`alarm`，即任务/报警配置传入的阈值）：
   - key 转大写；
   - 如果命中 `legacy_keys` 映射，换成新键；
   - **完全命中已有键**（如 `SUNDRYSTACK__URBAN_SUNDRY`）→ 直接覆盖，`continue`；
3. **拆键**：按 `__` 分割，第一个一定是 `event_type`。
   - 如果只有事件名（`keys.len() == 1`，如 `SUNDRYSTACK`）：
     - 先看这个事件有没有适用的属性路径（分类/回归/PF 优先于检测）；
     - 有属性匹配就 `push_attr`；没有才尝试检测路径；
     - 代码注释里还提到优先级和覆盖顺序的 FIXME。
4. **`push_detection` 的约束**：
   - 如果带了类别参数，类别必须和配置一致，否则丢弃；
   - 如果没带类别（只有事件名），必须保证完整键 `EVENT__CATEGORY` 已经在 `result` 里有默认配置，否则丢弃（`warn!("threshold_category is missing, skipped")`）。

所以：**对该杂物卡来说，在对应的检测分支、有效规则确实带入事件键等条件下，短键 `SUNDRYSTACK` 可以影响长键 `SUNDRYSTACK__URBAN_SUNDRY` 的检测门槛。** 但不要推广成"任何短键都能覆盖任何类别"。

## 4. 对一个 0.42 的目标做两个对照

假设某帧的 `urban_sundry` 候选分数是 0.42，已经过了模型解码（`score_thresh=0.1`）和 NMS，其他条件不变：

| 实际生效的报警阈值 | 结果 |
|---|---|
| 0.3（例如报警 JSON 默认未改、任务也未下发） | 0.42 ≥ 0.3 → 通过 |
| 0.5（任务下发了 `SUNDRYSTACK=0.5` 且被正确合并） | 0.42 < 0.5 → 被拒 |

**两次模型输出完全一样，报警结果却可能不同。** 反过来，如果模型侧 `score_thresh=0.1` 之前就把 0.08 的候选删了，下游把阈值改成 0.01 也不能凭空把它找回来——**上游删掉的目标，下游救不回。**

**把“恰好相等”单独验一次。** 假设两个同类框已经进入本书引用的 NMS 分支，较低分那个的 IoU 恰为 0.30。源码判断 `ovr >= nms_threshold`，门槛 0.30 时它会被压制。换到报警库 1.7.91 的检测分数判断，分数恰为 0.30，门槛也为 0.30，`score >= threshold.threshold` 成立，反而通过这道分数关。

两处都是大于等于，为什么动作相反？第一句问“够不够重复”，回答是就删除。第二句问“分数够不够”，回答是就保留。读判断式还要往下看它执行的是哪一个动作。若日志只显示两位小数，0.296 和 0.304 也可能都显示成 0.30。做边界测试时同时记录原始比较值与显示精度。

## 5. 确定"真正生效值"的最短记录

少了中间项，你只能说明"默认配置是什么"，不能声称用户实际用了 0.5。排查时至少记下：

```text
1. 生成图里的检测参数（score_thresh / nms_thresh，实际加载的那份 TOML）
2. 实际加载的 event_config_path（是 image/ 还是 video/ 的哪份 JSON）
3. 任务运行时下发的布控 JSON（threshold/extendParams 等）
4. 解析后的 rule.threshold（真正进入过滤器的那份）
5. 合并后的完整键（如 SUNDRYSTACK__URBAN_SUNDRY）
6. 目标分数、比较判定布尔值
```

有了这六项，才能回答"为什么 0.83 没报、0.42 报了"这类问题。

## 6. 维护灵敏度档位时的注意

schema 描述里写了"高灵敏度 0.40，中灵敏度 0.45，低灵敏度 0.50"之类的档位。若要维护现有档位：

- **只更新这一张卡实际消费的键**（比如杂物卡只动 `SUNDRYSTACK`/`SUNDRYSTACK__URBAN_SUNDRY` 相关的）；
- 按相同业务约定对齐默认值、推荐说明和接口 schema 文件；
- 模型还认得 `urban_building_garbage`，不代表这张卡就应该增加它的调节项——**模型能力 ≠ 业务卡暴露的配置面**。

## 7. 自测

1. 0.1、0.3、0.3、0.5 四个数字分别属于哪个阶段、比较什么？
2. `SUNDRYSTACK__URBAN_SUNDRY` 里的双下划线表示什么？键大小写敏感吗，代码怎么处理的？
3. 短键 `SUNDRYSTACK` 什么时候能影响检测阈值？有没有前提条件？
4. 模型侧 `score_thresh` 已经删掉了 0.08 的候选，把报警阈值改成 0.01 能恢复吗？

<details><summary>参考答案</summary>

1. 0.1 是模型解码 `score_thresh`（比较候选分数）；0.3 是模型 `nms_thresh`（比较框重叠 IoU）；0.3 是报警 JSON `threshold_filter` 的默认阈值（比较报警阶段检测分数）；0.5 是外部 schema 的建议默认值（是否生效看实际下发）。
2. 双下划线分隔 `事件__类别`；键在代码里转成大写处理（`to_uppercase()`），不区分原大小写，但配置也要按约定命名。
3. 当它落入检测分支、事件/类别路径匹配，且完整键已有默认配置（或类别校验通过）等条件时，才能覆盖完整键代表的检测门槛；不是无条件覆盖所有类别。
4. 不能。候选在模型解码阶段就被过滤掉了，下游过滤器只能处理已经进入候选列表的目标。

</details>
