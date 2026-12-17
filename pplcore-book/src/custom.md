# 从零读懂一个自定义过滤器

先给出一个练习需求。只保留底边中点落在画面下半部分的杂物框。真实项目若能用限定 ROI 表达同一业务意图，优先复用已有逻辑。这里为学习 FilterBase，刻意用一个简单、可手算的条件。不会改动现有算法仓。

## 先写业务判断，再接框架

假设使用帧实际高度 H，向下为 y 正方向。底边中点的 y 坐标等于 y2。因此 `2 × y2 >= H` 就能判断。H=1080 时，y2=539 不过，540 恰好通过，541 通过。若拿 normed_rect.y2 和 540 比较，单位就混了。

还要提前约定缺失数据的行为。下面的教学实现遇到无帧尺寸或非正高度时保留候选，并让 describe 反映这个选择。实际业务可按需求改变。只使用 y2，所以左右位置不影响判断。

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

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 42～71 行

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


## 一个完整的教学骨架

放置位置示例为业务仓的 `src/filters/lower_half.rs`。以下代码用于对照接口，未加入或编译进现有仓。构造函数接静态参数，run 接动态规则。本练习没有新阈值，不改现有 schema。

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

逐句读 retain。闭包每次看一个候选，先算 passed，再记录这个候选的真假，最后返回布尔值。若先把失败者删除、事后只遍历幸存者，排障时永远看不到谁被拒了。这里没有清空 frame.items，也没有自己调用下一个过滤器。外面的循环会把剩下的引用交给下一位。

## 把文件接进去还差什么

1. 在业务仓 src/filters/mod.rs 声明 `pub mod lower_half;`，让 Rust 编译该文件。注册宏里用了 inventory，业务 crate 也需要对应依赖可见。先对照同仓已工作的过滤器。
2. 从 src/lib.rs 确认业务模块可达并初始化公共库。库的 export、模块的编译和 inventory 注册各自解决不同问题。
3. 在对应图实际引用的报警 JSON 中，把下面的对象当作 filters 数组里的一个元素。若希望无效位置不消耗冷却时间，就放在 cooldown 之前。若希望检查合并后的大框，那就是另一种语义，必须重新讨论顺序。
4. 在 1.7.91 的 alarm_info.rs 第 136～140 行，set_frame_id 还会从 original_image 写入 frame_shape。确认静态 preprocess 启用了这一项，再在过滤器入口确认 frame_shape 已由本版本报警流程设置，并且其第二项代表高度。在图像和视频分别测试缺字段、零高度和临界值。只看 JSON 语法正确无法证明注册成功。

```json
{
  "process_name": "[learn]lower_half",
  "params": {}
}
```

若未来把下半部分改成可调比例，先定义输入范围和默认值。算法专属新参数通常通过业务 schema 和默认配置的 extendParams.custom 进入动态规则，再从 AlarmRule.extra_rule 对应结构读取。已有公共 threshold 继续走标准位置。先查该版本动态解析过程，不能只改一个 JSON 文件就假定参数已经到达 run。

**练习**：把本过滤器放到冷却之后，目标第一次位置不合格，下一秒移动到合格区域。即使第一次没有最终输出，冷却内部也可能已更新时间。说明过滤器位置本身也是业务逻辑。
