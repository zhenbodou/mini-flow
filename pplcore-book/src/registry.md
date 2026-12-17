# 四种名字，四条查找路线

打开图文件会遇到许多字符串。把下面四行抄下来。它们分属不同层，可能出现在不同文件。

```text
ty           = "pplcore_std::SyncInference"    谁负责收发帧
op_type      = "CropResize"                    怎样做输入图
model_type   = "DetectorAnchorBase"            怎样解释模型输出
process_name = "threshold_filter"              谁检查报警阈值
```

节点有端口，图引擎可以调度它。图像算子由节点主动调用。Filler 是把模型数字写回结果的对象。过滤器由报警逻辑循环调用。问「某组件的 inp 在哪」之前，先判断它是否真是图节点。

## 一次查找怎样穿过宏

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


以 CropResize 为例，`add_registry!` 为一类接口创建构造器类型，`register!(CropResize => ImageOpRegistry)` 提交一条记录。`stringify!` 让类型标识符变成字符串。运行到 `ImageOpRegistry::get("CropResize", arg)`，get 逐条查找相同名字，命中后调用保存的构造函数。函数产生一个放在 Box 里的具体对象。节点往后只要调用 op.proc，就会进入这个对象的实现。

把参数改成 `cropresize` 会怎样？get 用字符串相等判断，没找到时返回 unexpected key。哪怕文件名是小写，配置里的键也要按注册名字写。还有一种情况是实现文件存在，但没有被 mod 引入，或者最终程序没有链接提交注册项的库。

## 为何 model_type 对得上仍会加载失败

`model_type` 负责找 Filler；`model_framework`、`device`、`model_path` 共同决定会话如何创建。Model::new 先尝试打开会话，再拿输出名等信息创建 Filler。模型文件不对时，程序可能还没走到 FillerRegistry。相反，同一个模型文件配错了后处理类型，也可能到第一次读输出时才失败。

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


**练习**：看见 name = "sundry_det_sync_inf"，能否从这个字符串直接知道模型是火焰还是杂物？名字只是线索。沿着相同节点的 model_params 找 class_names、model_path 和 output_infos 才有把握。
