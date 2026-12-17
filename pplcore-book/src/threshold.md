# 0.1、0.3、0.3 和 0.5 各管什么

这四个数字都来自同一条杂物检测业务链。先把它们按「拿什么数去比较」整理清楚。

| 来自哪里 | 值 | 比较对象 | 改动影响 |
|---|---:|---|---|
| 生成图 model_params.score_thresh.urban_sundry | 0.1 | 模型候选分数 | 哪些位置有机会成为框 |
| 生成图 model_params.nms_thresh.urban_sundry | 0.3 | 候选之间的重叠率 | 同类重复框如何抑制 |
| 视频 sundry.json 的 default_threshold | 0.3 | 报警阶段对应模型检测分数 | 未被任务配置替换时的候选门槛 |
| 视频输入 schema 的 threshold.SUNDRYSTACK.default | 0.5 | 对外声明的建议默认值 | 客户端或任务是否采用要看实际下发值 |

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


## 两个键不一样，运行时怎么找

静态默认键为 `SUNDRYSTACK__URBAN_SUNDRY`。双下划线把事件和类别隔开。对外 schema 却只有 `SUNDRYSTACK`。想知道二者能否对应，得读本版本公共 threshold_filter 的合并逻辑。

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


1. 解析默认键，建立有意义的检测或属性路径。对这个目标，category 大写得到 URBAN_SUNDRY。
2. 动态报警键会被整理大小写并考虑 legacy_keys。完全命中已有键时直接更新。
3. 只有事件名的键还可能对应属性。代码会先查适用的属性路径，若没有相应属性覆盖，再尝试检测路径。没有类别后缀时，push_detection 会检查该事件和类别的完整键是否已有默认配置。
4. 因此本卡在对应的检测分支、有效规则确实带入该事件键等条件下，短键可以影响长键代表的分数门槛。别把它推广成任何短键都能覆盖任何类别。

## 对一个 0.42 的目标做两个对照

假设分数无需再归一化、NMS 后仍存在、其余条件不变。若最终采用 0.3，0.42 通过；若动态规则使生效门槛成为 0.5，0.42 被拒绝。两次原始模型输出完全一样，报警可能不同。反过来，如果模型侧早已删除 0.08 的候选，下游改成 0.01 也不能凭空重建它。

**确定真实生效值的最短记录**：生成图的检测参数 → 实际加载的 event_config_path → 下发 JSON → 解析后的 rule.threshold → 合并后的完整键、目标分数、判定布尔值。少了中间两项时，只能说明默认配置是什么，不能声称用户实际用了 0.5。

若维护现有灵敏度档位，只更新这一张卡实际消费的键，并按相同业务约定对齐默认值、推荐说明和接口文件。模型还认得建筑垃圾不代表这张卡就应该增加它的调节项。
