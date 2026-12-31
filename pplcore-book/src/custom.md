# 从零读懂一个自定义过滤器

> **🎯 本章目标**  
> 这是第一次动手写代码。用一个简单、可手算的需求，从零写出一个 `FilterBase` 并接进报警配置。读完你要能：  
> 1. 把一句业务需求翻译成一个布尔判断；  
> 2. 写出最小的 `FilterBase` 实现并正确注册；  
> 3. 知道还差哪些"接线步骤"才能让它在真实图里跑起来；  
> 4. 理解 `describe` 为什么要写在 `retain` 之前，以及过滤器顺序为什么也是业务逻辑。

## 1. 先给一个练习需求

**只保留底边中点落在画面下半部分的杂物框。**

真实项目如果可以用限定 ROI 表达同样的业务意图，优先复用已有逻辑。这里为了学习 `FilterBase`，刻意用一个简单、能心算的条件，不会改动现有算法仓。

### 先写业务判断，再接框架

假设使用帧的实际高度 `H`，画面坐标系向下为 y 正方向。

- 矩形框是 `(x1, y1, x2, y2)`；
- 底边中点的 y 坐标就是 `y2`（底边在 y2，中点的 y 也是 y2，x 坐标是 `(x1+x2)/2`，但本条件只看 y）；
- "落在画面下半部分"就是底边中点在画面中线及以下：

```text
y2 ≥ H / 2     等价于     2 × y2 ≥ H
```

**边界检查**：H = 1080：

- y2 = 539 → `2×539 = 1078 < 1080` → 不过；
- y2 = 540 → `2×540 = 1080 ≥ 1080` → 通过；
- y2 = 541 → `1082 ≥ 1080` → 通过。

> **⚠️ 单位陷阱：** 如果你拿 `normed_rect.y2`（0～1 的比例）和像素数 `540` 比较，单位就混了。要么都用 `rect`（像素），要么都换算到同一套坐标。这里的实现用 `rect.y2` 和 `frame_shape` 的高度比较。

还要提前约定**缺失数据的行为**：下面的教学实现遇到没有帧尺寸或高度非正时**保留候选**，并通过 describe 把这个选择反映出来。实际业务可以按需求改成"丢弃"。

## 2. 先核对本版本接口

<details class="source"><summary>读源码 · 先核对本版本接口</summary>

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

<details class="source"><summary>读源码 · 注册、查找和描述</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 42～78 行

```rust,ignore
#[macro_export]
macro_rules! register_filter_v2 {
    ($name: expr, $cls: ty) => {
        inventory::submit! {
            $crate::general_alarm_v2::v2::filters::FilterItem(
                $name,
                |options| Box::new(<$cls>::new($name.to_string(), options))
            )
        }
    };
}

pub fn make_filter(filter_type: &str, filter_config_value: Value) -> DynFilterProcess {
    for item in inventory::iter::<FilterItem> {
        if item.0 == filter_type {
            return (item.1)(filter_config_value);
        }
    }
    panic!("[{filter_type}] not in registry, please check param.json against your registry!");
}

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

要抓住的三点：

1. `new(name, params)`：**构造时调用一次**，可以解析静态参数、初始化状态；
2. `run(...)`：每处理一帧、每条规则调用一次，接收到 `item_results: &mut Vec<&mut Dr<ItemResult>>`，**原地保留/删除/修改**；
3. `register_filter_v2!("完整名字", 结构体)`：把名字和构造函数登记到 `inventory`；报警 JSON 的 `process_name` 必须和这个名字逐字一致。

## 3. 一个完整的教学骨架

放置位置示例为业务仓的 `src/filters/lower_half.rs`。以下代码用于对照接口，**未加入或编译进现有仓**。

```rust,ignore
use pplcore_rs::general_alarm_v2::v2::{
    alarm_info::AlarmIntermediateInfo,
    filters::{describe_filter, FilterBase, ItemList, RelatedItems},
};
use pplcore_rs::prelude::AlarmRule;
use serde_json::Value;

pub struct LowerHalf {
    name: String,
}

impl FilterBase for LowerHalf {
    fn new(name: String, _params: Value) -> Self {
        Self { name }
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn run(
        &mut self,
        items: &mut ItemList<'_>,
        _rule: &AlarmRule,
        info: &mut AlarmIntermediateInfo,
        _related: &mut RelatedItems,
    ) {
        let height = info.frame_shape.as_ref().map(|shape| shape.1 as f32);
        items.retain(|item| {
            let passed = match height {
                Some(h) if h > 0.0 => 2.0 * item.rect.y2 >= h,
                _ => true,
            };
            if *pplcore_rs::PPLCORE_RS_DESCRIBE {
                describe_filter(self.name.clone(), item.item_id, passed, info);
            }
            passed
        });
    }
}

pplcore_rs::register_filter_v2!("[learn]lower_half", LowerHalf);
```

### 逐句读

- **`pub struct LowerHalf { name: String }`**：目前只有名字；如果要可调参数（比如"下半部分比例"），会加一个 `params` 字段并在 `new` 里 `serde_json::from_value` 解析。
- **`fn name(&self) -> &str`**：返回名字（describe/日志用）。
- **`run` 的 `info`**：从中读 `frame_shape`——它是 `(宽, 高)`，这里用 `shape.1` 当高度。`frame_shape` 是由报警 preprocess 的 `set_frame_id` 步骤从 `original_image` 的宽高写进中间信息的（见下一节）。
- **`let height = ...`**：`Option<f32>`。有帧尺寸就是 `Some(h)`，没有就是 `None`。
- **`items.retain(|item| { ... })`**：对每个候选调用闭包：
  1. 算 `passed`：有高度且 `h > 0` 时判断 `2 * item.rect.y2 >= h`；否则按约定保留（`true`）；
  2. 如果开了 `PPLCORE_RS_DESCRIBE`，**先记录**这个候选通过还是被拒；
  3. 返回 `passed`：false 就把这个引用从候选列表里删掉。
- **没有清空 `frame.items`，也没有自己调用下一个过滤器**——外面的 `for` 循环会把剩下的引用交给下一位。

> **💡 为什么 describe 要放在 retain 里面、返回之前？**  
> 因为 `retain` 一旦返回 false，这个候选就被移出列表了。如果你先删、事后只遍历幸存者，排障时**永远看不到谁被拒了**。先记录，再决定去留，才能把"哪一关拒了谁"完整写进 `item_filter_status`。

**把 retain 当成一张逐行填写的表。** A 版本的 `src/general_alarm_v2/v2/alarm_info.rs` 里用 `Some((image.width, image.height))` 设置 frame_shape。圆括号里的两个值按顺序编号 0、1，故 shape.1 取的是高度。不要把这个顺序照搬到 NHWC 的形状数组上。

| frame_shape | y2 | 匹配到哪个分支 | passed 及效果 |
|---|---:|---|---|
| (1920,1080) | 539 | 有有效高度，1078 小于 1080 | false，移出名单 |
| (1920,1080) | 540 | 有有效高度，1080 等于 1080 | true，留下 |
| (1920,0) | 1 | 高度无效，进入兜底分支 | true，按示例约定放行 |
| 缺失 | 1 | 没有高度，也进入兜底分支 | true，按示例约定放行 |

如果调试记录只有 passed，后面三行看起来一样。正式项目要区分“满足位置条件”和“缺数据暂时放行”，还需记录高度有没有取到以及实际走了哪个分支。这个示例也没判断类别，只有把它接在合适的事件和类别筛选之后，才能把范围限制到杂物。

## 4. 把文件接进去还差什么

只写一个 `.rs` 文件是不会生效的。还差四步：

### 第 1 步：声明模块，让 Rust 编译这个文件

在业务仓 `src/filters/mod.rs` 里加：

```rust,ignore
pub mod lower_half;
```

**不加这一行，文件不会被编译，`inventory` 里就没有 `[learn]lower_half` 的登记项**，运行时 `make_filter` 会 panic：`[[learn]lower_half] not in registry`。

同时确认：

- 业务仓 `src/lib.rs` 里 `pub mod filters;` 可达；
- `export()` 正常初始化并链接公共库；
- `Cargo.toml` 里 `pplcore-rs` 依赖可用（与业务仓其他过滤器一致）。

### 第 2 步：在报警 JSON 里引用

在对应图**实际加载**的报警 JSON（`configs/.../{video,image}/<事件>.json`）里，把下面这个对象作为一个元素放进 `filters` 数组：

```json
{
  "process_name": "[learn]lower_half",
  "params": {}
}
```

- 注册名和 `process_name` 必须逐字一致（包括 `[learn]` 前缀）；
- 位置决定执行顺序：放在 `rect_size_filter` 后面、`roi_filter` 前面/后面都可以，但要清楚语义。

**放哪里的例子：**

- 如果希望"不合格位置不消耗冷却时间"，就放在 `cooldown` **之前**；
- 如果希望检查的是合并后的大框，就放在 `[megcity]combination_filter` **之后**（语义完全不同）；
- 如果希望检查的是冷却后剩下的候选，就放在 `cooldown` **之后**。

### 第 3 步：确认 `frame_shape` 已经准备好

在 `pplcore-rs` 1.7.91 的 `alarm_info.rs` 中，`set_frame_id` 除了设置 `frame_id`，还会从 `original_image` 写入 `frame_shape`。所以：

- 静态配置 `preprocess[]` 里要启用 `set_frame_id`（杂物卡的 JSON 已启用）；
- 在过滤器入口确认本版本报警流程确实设置了 `frame_shape`，**且第二项代表高度**；
- 分别测试：缺字段（没有 `frame_shape`）、高度为 0/负数、以及边界值（`y2=539/540/541`）——图像和视频分支都测。

### 第 4 步：如果未来要做成可调参数

假设把"下半部分"改成可调比例（比如只保留下方 30%）。算法专属的新参数通常走：

```text
业务 schema（extendParams.custom）→ defaults.json → 平台下发动态规则
→ AlarmRule.extra_rule 对应结构 → 过滤器 run 里读
```

已有的通用阈值继续走标准的 `threshold` 位置。**先查这个版本的动态解析过程**，不能只改一个 JSON 文件就假定参数已经到达 `run`。

## 5. 写单元测试

每个过滤器都应该带纯逻辑测试，不依赖设备/模型。基本思路：

```rust,ignore
#[cfg(test)]
mod tests {
    use super::*;
    // 1. 构造一个最小的 AlarmRule（设置 frame_width/height 等）
    // 2. 构造若干 ItemResult（设置 item_id、rect.y2）
    // 3. 准备 AlarmIntermediateInfo（写入 frame_shape = Some((W, H))）
    // 4. 直接调用 filter.run(&mut items, &rule, &mut info, &mut RelatedItems::default())
    // 5. 断言剩余候选：539 被删、540 保留、541 保留；
    //    没有 frame_shape 时按约定保留
}
```

同时测试边界：

- 正好在线上的 `y2 = H/2`；
- 略低于线；
- `frame_shape` 为 `None`；
- `height <= 0`。

跑 `cargo test` 验证。

## 6. 一个值得体会的练习

把 `LowerHalf` 放到 `cooldown_filter` **之后**：

- 目标第一次处于不合格位置（底边在画面上半部分）→ 被 `LowerHalf` 删掉，没有最终报警；
- 但同时 `cooldown_filter` 在它前面已经通过并**更新了 `last_active_pts`**；
- 下一秒目标移动到合格位置 → `cooldown_filter` 可能因为还没到冷却时间把它拦掉。

**说明：过滤器的位置本身也是业务逻辑。** 同一个过滤器放前放后，结果不一样。

## 7. 自测

1. "底边中点落在画面下半部分"为什么用 `2 × y2 >= H` 判断而不是比较 `normed_rect`？
2. 写好了 `lower_half.rs` 和 `register_filter_v2!`，为什么运行时还报 not in registry？至少说出两个原因。
3. `describe_filter` 为什么必须在 `retain` 删除候选**之前**调用？
4. 教学代码在 `frame_shape` 缺失或高度非正时选择"保留"，如果业务要求"丢弃"应该怎么改？这属于哪一类决策（框架还是业务）？

<details><summary>参考答案</summary>

1. `rect.y2` 是像素坐标，和 `frame_shape` 的高度同单位；`normed_rect.y2` 是 0～1 的比例，和像素高度 540 比较会单位混用。
2. 例如：文件没在 `src/filters/mod.rs` 里 `pub mod`，所以没编译和提交 `inventory`；注册名和 JSON `process_name` 不一致（缺少/写错 `[learn]` 前缀）；业务库没被链接进插件。
3. 因为 `retain` 返回 false 会把候选引用从列表移除，之后循环就看不到它了；先记录才能让 describe 保留"被拒"的信息。
4. 把 `_ => true` 改成 `_ => false` 并在 describe 里记录原因；行为选择（保留/丢弃）是业务决策，框架只提供机制。

</details>
