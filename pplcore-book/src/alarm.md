# 打开 AlarmV2，过滤器到底由谁调用

**一个 AlarmV2 是图上的节点，多个 filter 是它内部依次调用的对象。** 想在图 connections 里找 threshold_filter:inp，通常会找不到。看两段嵌套关系：

```text
图上的连接   sundry_track:out → sundry_alert:inp → sundry_alert:out
                                     │
                                     └─ AlarmV2::exec
                                        ├─ 读取任务的规则与版本
                                        └─ 每条匹配规则进入 inner.run
                                           ├─ 准备中间信息
                                           ├─ 按事件、目标和区域组织候选
                                           ├─ 顺序调用 filter.run
                                           └─ postprocess.run 写报警结果
```

## 有三种配置，分别由谁读

| 位置 | 例子 | 决定什么 |
|---|---|---|
| 图节点 | ty=AlarmV2，event_config_path，alert_kind | 用哪份静态卡片和事件名 |
| 报警 JSON | alarms、preprocess、filters、postprocess | 创建哪些处理器，静态参数如何设置 |
| 任务动态规则 | AlarmRule 中的阈值、区域、持续和冷却时间 | 当前任务实际用哪些业务要求 |

<details class="source"><summary>读源码 · 读取任务中的动态配置</summary>

**A · pplcore-rs 1.7.91**　`src/nodes/alarm_v2.rs` 第 87～111 行

```rust,ignore
async fn exec(&mut self, _: &Context) -> Result<()> {
    match recv_v2(&self.name, &self.inp, &self.out).await {
        // if self.name in AlarmV2, execute AlarmV2 logic; and this event read from dyanmic rules;
        Ok(ea) => {
            let result = ea.get_ref();

            // 检查是否有配置从 frame 中配置
            {
                let frame_result = result.read().await;

                for (key, value) in &frame_result.task_info {
                    if is_alarm(key) {
                        if let Some(value) = value.as_object() {
                            if !DynamicAlarmConfigs::validator(value) {
                                drop(frame_result);
                                self.out.send(ea).await.ok();
                                return Ok(());
                            }
                            let dynamic_options =
                                DynamicAlarmConfigs::new_and_parse(key, value).unwrap();
                            self.dynamic_options.update(&dynamic_options);
                        }
                    }
                }
            }
```

</details>

<details class="source"><summary>读源码 · 根据事件和规则执行</summary>

**A · pplcore-rs 1.7.91**　`src/nodes/alarm_v2.rs` 第 116～150 行

```rust,ignore
        if monitor_actived() {
            let stream_id = ea.info().from_addr.unwrap_or_default();
            frame_result
                .metas_record
                .insert("stream_id".to_string(), stream_id as usize);
        }
        debug!("[{}] frame_id {} alarmed", self.name, frame_result.frame_id);
        let schema_version = &self.dynamic_options.schema_version;
        let events = &self.inner.get_events(schema_version);
        let events: Vec<_> = events.iter().unique().collect();
        debug!(
            "[{}] events from alarm_config: {:?}, events from customSettings: {:?}",
            self.name,
            events,
            self.dynamic_options.alarm_configs.keys()
        );
        for event_name in events {
            if schema_version == &SchemaVersion::V1Server {
                for (alarm_type, rules) in self.dynamic_options.alarm_configs.iter() {
                    if event_name.starts_with(alarm_type) {
                        for rule in rules.iter() {
                            self.inner.run(frame_result, rule, schema_version);
                        }
                    }
                }
            } else if self.dynamic_options.alarm_configs.contains_key(event_name) {
                let rules = self.dynamic_options.alarm_configs[event_name].to_owned();
                for rule in rules.iter() {
                    self.inner.run(frame_result, rule, schema_version);
                }
            }
        } // only key that has name will be put into inner run
    } // run if key is contained
    self.out.send(ea).await.ok();
}
```

</details>

<details class="source"><summary>读源码 · 哪些是预处理开关，哪些是前置过滤器</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/general_alarm.rs` 第 66～91 行

```rust,ignore
let mut preprocess_settings = PreprocessSettings::default();
for preprocess in &alarm.config.preprocess {
    if preprocess.process_type == "filter" {
        let filter = make_filter(&preprocess.process_name, preprocess.params.clone());
        alarm.filter_before_mapping.push(filter);
    } else {
        match preprocess.process_name.as_str() {
            "set_frame_id" => preprocess_settings.set_frame_id = true,
            "set_binds" => preprocess_settings.set_binds = true,
            "set_event_and_target" => preprocess_settings.set_event_and_target = true,
            "set_finished_track_ids" => preprocess_settings.set_finished_track_ids = true,
            "set_schema_version" => preprocess_settings.set_schema_version = true,
            "set_atom_fps" => preprocess_settings.set_atom_fps = true,
            "set_pixel_format" => preprocess_settings.set_pixel_format = true,
            "set_original_image" => preprocess_settings.set_original_image = true,
            "set_pts" => preprocess_settings.set_pts = true,
            "set_frame_metas" => preprocess_settings.set_frame_metas = true,
            "set_usr_frame_id" => preprocess_settings.set_usr_frame_id = true,
            _ => (),
        }
    }
}
alarm.preprocess_settings = preprocess_settings;
for alarm_detail in &alarm.config.alarms {
    let mut event_filters = vec![];
    for filter in alarm_detail.filters.iter() {
```

</details>

<details class="source"><summary>读源码 · 创建后置过滤列表和默认后处理</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/general_alarm.rs` 第 105～138 行

```rust,ignore
        let filter = make_filter(&filter.process_name, filter_params);
        event_filters.push(filter);
    }
    alarm.target_mapping_filters.push(event_filters);
}
for filter in &alarm.config.filters {
    let filter_params = match &filter.params {
        Value::Object(params) => {
            let mut params = params.clone();
            params.insert("customSettings".into(), json!(custom_settings));
            json!(params)
        }
        Value::Null => {
            let mut params = serde_json::Map::default();
            params.insert("customSettings".into(), json!(custom_settings));
            json!(params)
        }
        params => params.clone(),
    };
    let filter = make_filter(&filter.process_name, filter_params);
    alarm.filter_after_mapping.push(filter);
}

if alarm.config.postprocess.is_empty() {
    let params = json!({});
    alarm
        .postprocess
        .push(make_postprocess("default_postprocess", params));
}

for postprocess in &alarm.config.postprocess {
    if postprocess.process_type == "postprocess" {
        let postprocess_params = match &postprocess.params {
            Value::Object(params) => {
```

</details>


构建阶段先解析 JSON 并创建对象。运行阶段再从帧 task_info 中识别动态配置。能看到静态文件不保证当前任务匹配了该事件。代码里校验失败可能直接转发，匹配不到规则也不能指望执行具体过滤器。

## 两个 preprocess、两个 postprocess

模型前处理是像素变换。报警 preprocess 中的 set_pts 是把时间准备好，set_binds 是准备关系，set_finished_track_ids 让有状态逻辑知道哪些轨迹已经结束。它们不负责把 BGR 改成 RGB。若 preprocess 条目本身的 process_type 是 filter，则会另行创建映射前过滤器。

模型后处理把数字变成框、属性或点。报警 postprocess 把筛选后的候选与规则、区域和事件组织成业务输出。杂物 JSON 省略了 postprocess，通用逻辑会补上 default_postprocess。

## 运行时真正的顺序

<details class="source"><summary>读源码 · 三个循环的先后次序</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/general_alarm.rs` 第 401～450 行

```rust,ignore
let mut item_results = frame_result
    .items
    .values_mut()
    .filter(|v| !v.filtered_nodes.contains(&self.node_id))
    .collect_vec(); // borrow item from item results
debug!(
    "length of items after filtered_nodes: {:?}",
    item_results.len()
);

for filter in self.filter_before_mapping.iter_mut() {
    filter
        .clear_finished_track_ids(frame_id, &intermediate_info.finished_track_ids);
    filter.run(
        &mut item_results,
        rule,
        &mut intermediate_info,
        &mut related_items,
    );
}
debug!("length of items after preprocess {:?}", item_results.len());
for filter in self.target_mapping_filters[idx].iter_mut() {
    filter
        .clear_finished_track_ids(frame_id, &intermediate_info.finished_track_ids);
    filter.run(
        &mut item_results,
        rule,
        &mut intermediate_info,
        &mut related_items,
    );
}
debug!(
    "length of items after target mapping {:?}",
    item_results.len()
);
for filter in self.filter_after_mapping.iter_mut() {
    filter
        .clear_finished_track_ids(frame_id, &intermediate_info.finished_track_ids);
    filter.run(
        &mut item_results,
        rule,
        &mut intermediate_info,
        &mut related_items,
    );
    debug!(
        "length of items after filter {:?}: {:?}",
        filter.name(),
        item_results.len()
    );
}
```

</details>

<details class="source"><summary>读源码 · ItemList 和 FilterBase</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 12～35 行

```rust,ignore
pub type ItemList<'a> = Vec<&'a mut Dr<ItemResult>>;
pub type RelatedItems = HashMap<usize, Vec<ItemResult>>;

pub trait FilterBase {
    fn new(name: String, params: Value) -> Self
    where
        Self: Sized; // name from filter_type, params from params
                     // 初始化，可以配置一些参数，支持有状态
    fn run(
        &mut self,
        item_results: &mut ItemList<'_>,
        rule: &AlarmRule,
        internal_info: &mut AlarmIntermediateInfo,
        related_items: &mut RelatedItems,
    );
    fn skip(&mut self, _frame_id: usize, _finished_track_ids: &[String]) {} // on skip, clear infos like track_ids
    fn clear_finished_track_ids(&mut self, frame_id: usize, finished_track_ids: &[String]) {
        self.skip(frame_id, finished_track_ids)
    }
    fn reset(&mut self) {} // on reset, clear everything
    fn name(&self) -> &str {
        "unamed_filter"
    }
}
```

</details>


先从 frame_result.items.values_mut() 收集当前节点可见目标，再依次运行 filter_before_mapping、target_mapping_filters[idx]、filter_after_mapping。杂物卡的 itemresult_filter 在 `alarms[0].filters`，先执行类别表达式，根级 filters 再处理大小、分数等。**不要按 JSON 各字段书写位置猜调用顺序，要看这三个 for。**

逐个看 run 的参数：

- `&mut self` 允许同一过滤器记录历史，例如上一次报警时间。实例是否按路隔离需要结合具体运行图和上下文核实。
- `item_results` 是可变引用构成的列表。retain 去掉一个引用，表示本轮候选少了一个；底层 frame.items 的记录不一定被删除。若通过引用改了 rect，则底层数据会变化。
- `rule` 借用当前任务的规则。同一个卡片配置可能被多个任务用不同阈值调用。
- `internal_info` 在处理器间传递当前事件、区域、帧号、状态和描述信息。是否设置了所需字段要回看 preprocess。
- `related_items` 用于共享关联目标相关数据。不要把它和 FrameResult.binds 或整张图的 related_nodes 混成一个东西。

每轮运行前还会调用 clear_finished_track_ids，默认实现转到 skip。需要跨帧状态的过滤器必须考虑目标死亡、跳帧和 reset。无状态的类别检查通常不用自己维护这些表。
