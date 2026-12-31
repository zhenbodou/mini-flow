# 视频过滤，今天这一帧要记住过去哪些事

先做[四格投票实验](votes.md)，记下 0111 和 1001 的不同结论，再来找控制这一步的代码。

> **🎯 本章目标**  
> 静态关卡都通过后，视频分支还要回答两个**先后不同**的问题：  
> 1. **出现得够久吗？** —— `window_duration_filter`；  
> 2. **上次报过以后，冷却时间够了吗？** —— `cooldown_filter`。  
> 读完这一章你要能手推一个滑动窗口的 1/0 记录，理解为什么"这一帧有目标"还不够，以及冷却时间是从什么时候开始算的。

## 1. 继续跟 F：轨迹 17 在区域 R

F 已经通过了类别、大小、分数、ROI、屏蔽区。现在它有了 `track_id = 17`，位于 ROI R。连续帧里都能见到它，系统仍然可能**暂时不报警**：

```text
问题 1：轨迹 17 在 ROI R 里已经持续够久了吗？
问题 2：同一轨迹/区域上次报过以后，冷却时间到了吗？
```

> **🏭 打个比方：**  
> 持续过滤像"值班保安要确认门口的人站了两秒以上才登记"；  
> 冷却过滤像"登记一次后，三分钟内同一人不再重复登记"。

## 2. `WindowDurationFilter`：滑动窗口投票

### 2.1 真正被反序列化的参数

<details class="source"><summary>读源码 · 真正被反序列化的参数</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/window_duration_filter.rs` 第 75～91 行

```rust,ignore
pub struct WindowDurationFilterParams {
    /// vote 判可报警的比例，默认：0.5
    #[serde(default = "default_05f32")]
    window_percentage: f32,

    /// 默认不设置 duration 时 window 大小
    /// 默认值：0，可以从外部设置默认值
    #[serde(default)]
    default_window_seconds: f32,

    #[serde(default)]
    with_track: bool,
}

fn default_05f32() -> f32 {
    0.5
}
```

</details>

三个参数：

- `window_percentage`：窗口里至少**多大比例**的位置有目标才可能通过，默认 0.5（一半）；
- `default_window_seconds`：当规则的 `duration == 0` 时用的默认窗口时长；
- `with_track`：是否按 `track_id` 分开累计。

> **⚠️ 注意配置字段名：** 视频 `sundry.json` 里写了 `window_nums: 0.0`，但当前 1.7.91 的参数结构里是 `window_percentage`、`default_window_seconds`、`with_track`。**不能由 `window_nums` 推断"所需票数是 0"**；这个版本 `window_percentage` 默认 0.5。

### 2.2 窗口多大、需要几票

<details class="source"><summary>读源码 · duration、video_fps、投票门槛</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/window_duration_filter.rs` 第 226～246 行

```rust,ignore
) {
    let duration = {
        if rule.duration == 0.0 {
            self.params.default_window_seconds
        } else {
            rule.duration
        }
        // fixme
    };

    let (window_size, alarm_count_threshold) = {
        // 只有 video_fps 能取到，进该 filter 的 algo_fps 没办法在解码送进仓之前获取到
        // 因为进该 filter 的 algo_fps = min(skip_node_fps, algo_fps)
        let window_size = duration * get_fps().video_fps;
        let alarm_num = window_size * self.params.window_percentage;
        (window_size as usize, alarm_num as usize)
    };
    if self.window_size_threshold != window_size {
        self.reset();
        self.window_size_threshold = window_size
    }
```

</details>

计算：

```text
duration        = rule.duration（为 0 时用 default_window_seconds）
raw_window      = duration × get_fps().video_fps      （先保留小数）
window_size     = raw_window 转为 usize
vote_threshold  = (raw_window × window_percentage) 转为 usize
```

注意：

- 帧率用的是 `get_fps().video_fps`（视频源帧率），**不是报警节点配置里的 `fps = 0.5`**（那是报警节拍/抽帧配置）；
- 窗口大小变化时会 `reset()` 清空历史。

**例子：** 视频每秒 2 帧（`video_fps = 2`），`duration = 2` 秒：

```text
window_size = 2 × 2 = 4 个位置
vote_threshold = 4 × 0.5 = 2 票
```

拿一个特意带小数的例子。假设持续 1.2 秒、视频每秒 4 帧、比例为 0.7。先算 1.2 × 4 = 4.8，再算 4.8 × 0.7 = 3.36。源码在最后才分别转为整数，于是窗口长度为 4、所需票数为 3。如果先把 4.8 截成 4，再乘 0.7 就会错误地得到 2 票。这里对正数取整数部分，不做四舍五入。

当新规则算出的窗口长度改变，源码会先调用 reset。排查“改了持续时间后为什么突然不报”，可以先比较调整前后的窗口长度，再看新窗口攒了多少历史。

### 2.3 滑动窗口怎么记：一个位图

<details class="source"><summary>读源码 · 用帧号差推进窗口</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/window_duration_filter.rs` 第 120～178 行

```rust,ignore
    has_item: bool,
) {
    let track_id_bit_window = self
        .bit_window_map
        .entry(roi)
        .or_default()
        .entry(event_type.to_string())
        .or_default();
    let (prev_frame_id, current_window_size, bit_window) = track_id_bit_window
        .entry(track_id.to_string())
        .or_insert((Default::default(), 0, Zero::zero()));
    let diff_count = match prev_frame_id {
        // frame_id < prev_frame_id 是因为帧号又开始从 0 算
        // 只能放弃 [prev_frame_id, max_frame_id] 这段统计
        // 只计算 [0, frame_id] 这段
        Some(prev_frame_id) => frame_id.checked_sub(*prev_frame_id).unwrap_or(frame_id),
        None => 1,
    };

    if diff_count == 0 {
        return;
    }

    prev_frame_id.replace(frame_id);

    *current_window_size += diff_count;
    // 高位是最新的 tag，低位是旧的，无脑右移更新缓存即可
    *bit_window >>= diff_count;

    if has_item {
        // 算高位需要加多少 1
        let mut curr_val: BigUint = One::one();
        if diff_count >= self.window_size_threshold {
            curr_val <<= self.window_size_threshold;
            curr_val -= &One::one();
        } else {
            curr_val <<= diff_count;
            curr_val -= &One::one();
            curr_val <<= self.window_size_threshold - diff_count;
        }
        *bit_window |= curr_val;
    }
}
fn count_alerts(&self, roi: &Roi, event_type: &str, track_id: &str) -> (usize, usize, bool) {
    let track_id_bit_window = &self.bit_window_map[roi][event_type];
    let (_, current_window_size, bit_window) = track_id_bit_window.get(track_id).unwrap();

    let last_alarm = match self.window_size_threshold > 0 {
        true => bit_window & BigUint::one() == BigUint::one(),
        false => true,
    };

    // 返回 window_size、window 内报了警的次数、window 内最旧那次报没报警
    (
        *current_window_size,
        bit_window.count_ones() as usize,
        last_alarm,
    )
}
```

</details>

这份实现为每个 `(ROI, 事件, track_id)` 维护一个 `BigUint` 位图：

- **位图里每一位代表一个处理位置**（一帧/PTS 步长）是否有目标；
- 每次新帧到来，先右移 `diff_count` 位（把旧历史往低位推，腾出高位给最新位置）；
- 如果当前有候选（`has_item`），就把高 `diff_count` 位置为 1；
- `count_ones()` 数窗口里一共有多少个 1；
- `bit_window & 1` 检查**最低位**——也就是**窗口里最旧的那一格**。

> **💡 关键细节：** 注释写"高位是最新的 tag，低位是旧的"。当窗口满 4 位时：低到高依次是"最旧 → 最新"，所以 `last_alarm` 虽然变量名叫"last"，实际检查的是**窗口最旧的那一格**。别被变量名误导。

`diff_count` 处理跳帧：

- 正常 `frame_id` 递增 1 → `diff_count = 1`（右移 1 位，新位置 1 位）；
- 跳帧（比如 `frame_id` 从 4 直接到 7）→ `diff_count = 3`，右移 3 位；若当前有目标，会把新进入的 3 位都置 1；
- `diff_count == 0`（同一帧重复调用）→ 直接返回，不重复计票；
- `frame_id` 重新从 0 开始（`frame_id < prev_frame_id`）→ `checked_sub` 失败，用 `frame_id` 作为 diff，放弃中间那段统计。

### 2.4 最终判定

<details class="source"><summary>读源码 · 按轨迹判断能否留下</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/window_duration_filter.rs` 第 280～297 行

```rust,ignore
        let has_item = current_boxes_mapping.contains_key(track_id);
        self.window_set(roi.to_owned(), frame_id, &event_type, track_id, has_item);
        let (window_size, alarm_count, last_alarm) =
            self.count_alerts(&roi, &event_type, track_id);
        let status = has_item
            && window_size >= self.window_size_threshold
            && alarm_count >= alarm_count_threshold
            && last_alarm;

        debug!("track_id: {track_id}, status: {status}, duration window size: {window_size}, duration window_size threshold: {:?}, alarm voting count: {alarm_count}, alarm voting threshold: {alarm_count_threshold}, last_alarm: {last_alarm}",
        self.window_size_threshold
        );
        if status {
            let track_items = current_boxes_mapping.remove(track_id).unwrap();
            keep_items.extend(track_items);
        }
```

</details>

一个轨迹**通过持续过滤**要同时满足四个条件：

```text
1. has_item        ：这一帧当前还有目标
2. window_size     ：已积累的窗口长度 ≥ 设定的窗口大小
3. alarm_count     ：窗口里为 1 的票数 ≥ 投票门槛
4. last_alarm      ：窗口最旧的那一格也是 1
```

### 2.5 手推 6 帧（video_fps=2，duration=2 秒，窗口 4，门槛 2 票）

下面用左侧表示**最旧**位置、右侧表示**最新**位置，1 表示该位置轨迹有候选：

| 当前帧 | 窗口（旧 → 新） | 满 4 位吗 | 票数 | 最旧位 | 当前有候选 | 通过吗 |
|---:|---|---|---:|---:|---|---|---|
| 1 | 1 | 否 | 1 | — | 有 | 否 |
| 2 | 10 | 否 | 1 | — | 无 | 否 |
| 3 | 101 | 否 | 2 | — | 有 | 否 |
| 4 | 1011 | 是 | 3 | 1 | 有 | 是 |
| 5 | 0111 | 是 | 3 | 0 | 有 | **否** |
| 6 | 1111 | 是 | 4 | 1 | 有 | 是 |

**第 5 帧是最容易算错的一步：**

- 第 5 帧有目标（`has_item=true`）；
- 窗口满了（4 ≥ 4）；
- 票数 3 ≥ 2；
- **但是窗口最旧位是 0**（第 1 帧那一格已经滑出去，第 2 帧没有目标）→ `last_alarm = false` → 不通过。

第 6 帧：票数 4、最旧位 1、窗口满、当前有目标 → 通过持续条件。**能不能最终报警，还要看下一关冷却。**

## 3. `CooldownFilter`：冷却时间表

### 3.1 先确定按什么粒度冷却

<details class="source"><summary>读源码 · 输出类型、时间戳与冷却检查</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/cooldown_filter.rs` 第 65～109 行

```rust,ignore
let with_track = match &internal_info.current_output_type {
    Some(typ) => match typ {
        AlarmOutputType::Frame => false,
        AlarmOutputType::Item => true,
    },
    None => false,
};
// 离岗 cooldown 不能跳过
if item_results.is_empty() && with_track {
    return;
}
let fps = get_fps().video_fps;
let roi = internal_info.current_roi.to_owned().unwrap();
let roi_id = roi.id();
let frame_id = internal_info.frame_id.unwrap() as isize;
let event_type = internal_info.get_event_type();
let pts = internal_info
    .pts
    .unwrap_or((1000.0 / fps) as usize * frame_id as usize) as isize;

let track_pts_map = self
    .cooldown_dict
    .entry(roi)
    .or_default()
    .entry(event_type)
    .or_default();

let cooldown_status_calc = |last_active_pts: &mut isize| {
    debug!("last_active_pts: {:?}, pts: {:?}, frame_id: {:?}, (rule.cooldown_duration: {:?} * fps: {}) ", last_active_pts, pts, frame_id, rule.cooldown_duration, fps);
    if (*last_active_pts == -1)
        || (pts - *last_active_pts >= (rule.cooldown_duration * 1000.) as isize)
    {
        *last_active_pts = pts;
        debug!("passed cooldown filter and last_active_pts updated to {:?}", last_active_pts);
        true
    } else {
        false
    }
};

// 目标报警的 cooldown 只需要确认流里有没有 item 就知道该不该报警
if with_track {
```

</details>

要点：

1. **`with_track` 由输出类型决定**：`AlarmOutputType::Item` → 按轨迹冷却（true）；`Frame` → 按帧/ROI 冷却（false）。如果配置了 `with_track` 参数，这里最终用的是 `current_output_type` 推导出的值。
2. 如果 `item_results` 为空且按轨迹处理（`with_track=true`），直接返回——没有目标可冷却。
3. `fps = get_fps().video_fps`。
4. **时间戳 `pts`**：优先用 `internal_info.pts`；没有时用 `(1000 / fps) × frame_id` 估算毫秒值。需要报警 preprocess 里的 `set_pts` 和 `set_frame_id` 把值准备好。
5. 冷却状态按 `(roi, event_type, track_id)` 存 `last_active_pts`（上一次通过的时间）；用 `-1` 表示尚未通过过。
6. **判断公式**：
   - 上次是 `-1`（第一次）→ 通过，并把 `last_active_pts = pts`；
   - 或者 `pts - last_active_pts >= cooldown_duration × 1000`（毫秒）→ 通过，并更新 `last_active_pts`；
   - 否则 → 拦截（不更新）。

### 3.2 按轨迹冷却的循环

<details class="source"><summary>读源码 · 每条轨迹的上次通过时间</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/with_status/cooldown_filter.rs` 第 110～135 行

```rust,ignore
    if !internal_info.finished_track_ids.is_empty() {
        debug!(
            "removing finished track_ids {:?}",
            internal_info.finished_track_ids
        );
    }
    item_results.retain(|item| {
        let track_id = item.get_alarm_track_id(true);
        if internal_info.finished_track_ids.contains(&track_id) {
            debug!("filtered by finished_track_id {:?}", track_id);
            return false;
        }
        debug!("executing cooldown for track_id {:?}", track_id);
        let last_active_pts = track_pts_map.entry(track_id).or_insert(-1);
        let status = { cooldown_status_calc(last_active_pts) };

        if *PPLCORE_RS_DESCRIBE {
            describe_filter(self.name.to_owned(), item.item_id, status, internal_info);
        }

        status
    });
} else {
    debug!("executing cooldown for track_id -1");
    let last_active_pts = track_pts_map.entry("-1".to_string()).or_insert(-1);
    // 帧报警的 cooldown 需要通过 item 个数 + alarm_flag 来确认该不该报警
```

</details>

- 对每个候选取 `track_id`（`item.get_alarm_track_id(true)`）；
- 如果 `track_id` 在 `finished_track_ids`（这条轨迹已经结束）→ 删除；
- 否则取这条轨迹的 `last_active_pts` 算冷却状态；开着 describe 时记录。
- 不使用轨迹时（`else` 分支），用固定的 `"-1"` 作为键，还要结合 item 个数 + `alarm_flag` 判断帧报警。

### 3.3 手推冷却表（冷却 3 秒）

假设同一轨迹、同一 ROI、同一事件，且前面的过滤器都已放行：

| pts（毫秒） | 与上次通过相差 | 结果 | 保存的上次通过时间 |
|---:|---:|---|---:|
| 10000 | 尚未通过（-1） | **通过** | 10000 |
| 12000 | 2000 < 3000 | 拦截 | 10000 |
| 13000 | 3000 ≥ 3000 | **通过**（恰好达到下限） | 13000 |
| 13100 | 100 < 3000 | 拦截 | 13000 |

### 3.4 两个容易忽略的行为

1. **通过冷却后，`last_active_pts` 立刻被更新**——即使后面的业务过滤器（合并/去重等）又拒绝了本次候选。所以"刚才明明没有最终报警，为什么又进入冷却了"，要对照过滤器顺序：**冷却在前，业务过滤在后**。
2. 过滤器的**位置本身就是业务逻辑**。如果把冷却放到某个自定义过滤器后面，它的计时点就变了。

## 4. 图片卡没有这条时间链

图片分支（`wo_track=True`，没有跟踪节点）一般不包含这些带轨迹状态的过滤器（或配置不同）。**拿图片调用反复试验 `duration`，无法验证视频的轨迹和窗口状态**——因为没有 `track_id` 的跨帧连续性，窗口也不会像视频那样按帧推进。

## 5. 自测

1. 视频 2 fps、`duration=2` 秒，`window_size` 和票数门槛（默认百分比）分别是多少？
2. 窗口 `0111`（左旧右新）、当前帧有候选、窗口满、3 票，为什么第 5 帧不通过？它卡在哪个条件？
3. 冷却 3 秒：`pts` 10000 通过后，12000 和 13000 分别怎样？如果 13000 通过了、13100 再来呢？
4. 为什么"冷却通过后被后续业务过滤器拒绝，也可能已经消耗了冷却"？

<details><summary>参考答案</summary>

1. `window_size = 2 × 2 = 4`；`window_percentage` 默认 0.5 → 门槛 `4 × 0.5 = 2` 票。
2. 卡在 `last_alarm`：窗口最旧位是 0（第 2 帧没有目标），虽然票数 3≥2、窗口满、当前有目标，但最旧位不是 1 → 不通过。
3. 12000：差 2000 < 3000 → 拦截，上次仍 10000；13000：差 3000 ≥ 3000 → 通过，上次更新为 13000；13100：差 100 < 3000 → 拦截。
4. 因为 `cooldown_filter` 在通过时就把 `last_active_pts = pts` 写入了；后续过滤器（如合并/去重）再删除候选并不会回滚这个时间。

</details>
