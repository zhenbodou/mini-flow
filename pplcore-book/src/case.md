# 综合走读：带一帧杂物视频走完十二站

把前面几个章节合起来读。现在你拿到一个问题：「日志里已经有一个 0.83 的杂物框，为什么界面没报警？」目标是确定一条记录在哪里失去报警资格。下表的图节点和过滤器顺序来自城管仓 T4 生成图，帧号、位置、分数和规则用于推演。

## 先画清父图和子图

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


这里可以直接用图教程第 8.12 节的读法。名叫 MainGraphInference 的节点，其 ty 是 video。再向下找名为 video 的图，才会看到具体卡片。父图入口接到 converter:frame，converter 的 out 接到 main_graph_preprocess:inp。父图的输出来自 MainGraphInference:out。

```text
city_video_all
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

图中的其他共享分支和服务输出省略。别将这张局部图当成整个服务的完整接线。

## 第 1 到第 6 站，框是从哪里来的

| 站 | 动作 | 纸上新增的记录 |
|---:|---|---|
| 1 | 输入视频帧 | frame_id=42，pts=1680，原图 1920×1080 |
| 2 | 主图预处理 | 假设创建了 item 10，类别 IMAGE，范围为整图 |
| 3 | 卡片分支和推理入口 | 当前信封未跳过、IMAGE 可见，进入组批 |
| 4 | 制作输入 | BGR、1280×768、KeepRatio，记录矩阵与来源 10 |
| 5 | 解码 | 假设两类分数为 0.12、0.83，胜者为第二类 urban_sundry |
| 6 | 还原并去重 | 假设模型框为 (200,200,400,400)，原图框为 (300,300,600,600)，保留为 item 57 |

第 6 站的 57 与第 2 站的 10 是不同记录。10 描述输入整图，57 才描述检出物。若日志只看到 IMAGE，先检查是否调用了模型、是否正确读了第二列和是否在 NMS 保留。

## 第 7 到第 9 站，报警入口看得见这个框吗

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


7. **重排**。如果比当前序号更小的信还没到，后面的框可能已经推完，跟踪节点仍未收到。裸名注册见 flow-rs 0.8.42 的实现，它和标准库带前缀的节点分别存在。
8. **跟踪**。假设 item 57 被分到 track 17。若本次轨迹被跟踪逻辑筛掉，0.6.50 的代码会把相关节点地址写入 item.filtered_nodes。图里 sundry_track 的 related_nodes 包含 MainGraphInference::sundry_alert。
9. **报警入口**。AlarmV2 要能找到匹配事件的动态规则。general_alarm 收集候选时还要看该项是否屏蔽了当前节点。若命中屏蔽，item 57 仍在 frame.items 里，却没有进入这次报警的候选列表。

对照一个实际版本差异。0.6.50 的同步推理输入筛选这里检查 node_id；本书主讲的 0.6.65 还检查 embeded_node_id 与 server_node_id。用另一个版本的断点推断屏蔽行为会有偏差。谁写入了地址、谁检查了地址、两边用的字符串是否完全一致，都要一起看。

## 第 10 到第 12 站，为什么今天不报，下一次才报

10. **静态筛选**。假设本轮规则有效门槛为 0.5，目标面积 90,000 像素²，大小已通过，区域在多边形内且未被屏蔽。0.83 的这条候选继续留在列表里。
11. **视频历史**。假设这是轨迹 17 第一次出现，规则需要持续两秒，窗口显然没满。本次到这里就可能被拦截。将来窗口通过了，还要判断冷却期、框合并以及重复事件。
12. **写结果**。若各关都通过，默认后处理根据输出类型和接口版本组织报警。选 item 且走 V2 分支时，会看到 ruleId、areaIds、eventType、targets 等字段写入目标报警记录。若这里能找到输出而界面仍无结果，下一步要继续查输出适配和服务传递。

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


## 给自己留一份排查笔记

```text
图名 / 配置路径 / 实际依赖版本 =
流地址 / partial_id / frame_id / pts =
输入类别 / 来源 item_id / 批内下标 =
输出张量名 / 列号 / 矩阵 / 解码结果 =
新 item_id / category / score / track_id =
是否能被当前报警节点看见 =
事件 / 规则 ID / 区域 ID / 有效阈值 =
第一个明确返回 false 的过滤器 =
alarm 写入的位置 / 输出协议版本 =
```

开启 describe 后，这份 general_alarm 会从状态列表中寻找首个失败记录。注意没有记录时可能走默认空列表，最后显示 Passed。因此 Passed 不能单独证明所有过滤器都执行过。需要把候选数量、是否记录 describe 和最终写入位置一起看。

如果你能说明「框存在」「进入报警候选」「通过全部规则」「结果送达用户」四件事分别在哪里验证，就已经可以开始独立跟查一张卡了。

