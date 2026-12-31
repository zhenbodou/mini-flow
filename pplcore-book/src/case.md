# 综合走读：带一帧杂物视频走完十二站

> **🎯 本章目标**  
> 把前面所有章节合起来，跟一帧真实业务的视频走完全程。现在你拿到一个问题：  
> **"日志里已经有一个 0.83 的杂物框，为什么界面没报警？"**  
> 读完你要能指出这条记录在哪一站、因为什么失去了报警资格，并知道每一站该查什么。  
> 下表的图节点和过滤器顺序来自城管仓 T4 生成图；帧号、位置、分数和规则用于推演，不是设备输出。

## 1. 先画清父图和子图

<details class="source"><summary>读源码 · 视频父图的输入、两条线和子图边界</summary>

**C · megflow-city-std**　`ppls/v4.0.1/t4/city_video_all.toml` 第 816～847 行

```toml
[[graphs]]
name = "city_video_all"
[[graphs.nodes]]
name = "main_graph_preprocess"
ty = "pplcore_std::MainGraphPreprocess"
res = [ "mem_pool",]

[[graphs.nodes]]
name = "MainGraphInference"
ty = "video"

[[graphs.nodes]]
name = "converter"
ty = "FrameConverterV2"

[[graphs.connections]]
cap = 4
ports = [ "main_graph_preprocess:out", "MainGraphInference:inp",]

[[graphs.connections]]
cap = 4
ports = [ "converter:out", "main_graph_preprocess:inp",]

[[graphs.inputs]]
name = "inp"
cap = 4
ports = [ "converter:frame",]

[[graphs.outputs]]
name = "out"
cap = 4
ports = [ "MainGraphInference:out",]
```

</details>

用图引擎教程（`engine/graph-guide.md` 第 8.12 节）的读法：

- 父图入口 `inp` 接到 `converter:frame`；
- `converter:out` 接到 `main_graph_preprocess:inp`；
- `main_graph_preprocess:out` 接到 `MainGraphInference:inp`；
- `MainGraphInference` 的 `ty` 是 `"video"` —— 这不是注册节点类型，而是一个**子图名**。向下找名为 `video` 的图，才会看到具体卡片分支；
- 父图输出 `out` 来自 `MainGraphInference:out`。

在 `video` 子图里，杂物（`SUNDRYSTACK`）有关的路径是：

```text
city_video_all（父图）
   converter → main_graph_preprocess → MainGraphInference
                                             │ 打开 video 子图
                                             ▼
       选取 SUNDRYSTACK 路径 → sundry_det_sync_inf
                                     ↓
                             sundry_det_reorder
                                     ↓
                                sundry_track
                                     ↓
                                sundry_alert → skip_exporter
```

图中的其他共享分支和服务输出这里省略；**别把这张局部图当成整个服务的完整接线**。

## 2. 第 1～6 站：框是从哪里来的

| 站 | 动作 | 纸上新增/变化的记录 |
|---:|---|---|
| 1 | 输入视频帧 | `frame_id = 42`，`pts = 1680`，原图 1920×1080 |
| 2 | 主图预处理 | 创建 `item 10`，类别 `IMAGE`，范围整图 |
| 3 | 卡片分支和推理入口 | 信封未跳过、`IMAGE` 可见，进入组批 |
| 4 | 制作输入 | BGR、1280×768、KeepRatio，记录坐标矩阵 `mat` 与来源 `item_idx=10` |
| 5 | 解码 | 假设两类分数为 0.12、0.83，胜者是第二类 `urban_sundry` |
| 6 | 还原并去重 | 假设模型框 `(200,200,400,400)`，乘逆矩阵得原图框 `(300,300,600,600)`，保留为 `item 57` |

**逐站回顾：**

- **第 1 站：** `FrameConverterV2` 把解码后的画面包成 `FrameResult`，挂上平台下发的布控规则。
- **第 2 站：** `MainGraphPreprocess` 先看 `skipped`（这里为 false），必要时搬设备内存/转颜色，然后调用 `add_item("IMAGE", 整图框)` 创建 item 10。注意：**10 是 IMAGE 目标，描述"输入整张图"**。
- **第 3 站：** 检测节点 `sundry_det_sync_inf` 按 `image_process.class_names=["IMAGE"]` 选到这个目标；它不被 `filtered_nodes` 屏蔽，所以进入 `Batching`。
- **第 4 站：** `CropResize` 把整图裁成 1280×768（KeepRatio，缩放 2/3，有效内容 1280×720），生成裁剪图 `Image`：带新的 `mat`、`item_idx.idx = 10`。
- **第 5 站：** 模型输出第一层表每行 6 列：`[building 分数, sundry 分数, x1, y1, x2, y2 偏移]`。这一行是 `[0.12, 0.83, ...]`：
  - 粗筛看 max 分数 0.83 ≥ 0.1（`score_thresh`）→ 通过；
  - 最终类别取 `argmax` → `urban_sundry`；
  - 锚点 + 偏移得到模型框，乘逆矩阵回原图 → `(300,300,600,600)`；
  - NMS 后保留。
- **第 6 站：** `add_normed_item("urban_sundry", rect, normed_rect)` 分配 `item_id = 57`。**57 和 10 是不同记录**：10 描述输入整图，57 才描述检出的杂物。

> **排查提示：** 如果日志里只看到 `IMAGE`，先检查三件事：模型是否真的执行了？输出是否读对了第二列（`urban_sundry`）？NMS 之后是否保留了这个框？

## 3. 第 7～9 站：报警入口看得见这个框吗

### 第 7 站：重排（Reorder）

如果比当前序号更小的信还没到，后面推完的框可能已经就绪，但跟踪节点还没收到它。城管生成图里用的是**裸名 `Reorder`**（`flow-rs` 的实现）：

<details class="source"><summary>读源码 · flow-rs 的裸名 Reorder</summary>

**R · flow-rs 0.8.42**　`src/node/reorder.rs` 第 31～74 行

```rust,ignore
    async fn exec(&mut self, _: &Context) -> Result<()> {
        if let Ok(msg) = self.inp.recv_any().await {
            let id = msg
                .info()
                .partial_id
                .expect("partial_id required by reorder");
            assert!(id >= self.seq_id);
            if id == self.seq_id {
                self.seq_id += 1;
                self.out.send_any(msg).await.ok();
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
                }
            }
        } else {
            assert!(self.cache.is_empty());
        }
        Ok(())
    }
}

node_register!("Reorder", Reorder);
```

</details>

它和 `pplcore_std::Reorder` 相似：按 `partial_id` 从 `seq_id` 连续放出。但**注册名不同**（裸名 vs 带前缀），不要假设两个实现逐字一致。

### 第 8 站：跟踪（IoUTracker）

假设 `item 57` 被分到 `track_id = 17`。

如果本次这条轨迹被跟踪逻辑筛掉（比如 `num_valid < min_boxes` 或 `max_score < sigma_h`），0.6.50 的跟踪器会把 `related_nodes` 里的地址写进目标的 `filtered_nodes`：

<details class="source"><summary>读源码 · 跟踪结果与 filtered_nodes 的写入</summary>

**V · pplcore-std 0.6.50**　`src/nodes/trackers/iou_tracker.rs` 第 149～181 行

```rust,ignore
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

    // filtered items
    for index in filtered_item_ids.iter() {
        let item = frame
            .items
            .get_mut(&self.ids[process_type][*index])
            .unwrap();
        item.filtered_nodes.extend(self.related_nodes.to_owned());
    }

    // 新增 failed items
    for &track_id in died_track_ids.iter() {
        frame.failed_tracks.push(FailedItem {
            track_id,
            category: process_type.clone(),
        })
    }
}
```

</details>

图里 `sundry_track` 的 `related_nodes` 包含 `MainGraphInference::sundry_alert`——所以一旦被跟踪器过滤，**报警节点就看不见 `item 57`**（虽然它还在 `frame.items` 里）。

### 第 9 站：报警入口（AlarmV2）

`AlarmV2` 要能：

1. 在帧的 `task_info` 里找到匹配当前事件的**动态规则**（`AlarmRule`），校验通过；
2. `schema_version` 对应的事件名在 `alarm_configs` 里存在；
3. 收集候选时，目标没有在 `filtered_nodes` 里屏蔽本节点。

如果第 8 站已经屏蔽，或者动态规则没匹配上，`item 57` 就进不了这次报警的候选列表。

**版本差异对照（很重要）：**

<details class="source"><summary>读源码 · 城管锁定的 0.6.50 怎样筛选输入</summary>

**V · pplcore-std 0.6.50**　`src/nodes/sync_inference.rs` 第 194～213 行

```rust,ignore
}

let arc_frame = env.unpack();
let frame = arc_frame.read().await;
let items: Vec<_> = frame
    .items
    .values()
    .filter(|item| {
        self.class_names.contains(&item.category)
            && !item.filtered_nodes.contains(&self.node_id)
    })
    .map(|x| x.item_id)
    .collect();
drop(frame);
if items.is_empty() {
    self.out.send(env.repack(arc_frame)).await.ok();
} else {
    self.batching.push((items, arc_frame, env.repack(())));
}
false
```

</details>

- **0.6.50 的同步推理**只检查 `node_id`；
- **本书主讲的 0.6.65** 还额外检查 `embeded_node_id` 和 `server_node_id`。
- 用另一个版本的断点推断屏蔽行为会偏差。**谁写了地址、谁检查了地址、两边字符串是否完全一致**，要一起看。

## 4. 第 10～12 站：为什么今天不报，下一次才报

| 站 | 动作 | 结果 |
|---:|---|---|
| 10 | 静态筛选 | 假设本轮有效门槛 0.5、目标面积 90,000（通过大小）、在多边形内且未被屏蔽 → 0.83 候选继续 |
| 11 | 视频历史 | 假设是轨迹 17 第一次出现、规则要求持续 2 秒 → 窗口没满，本次到这里就可能被拦截；以后通过还要看冷却、合并、重复 |
| 12 | 写结果 | 各关都通过后，默认后处理按输出类型和接口版本组织报警；若这里能查到输出而界面还是没有，继续查输出适配和服务传递 |

第 10 站：0.83 > 0.5，面积 `300×300 = 90,000`（按 1000×1000 推演），ROI 内、非屏蔽 → 通过。

第 11 站：轨迹 17 第一次出现，`window_duration_filter` 的窗口还没满（或者最旧位/票数不足）→ 被拦。**这不是模型或框的问题，而是"还要再观察一会儿"。**

第 12 站：V2 目标报警写入：

<details class="source"><summary>读源码 · V2 目标报警写入</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/postprocesses/general_postprocess.rs` 第 406～437 行

```rust,ignore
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
                        .as_ref()
                        .unwrap_or(&Vec::new()),
                ) {
                    rois.extend(
                        extra_rois.iter().map(|x| x.id()).collect::<Vec<_>>(),
                    );
                } // get extra roi id
                item_result.push_alarm(json!([
                    {
                        "ruleId": rule.alertor_id,
                        "areaIds": &rois,
                        "eventType": output_event_type,
                        "subType": sub_type,
                        "targets": targets,
                        "level": "ALARM_LEVEL",
                        "labels": rule.labels
                    }
                ]));
            }
        }
    }
}
```

</details>

这条 V2 报警写在 `item_result` 的报警字段里，包含 `ruleId`、`areaIds`、`eventType`、`subType`、`targets`、`level`、`labels`。如果日志里能在 postprocess 找到这条记录，而界面没有，下一步就是查输出协议/服务传递。

### describe 怎么帮你找"第一道拒绝的过滤器"

<details class="source"><summary>读源码 · 描述中如何挑选首个失败过滤器</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/general_alarm.rs` 第 457～492 行

```rust,ignore
    roi.clone(),
    PostprocessInput {
        items,
        related_items,
    },
);
// to_owned should be used here because items may not only from frame
if *PPLCORE_RS_DESCRIBE {
    // exporting filter status to
    use flow_message::algo_base::describe::FilterInfo;
    for item_result in frame_result.items.values_mut() {
        let item_id = item_result.item_id;
        let mut filter_info = FilterInfo {
            rule_id: Some(rule.alertor_id as usize),
            event_type: Some(rule.alarm_event.to_owned()),
            node_name: self.node_name.to_owned(),
            ..Default::default()
        };
        let default_vec = vec![];
        let filter_status = intermediate_info
            .item_filter_status
            .get(&item_id)
            .unwrap_or(&default_vec);
        let mut filtered = false;
        for (filter_name, result) in filter_status {
            if !result {
                filter_info.filter_name = Some(filter_name.to_owned());
                filtered = true;
                break;
            }
        }
        if filtered {
            filter_info.message = "Filtered".to_string();
        } else {
            filter_info.message = "Passed".to_string();
        }
```

</details>

开启 `PPLCORE_RS_DESCRIBE` 后，`general_alarm` 会从 `item_filter_status` 里找**第一条 `false`** 记录，写成 `Filtered` 和对应 `filter_name`。

> **⚠️ 重要提醒：** 如果某个过滤器没有调用 `describe_filter`，或者 `item_filter_status` 里**没有记录**（`unwrap_or(&default_vec)` 拿到空列表），循环不会设置 `filtered`，最后可能显示 `Passed`。所以 **`Passed` 不能单独证明所有过滤器都执行过**。要把候选数量、是否开启 describe、以及最终写入位置一起看。

**把同一份记录交给第二个人复查。** 先隐藏最后的结论，只给他“第 42 帧，目标 11，杂物 0.83，轨迹 17，最终事件数 0”。现在试着让他选出原因。他选不出来，因为下面三次试验都能产生相同的表面现象。

| 教学试验 | 唯一改变的条件（其他关卡均假设满足） | 应该先看哪一项证据 |
|---|---|---|
| 甲 | 实际生效门槛为 0.9 | 分数比较里打印的键和值 |
| 乙 | 门槛 0.5，但四格历史为 0111 | 最早位、当前是否存在和轨迹号 |
| 丙 | 门槛和窗口都通过，上次通过后只过 2 秒，冷却 3 秒 | 当前 PTS 和上次通过时间的差 |

如果前一关已经删除目标，后面的关卡可能根本没有这条目标的判定。记录时把“未执行”“执行后失败”“缺少日志无法判断”分成三种状态，别全部填成 false。

**在同一个目标上重放这三次试验。** 固定目标分数 0.83，假定类别、大小、区域和遮罩均通过。只看分数、已走满的四格窗口和三秒冷却。每格代表一次观察，至少两票且首尾都要有候选。这里的时间差按同一冷却记录计算。每次改动都重新推算这一次判断，不会真的向历史追加一帧。

<div class="vision-demo" id="case-trace">
<label>有效门槛 <select id="trace-score"><option>0.90</option><option>0.83</option><option>0.50</option></select></label>
<label>窗口（旧到新） <select id="trace-history"><option>0111</option><option>1001</option><option>1111</option></select></label>
<label>距离上次通过 <select id="trace-elapsed"><option value="2">2 秒</option><option value="3">3 秒</option><option value="4">4 秒</option></select></label>
<output id="trace-report" aria-live="polite">分数不足。窗口和冷却尚未执行。</output>
</div>

1. 先把门槛从 0.90 降到 0.83。相等也通过。画面依然没有事件，但第一个失败原因已经变成最早一格缺席。
2. 把窗口从 0111 改成 1001。票数反而少了一张，为什么能通过？最早和当前都出现了，两票也达标。现在只差冷却时间。
3. 把 2 秒改成 3 秒。三关全部通过，目标可以继续参加组合和去重。再把门槛改回 0.90，观察后两行为什么都显示“未执行”。

如果你只能记住这道题的一点，就记住“改动有效”和“最终报警”可以分开验证。第二次查看日志时，先核实你改的那一关是否按预期改变了结果。

## 5. 留一份排查笔记模板

```text
图名 / 配置路径 / 实际依赖版本 =
流地址 / partial_id / frame_id / pts =
输入类别 / 来源 item_id / 批内下标 =
输出张量名 / 列号 / 矩阵 / 解码结果 =
新 item_id / category / score / track_id =
是否能被当前报警节点看见（filtered_nodes / 动态规则）=
事件 / 规则 ID / 区域 ID / 有效阈值 =
第一个明确返回 false 的过滤器 =
alarm 写入的位置（item / frame）/ 输出协议版本 =
```

## 6. 四个问题，决定你能否独立跟查一张卡

如果你能说明这四件事分别在哪里验证，就已经可以开始独立跟查一张卡了：

1. **框存在吗？** —— 模型是否执行、解码结果、NMS 后是否保留、`frame.items` 里有没有 `item 57`；
2. **进入报警候选了吗？** —— 是否被 `filtered_nodes` 屏蔽、动态规则是否匹配、类别/过滤器第一关；
3. **通过全部规则了吗？** —— 静态筛选、时间窗口、冷却、合并、去重，第一个 false 在哪；
4. **结果送达用户了吗？** —— postprocess 写了什么、输出协议版本、编码、服务传输。

## 7. 自测

1. 父图里 `MainGraphInference` 的 `ty = "video"` 是什么意思？从哪里继续往下看？
2. 第 4 站的 `item_idx = 10` 和第 6 站的 `item 57` 分别代表什么？
3. 一条 0.83 的杂物框在 0.6.50 和 0.6.65 两个版本里，`filtered_nodes` 屏蔽检查有什么差异？
4. 如果 describe 显示 `Passed`，能保证所有过滤器都执行过吗？为什么？

<details><summary>参考答案</summary>

1. 它是一个子图名；向下找名为 `video` 的子图，里面才是具体的卡片分支节点。
2. `item 10` 是 `IMAGE` 目标，代表输入整图；`item 57` 是检测出的 `urban_sundry` 目标，有自己的框。
3. 0.6.50 的 `SyncInference` 只检查 `node_id`；0.6.65 还检查 `embeded_node_id` 与 `server_node_id`，屏蔽判定可能不同。
4. 不能。若过滤器没有写 `describe_filter` 记录，`item_filter_status` 里可能没有该目标的记录，代码取空列表后不会发现 false，于是显示 `Passed`。

</details>
