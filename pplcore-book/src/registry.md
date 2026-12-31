# 四种名字，四条查找路线

> **🎯 本章目标**  
> 打开一份生成好的图配置，你会看到很多像咒语一样的字符串。读完这一章，你要能分清：  
> - `ty` / `op_type` / `model_type` / `process_name` 分别在找谁？  
> - 为什么改了名字会报 `unexpected key[...] in registry`？  
> - 为什么 `model_type` 写对了，模型还是可能加载失败？

## 1. 先抄下这四行

```text
ty           = "pplcore_std::SyncInference"    谁在图里收发帧（图节点）
op_type      = "CropResize"                    怎样做输入图（图像算子）
model_type   = "DetectorAnchorBase"            怎样解释模型输出（Filler 后处理器）
process_name = "threshold_filter"              谁检查报警阈值（报警过滤器）
```

这四行都长成字符串，但它们分别去**四本不同的名册**里查人：

| 名字 | 属于哪一层 | 在哪配置 | 查哪本"名册" | 查不到会怎样 |
|---|---|---|---|---|
| `ty` | 图节点 | TOML 图节点 | 图引擎的节点注册表（含子图名） | 找不到节点类型/子图 |
| `op_type` | 图像前处理算子 | 节点 `params.image_process.op_type` | `ImageOpRegistry` | `unexpected key[...] in registry` |
| `model_type` | 模型后处理器 Filler | `param.json` / 生成 TOML 的 `model_params` | `FillerRegistry` | `unexpected key[...] in registry` |
| `process_name` | 报警过滤器 | 报警 JSON 的 `filters`/`preprocess` | 报警库的 filter 注册表 | `[...] not in registry, please check param.json against your registry!` |

> **🏭 打个比方：**  
> 算法仓像一家大工厂：`ty` 是工位名（找哪个工种上流水线），`op_type` 是备料机器的型号，`model_type` 是翻译员的工种，`process_name` 是质检关卡的名字。**同一个"threshold"出现在不同名册里，找错名册就找不到人。**

节点有端口，图引擎能调度它；图像算子由节点主动调用；Filler 把模型数字写回结果；过滤器由报警逻辑循环调用。问"某组件的 `inp` 在哪"之前，先判断它到底是不是图节点。

**假设把四个名字交换位置。** 把 CropResize 写进 ty，即使拼写完全正确，图引擎也会按节点类型去找它。把阈值过滤器的名字写进 model_type，模型选择代码就会按“怎样解释输出”去查一个只会判断业务条件的名字。查找失败时，先抄下报错里是哪张注册表，再比对字符串。

注册可以理解为把「一行文字 → 怎样创建一个对象」放进查找表。创建时才读取宽、高、设备等参数。运行时再把第 42 帧交给这个对象。三步的失败现象不同。名字找不到，连创建都到不了。名字找到了但缺参数，创建可能失败。前两步成功了，帧上的类别仍可能使本次选中数为零。

## 2. `ty` 是怎么找到实现的：宏加注册表

以标准库节点为例。`std_node_register!` 会在真实注册名前面自动加上 `pplcore_std::`：

<details class="source"><summary>读源码 · 节点名前缀</summary>

**S · pplcore-std 0.6.65**　`src/nodes/mod.rs` 第 20～25 行

```rust,ignore
#[macro_export]
macro_rules! std_node_register {
    ($name: literal, $node: ty) => {
        flow_rs::node_register!(concat!("pplcore_std::", $name), $node);
    };
}
```

</details>

所以源码里写 `std_node_register!("SyncInference", SyncInference);`，最终注册名字是 `"pplcore_std::SyncInference"`。你在 TOML 里写 `ty = "pplcore_std::SyncInference"` 才能对上。

## 3. `op_type` 和 `model_type` 用的通用注册表

标准库里有一套很通用的"构造器注册表"：

<details class="source"><summary>读源码 · 按名字查构造器</summary>

**S · pplcore-std 0.6.65**　`src/core/registry.rs` 第 5～26 行

```rust,ignore
pub struct Constructor<T> {
    name: &'static str,
    cons: fn(Arg) -> Result<T>,
}

impl<T> Constructor<T>
where
    Self: inventory::Collect,
{
    pub const fn new(name: &'static str, cons: fn(Arg) -> Result<T>) -> Self {
        Self { name, cons }
    }

    pub fn get(name: &str, arg: Arg) -> Result<T> {
        for elem in inventory::iter::<Self> {
            if elem.name == name {
                return (elem.cons)(arg);
            }
        }

        bail!("unexpected key[{}] in registry", name)
    }
}
```

</details>

<details class="source"><summary>读源码 · 声明和提交构造器的宏</summary>

**S · pplcore-std 0.6.65**　`src/core/registry.rs` 第 29～48 行

```rust,ignore
// utility macros
#[macro_export]
macro_rules! add_registry {
    ($elem: path => $registry: ident) => {
        pub type $registry = Constructor<Box<dyn $elem + Send + Sync + 'static>>;

        inventory::collect!($registry);
    };
}

#[macro_export]
macro_rules! register {
    ($elem: ty => $registry: ty) => {
        inventory::submit! {
            <$registry>::new(stringify!($elem), |arg| <$elem>::new(arg).map(
                |x| Box::new(x) as _
            ))
        }
    };
}
```

</details>

把这套机制拆成三步：

1. **声明名册**：`add_registry!(ImageOp => ImageOpRegistry);` 创建一个专门登记 `ImageOp` 构造函数的类型。
2. **提交条目**：某个实现文件里写 `register!(CropResize => ImageOpRegistry);`。`stringify!(CropResize)` 会在编译时把结构体名字变成字符串 `"CropResize"`，连同构造函数一起提交给 `inventory`。
3. **运行时查找**：`ImageOpRegistry::get("CropResize", arg)` 逐条遍历提交的条目，名字完全相等就调用它的构造函数，得到一个 `Box<dyn ImageOp>`。之后节点调用 `op.proc(...)` 就会进入 `CropResize` 的实现。

> **💡 `inventory` 是什么？**  
> 可以理解成"编译时自动往名册里塞纸条"的机制。每个 `register!` / `register_filter_v2!` / `node_register!` 都会在最终二进制里留下一条登记项。**但是**：如果一个 `.rs` 文件没有被 `mod` 引入、没有被编译进最终程序，它的登记项就不存在。这是"代码明明写了却找不到注册名"的最常见原因。

把参数改成 `cropresize`（小写）会怎样？`get` 做的是字符串严格相等，没找到就返回 `unexpected key[cropresize] in registry`。文件名大小写不敏感没有用，**配置里的键必须和注册名逐字一致**。

### 一个实现，好几个注册名

同一份实现可以登记多个名字，例如分类/回归共用一个结构体：

<details class="source"><summary>读源码 · 一个结构体登记四个名字</summary>

**S · pplcore-std 0.6.65**　`src/models/classifier_with_reg.rs` 第 146～152 行

```rust,ignore
register!(ClassifierWithReg => FillerRegistry);
type Classifier = ClassifierWithReg;
register!(Classifier => FillerRegistry);
type RegressionModel = ClassifierWithReg;
register!(RegressionModel => FillerRegistry);
type Regressor = ClassifierWithReg;
register!(Regressor => FillerRegistry);
```

</details>

注意 `register!` 用的是**类型别名本身的名字**：
- `register!(Classifier => FillerRegistry)` 提交的名字是 `stringify!(Classifier)` = `"Classifier"`；
- 但实现还是 `ClassifierWithReg`。
所以在 `param.json` 里写 `"model_type": "Classifier"` 或 `"Regressor"` 都能命中同一个实现。

## 4. 报警过滤器：另一套注册方式

报警过滤器（在 `pplcore-rs` 里）用自己的宏注册：

<details class="source"><summary>读源码 · 过滤器注册与查找</summary>

**A · pplcore-rs 1.7.91**　`src/general_alarm_v2/v2/filters/mod.rs` 第 42～68 行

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
```

</details>

这里的注册名是**手写字符串**，不一定等于结构体名。例如：

```rust,ignore
register_filter_v2!("mask_filter", MaskFilter);
```

报警 JSON 里必须写 `"process_name": "mask_filter"`。业务仓自己的过滤器通常带一个前缀作为命名空间，比如 `"[megcity]combination_filter"`；**前缀也是名字的一部分**，JSON 里不能省。

> **⚠️ 小白避坑：** 仓库里可能同时有 `[megcity]threshold_filter` 和 `threshold_filter` 两个注册名。看到同名 Rust 文件先查宏里注册的完整字符串，JSON 写的是哪个就用哪个，否则会一路读错实现。见 [business.md](business.md)。

## 5. 为什么 `model_type` 写对了，模型还是加载失败

因为构造 `Model` 时是分两步走的：**先加载模型会话，再按 `model_type` 找 Filler**。

<details class="source"><summary>读源码 · 从 ModelKey 到 FillerRegistry</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 113～156 行

```rust,ignore
let model_framework = params.model_framework;
let device = params.device;
for model_path in params.model_path.norm(params.batch_size) {
    let key = ModelKey {
        model_framework: model_framework.clone(),
        model_path: model_path.path,
        device: device.clone(),
    };
    debug!("try to create model session for key: {key:?}");
    let session = ModelSession::new(
        key,
        model_path.batch_size,
        params.debug_mode,
        params.name.to_owned(),
        borrow_input,
    )?;
    borrow_input = session.borrow_input;
    sessions.insert(model_path.batch_size, session);
}

let session = sessions.first_key_value().unwrap().1;
let output_names = session.output_names();

{
    let others = others.as_table_mut().unwrap();
    others.insert(
        "output_names".to_owned(),
        Arg::try_from(output_names.clone()).unwrap(),
    );
    others.insert(
        "axes_order".to_owned(),
        Arg::try_from(session.axes_order).unwrap(),
    );
    others.insert("model_type".into(), params.model_type.clone().into());
    others.insert("name".into(), params.name.clone().into());
    others.insert("device_name".into(), device.clone().into());
}

debug!(
    "try to create model filter for model_type: {}",
    params.model_type
);
let filler = FillerRegistry::get(&params.model_type, others)?;
Ok(Self {
```

</details>

所以可能有三种不同的失败阶段：

| 失败现象 | 说明走到哪了 |
|---|---|
| 找不到模型文件 / 框架不对 / 设备不支持 | 在 `ModelSession::new` 就失败，**还没轮到 Filler** |
| `unexpected key[xxx] in registry` | 模型会话建好了，在 `FillerRegistry::get(model_type)` 找不到后处理器 |
| 模型能加载，第一次推理才报形状/列号错误 | 会话和 Filler 都找到了，但 `param.json` 的输出映射、锚点、`model_type` 实现不匹配 |

> **💡 排查顺序：** 先确认模型文件路径、`model_framework`、`device` 是否存在且匹配；再看 `model_type` 是否有对应注册名；最后核对输出名、列号、锚点、类别顺序。

## 6. 一个容易误会的点：名字只是线索

看见 `name = "sundry_det_sync_inf"`，能不能从这个字符串直接知道它加载的是火焰模型还是杂物模型？**不能。** 名字只是人起的线索。沿着同一个节点的 `model_params` 找 `class_names`、`model_path` 和 `output_infos` 才有把握。

## 7. 本章小结与自测

四种名字四条路：

```text
ty           → 图引擎节点注册表（std_node_register! 加前缀）
op_type      → ImageOpRegistry（register!(Struct => ImageOpRegistry)）
model_type   → FillerRegistry（register!(Struct => FillerRegistry)，键是结构体名）
process_name → 报警 filter 注册表（register_filter_v2!("名字", Struct)）
```

**自测：**

1. `register!(CropResize => ImageOpRegistry)` 注册进去的字符串是什么？在 TOML 里应该写什么？
2. 你在业务仓新增了一个过滤器文件 `lower_half.rs`，写好了 `register_filter_v2!("[learn]lower_half", LowerHalf);`，但编译后报警 JSON 引用它仍报 not in registry。先查哪两项？
3. `model_type` 和模型文件哪个先被检查？如果模型路径错了，会先看到哪类错误？

<details><summary>参考答案</summary>

1. `stringify!(CropResize)` = `"CropResize"`；TOML 里 `op_type = "CropResize"`。
2. 先查 `src/filters/mod.rs` 有没有 `pub mod lower_half;`（不引入就不会编译和提交注册项），再查完整名字（含 `[learn]` 前缀）是否和 JSON 的 `process_name` 逐字一致。
3. 先检查/创建模型会话（`ModelSession::new`，读模型文件、框架、设备）；模型路径错会在 `ModelSession::new` 阶段失败，还没走到 `FillerRegistry::get`。

</details>
