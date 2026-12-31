# 打开 AlarmV2，过滤器到底由谁调用

> **🎯 本章目标**  
> 初学者常问："我在图里没看到 `threshold_filter` 节点，它到底在哪运行？" 读完这一章你要能回答：  
> 1. `AlarmV2` 节点和内部的一串 filter 是什么关系？  
> 2. 配置分哪三层，分别由谁读取？  
> 3. `preprocess`、`alarms[].filters`、根级 `filters`、`postprocess` 的真实执行顺序是什么？  
> 4. `FilterBase::run` 的每个参数是什么，过滤器怎么"删"候选？

![AlarmV2 节点与内部过滤器链](alarm_chain.svg)

## 1. 一句话先说清

> **💡 一个 `AlarmV2` 是图上的一个节点；多个 filter 是它内部依次调用的对象。**  
> 你在图 `connections` 里只能找到 `sundry_track:out → sundry_alert:inp → skip_exporter:inp`，**找不到 `threshold_filter:inp`**——因为它压根不是图节点。

嵌套关系：

```text
图上的连接   sundry_track:out → sundry_alert:inp → sundry_alert:out
                                     │
                                     └─ AlarmV2::exec
                                        ├─ 读取帧上携带的动态布控规则
                                        └─ 对每条匹配的规则进入 inner.run
                                           ├─ 准备中间信息（preprocess）
                                           ├─ 按事件、目标组织候选
                                           ├─ 顺序调用每个 filter.run
                                           └─ postprocess.run 写报警结果
```

## 2. 三种配置，分别由谁读

| 位置 | 例子 | 决定什么 |
|---|---|---|
| **图节点** | `ty = "AlarmV2"`、`event_config_path`、`alert_kind` | 用哪份静态报警 JSON、事件名映射（`ai-paas`/`legacy`/`limbo`） |
| **报警 JSON** | `alarms`、`preprocess`、`filters`、`postprocess` | 创建哪些处理器对象，静态参数是什么（如默认阈值） |
| **任务动态规则** | 平台下发的布控 JSON（`AlarmRule`） | 当前任务实际用的阈值、区域、持续时间、冷却时间、目标大小范围 |

> **🏭 打个比方：**  
> 报警 JSON 是"生产线的标准作业指导书"（有哪些质检关卡、每关大概怎么查）；  
> 平台下发的布控规则是"这一单的具体要求"（这次只看这个区域、阈值调高一点、持续 3 秒）；  
> `AlarmV2` 节点是"质检主管"：每次拿到一帧，读一遍这一单的要求，然后按顺序叫各道关卡 `run`。

## 3. 运行期第一步：读帧上的动态规则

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

这段在做：

1. 收一帧（`recv_v2` 封装了收发）；
2. 遍历 `frame_result.task_info`（挂在帧上的任务元信息），找名字像报警配置的 key（`is_alarm(key)`）；
3. 用 `DynamicAlarmConfigs::validator` 校验动态配置 JSON；
   - **校验失败**：把帧原样发出去并 `return Ok(())`，这一帧不处理；
4. 解析并更新 `self.dynamic_options`（当前任务的路由/阈值/区域等）。

### 3.1 按事件名找规则并执行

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

翻译：

- 取 `schema_version`（协议版本）以及这份报警配置里声明的事件名列表 `events`；
- 对每个事件名：
  - 如果是旧协议 `V1Server`：按前缀匹配 `alarm_configs` 的键，匹配上就对里面每条规则调 `inner.run`；
  - 其他版本：`alarm_configs` 里有这个键才对每条规则调 `inner.run`；
- 最后把帧发给下游。

> **⚠️ 小白避坑：** 看见配置里写了一个事件，**不代表这一帧一定会走它**——还要看当前任务的动态配置里有没有这个事件、校验有没有通过。没有匹配到规则时，`inner.run` 根本不会调用。

## 4. 构建期：报警 JSON 如何变成一串处理器

`AlarmV2::new` 时（或第一次加载报警 JSON 时）会解析 JSON 并创建过滤器对象。源码在 `general_alarm.rs`。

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

这几段说明：

1. **`preprocess[]` 里 `process_type == "filter"`** 的条目会被 `make_filter` 创建成对象，放进 `filter_before_mapping`（映射前过滤器）。
2. 其他 `process_name` 是开关，设置 `PreprocessSettings` 里的布尔值（如 `set_frame_id`、`set_pts`、`set_binds`、`set_finished_track_ids`……）。**这些不是图像预处理**，只是"给报警中间信息填字段"。
3. **`alarms[].filters`** 创建的对象放进 `target_mapping_filters`（按事件/目标映射的过滤器列表）。
4. **根级 `filters[]`** 创建的对象放进 `filter_after_mapping`，并且每个过滤器的 params 都会自动注入 `customSettings`。
5. **`postprocess` 为空**时，自动补一个 `default_postprocess`。

> **💡 记住两个"前/后"不是一回事：**  
> - 模型前处理 = 裁图/缩放/换色（ImageOp）；报警 preprocess = 填帧号/时间/绑定/结束轨迹等中间信息。  
> - 模型后处理 = Filler 解码模型输出；报警 postprocess = 把筛完的候选写成报警协议。

## 5. 运行期真正的顺序：三个循环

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

执行顺序是：

```text
0. 收集候选：frame_result.items 里所有"没有被 filtered_nodes 屏蔽给本节点"的目标
        （可变引用列表，不是拷贝）
1. filter_before_mapping      ← preprocess[] 里 process_type == "filter" 的条目
2. target_mapping_filters[idx] ← alarms[].filters（按事件/目标映射）
3. filter_after_mapping       ← 根级 filters[]，按 JSON 数组顺序
4. postprocess                ← 原样/组织报警结果（后面章节讲）
```

**不要按 JSON 各字段书写位置猜顺序！** 比如 `sundry.json` 里 `alarms[0].filters` 的 `itemresult_filter` 写在文件前面、根级 `filters` 写在后面；实际执行时 `alarms[0].filters` 先跑，根级 `filters` 后跑。

每个过滤器调用前还会先调 `clear_finished_track_ids(frame_id, &finished_track_ids)`，默认实现转到 `skip`——这是给有状态过滤器清理"已经结束的轨迹"用的。

**名单里少了一项，原帧也少了一项吗？** 假设帧里有三条目标记录 11、12、13。进入某个事件时，程序先准备一份指向这些记录的名单。类别筛选后名单为 [11,13]，分数筛选后只剩 [13]。在这条链上，后面的区域判断就看不到 12。

仔细看下面的 ItemList。最外面的 Vec 表示名单，里面的 &mut 表示可以借这份名单修改原记录。只从名单删去某一项，不会自动从 frame.items 删除底层对象；若通过引用改了某一项的矩形，则可能真的改到原记录。排查时要分别看原帧、当前事件的候选名单和最终输出。一处有 3 条、另一处只有 1 条可以完全正常。

为什么每轮还要处理结束的轨迹？假如 17 号轨迹已经离开，时间过滤器仍保留它的票，后面相同键就可能读到过期历史。清理记录属于维护状态，和本帧是否有值得报警的框是两个问题。

## 6. `FilterBase`：每个过滤器的统一接口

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

逐个参数用大白话说：

| 参数 | 类型 | 是什么 / 能干什么 |
|---|---|---|
| `&mut self` | 过滤器自己 | 可以保存跨帧状态（例如上一次报警时间、每个 track 的窗口） |
| `item_results` | `&mut Vec<&mut Dr<ItemResult>>` | 当前候选目标的可变引用列表；可以 `retain` 删除引用、改 `rect` 等字段、读属性 |
| `rule` | `&AlarmRule` | 当前这一单的动态规则：阈值表、ROI、持续时间、冷却、目标大小范围等 |
| `internal_info` | `&mut AlarmIntermediateInfo` | 这一帧/这一规则的中间信息：`frame_id`、`pts`、当前事件、当前 ROI、结束轨迹、describe 状态 |
| `related_items` | `&mut HashMap<usize, Vec<ItemResult>>` | 关联目标的共享数据；**不要**把它和 `FrameResult.binds` 或图的 `related_nodes` 混成一样东西 |

### 6.1 `retain` 到底"删"了什么？

`item_results` 是一个**引用列表**。`item_results.retain(|item| ...)` 返回 false 时，只是把这个引用从**列表**里去掉：

- 底层 `frame_result.items` 字典里的那条 `ItemResult` 还在；
- 如果在 `run` 里通过 `&mut` 改了 `item.rect`，底层数据会真的变；
- 如果删掉引用，后面的过滤器就看不到它了（本轮被淘汰）。

这解释了为什么"日志里 `frame.items` 还有这个框，但报警没出来"：它可能在某道过滤器的 `retain` 里被移出了候选列表。

### 6.2 生命周期：`skip` / `clear_finished_track_ids` / `reset`

- `run`：每处理一帧、每条规则调用一次；
- `clear_finished_track_ids`：每轮运行每个过滤器前调用，默认调用 `skip(frame_id, finished_track_ids)`；`finished_track_ids` 来自 preprocess 的 `set_finished_track_ids`；
- 有状态过滤器（按 `track_id` 存历史的）必须实现 `skip` 清理结束的轨迹，或者会内存泄漏/把旧轨迹状态带到新轨迹上；
- `reset`：流重置时清空一切状态。

## 7. 常见的内置过滤器

不用写代码，只要在报警 JSON 里写 `process_name` 就能用（来自 `pplcore-rs` 或业务仓）：

下表以 **`pplcore-rs` 1.7.91 实际注册的 `process_name`** 为准（业务仓还可能有带前缀的自定义过滤器）：

| `process_name` | 干什么 | 本章后续 |
|---|---|---|
| `itemresult_filter` | 按表达式筛类别（如 `category == 'urban_sundry'`） | [spatial.md](spatial.md) |
| `rect_size_filter` | 按目标相对画面大小（换算成面积）筛选 | [spatial.md](spatial.md) |
| `rect_hw_ratio_filter` | 按框的高宽比筛选 | 同类 |
| `rect_edge_filter` | 按框是否贴边等边界条件筛选 | 同类 |
| `threshold_filter` | 按检测/属性分数阈值筛选 | [threshold.md](threshold.md) |
| `roi_filter` | 只保留位于 ROI 多边形内的目标 | [spatial.md](spatial.md) |
| `mask_filter` | 删除落在屏蔽区的目标 | [spatial.md](spatial.md) |
| `obj_count_filter` | 按目标数量条件筛选 | — |
| `best_rect_filter` | 每类/每区域只留最佳框 | — |
| `combination_filter` | 把相邻同类碎框合并成一个外接框（业务仓可能是 `[前缀]combination_filter`） | [business.md](business.md) |
| `cooldown_filter` | 冷却：同一轨迹/区域报过多久内不再报 | [time.md](time.md) |
| `window_duration_filter` | 持续时间滑动窗口筛选 | [time.md](time.md) |
| `static_fp_box_filter` / `static_fp_frame_filter` | 静态误报框/帧过滤 | — |
| `model_relation_filter` | 按模型/目标关系过滤 | — |
| `template_relation_filter` | 按模板/关联关系过滤 | — |
| `ir_filter` / `sql_filter` | 红外/数据库等特定业务过滤 | — |

> 不同版本的注册列表可能变化；以你实际依赖版本的 `register_filter_v2!` 源码为准。

## 8. describe：让过滤器说出"谁在哪一关被拒了"

<details class="source"><summary>读源码 · 过滤器判定历史</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 63～71 行

```rust,ignore
pub fn describe_filter(
    name: String,
    item_id: usize,
    result: bool,
    internal_info: &mut AlarmIntermediateInfo,
) {
    let status = internal_info.item_filter_status.entry(item_id).or_default();
    status.push((name, result));
}
```

</details>

打开 `PPLCORE_RS_DESCRIBE` 环境变量后，过滤器在 `retain` 之前对每个候选调用 `describe_filter(name, item.item_id, passed, internal_info)`，把"哪个过滤器、通过还是拒绝"记在中间信息里。最后 `general_alarm` 会找**第一个 `false` 的记录**写到 `FilterInfo`（`filter_name`、`message = Filtered/Passed`）。

> **⚠️ 重要：** 如果某个过滤器没有调用 `describe_filter`，或者没有记录，查找时可能拿到空列表并显示 `Passed`。**`Passed` 不能单独证明所有过滤器都执行过**。判断时还要看候选数量、describe 是否开启、最终写入位置。见 [debug.md](debug.md) 和 [case.md](case.md)。

## 9. 自测

1. 为什么在图的 `connections` 里找不到 `threshold_filter:inp`？它实际由谁调用？
2. `AlarmV2` 的执行顺序是 `preprocess` → `alarms[].filters` → 根级 `filters` → `postprocess`。这个顺序是看 JSON 的书写顺序得出的吗？源码依据是哪几个循环？
3. `FilterBase::run` 里 `item_results.retain(...)` 返回 false，`frame.items` 里的目标会被删掉吗？通过引用修改 `item.rect` 会生效吗？
4. 一个过滤器忘了实现 `skip` 清理结束轨迹，会有什么问题？

<details><summary>参考答案</summary>

1. 因为 `threshold_filter` 不是图节点，没有图端口；它是 `AlarmV2` 节点内部的 `FilterBase` 对象，由 `AlarmV2` → `inner.run` 的循环调用 `filter.run(...)`。
2. 不是按 JSON 书写顺序；源码 `general_alarm.rs` 有三个循环：先 `filter_before_mapping`，再 `target_mapping_filters[idx]`，再 `filter_after_mapping`，最后才 `postprocess.run`。
3. 不会从 `frame.items` 删除，只是从候选引用列表移除，后续过滤器看不到它；通过 `&mut` 修改 `rect` 等字段会改到底层数据。
4. 已结束轨迹的历史状态不会被清理，可能内存泄漏，或让新轨迹复用旧轨迹的计时/冷却状态。

</details>
