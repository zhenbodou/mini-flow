# 视频过滤，今天这一帧要记住过去哪些事

这一章继续跟 F。它的 track_id 为 17，当前 ROI 为 R。连续帧里都能见到它，系统仍然可能暂时不报警，因为要回答两个先后不同的问题：出现得够久吗？上次报过以后，冷却时间够了吗？

## WindowDurationFilter 的四个条件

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
    }
} else {
```

</details>


这份实现按区域、事件和轨迹维护窗口。with_track=true 时不同 track 分开累计。duration 取自规则，等于 0 时尝试 default_window_seconds。窗口大小按 duration × get_fps().video_fps 计算，再乘 window_percentage 得到投票数量门槛并转换成整数。窗口大小变化时会 reset。

**这里要读实现，不要只看注释。** 视频 JSON 中有 window_nums=0.0，而当前依赖的参数结构里列出的是 window_percentage、default_window_seconds 和 with_track。不能由 window_nums 推断所需票数是零。这个版本 window_percentage 默认 0.5。也不能直接拿 alarm 节点的 fps=0.5 代替 get_fps().video_fps。

假设教学视频每秒 2 帧，duration=2 秒，窗口 4 个位置，至少 2 票。下面用左侧表示最旧位置，右侧表示最新位置，假定帧号连续。1 表示该轨迹本轮有候选。

| 当前帧 | 窗口（旧 → 新） | 满 4 位吗 | 票数 | 最旧位 | 当前有候选 | 通过吗 |
|---:|---|---|---:|---:|---|---|
| 1 | 1 | 否 | 1 | — | 有 | 否 |
| 2 | 10 | 否 | 1 | — | 无 | 否 |
| 3 | 101 | 否 | 2 | — | 有 | 否 |
| 4 | 1011 | 是 | 3 | 1 | 有 | 是 |
| 5 | 0111 | 是 | 3 | 0 | 有 | 否 |
| 6 | 1111 | 是 | 4 | 1 | 有 | 是 |

第 5 帧是最容易算错的一步。这里除了票数和窗口长度，还要求 has_item 以及 last_alarm。变量名 last_alarm 看起来像最新一票，实际上 count_alerts 检查最低位，结合右移逻辑，它对应窗口中最旧的位置。第 6 帧通过持续条件，能不能最终报警还要看下一关。

有跳帧时，代码按 frame_id 与上次帧号的差移动窗口。差为零会提前返回；差大于一时，若当前有目标，代码会给新进入的多位填 1。这个实现不能简单当作「每收到一个回调就追加一票」。若 frame_id 重新从零开始，还要看 checked_sub 的回退分支。

## CooldownFilter 的时间表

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
    debug!("last_active_pts: {last_active_pts}, pts: {pts}, frame_id: {frame_id}, (rule.cooldown_duration: {:?} * fps: {fps}) ", rule.cooldown_duration);
    if (*last_active_pts == -1)
        || (pts - *last_active_pts >= (rule.cooldown_duration * 1000.) as isize)
    {
        *last_active_pts = pts;
        debug!(
            "passed cooldown filter and last_active_pts updated to {:?}",
            last_active_pts
        );
        true
    } else {
        false
    }
};

// 目标报警的 cooldown 只需要确认流里有没有 item 就知道该不该报警
if with_track {
```

</details>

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


这份公共实现从 current_output_type 决定是否按轨迹处理。Item 为真，Frame 为假。它优先取 pts，缺少时按视频帧率和 frame_id 估计毫秒值。假设冷却 3 秒，都是同一轨迹、同一区域、同一事件且前面的过滤器已经放行。

| pts | 与上次通过相差 | 结果 | 保存的上次通过时间 |
|---:|---:|---|---:|
| 10000 | 尚未通过 | 通过 | 10000 |
| 12000 | 2000 ms | 拦截 | 10000 |
| 13000 | 3000 ms | 通过，恰好达到下限 | 13000 |
| 13100 | 100 ms | 拦截 | 13000 |

注意最后通过时间由这道过滤器更新，后面的业务过滤器还可能拒绝本次候选。排查「刚才明明没看到最终报警，为何又冷却了」，需要对照每一道过滤器的执行顺序。

图片卡没有这条时间链。拿图片调用反复试验 duration，无法验证视频的轨迹与窗口状态。
