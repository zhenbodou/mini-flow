# 从 mini-flow 迁移到真实工程

> **🎯 本章目标**  
> 把你在 mini-flow 图引擎教程里学到的概念，对到真实算法仓的工程里：  
> 1. 哪些直觉可以直接带过来，哪些必须重新确认？  
> 2. 真实工程里一共有哪几个项目、谁依赖谁？  
> 3. 一条真实视频帧，从入口到输出会经过哪些节点？  
> 4. `export()` 在程序启动时偷偷做了什么？

你已经知道 mini-flow：`Builder::build` 把 TOML 变成能运行的图；节点是 `Actor`，被反复调用 `exec`；消息装在 `Envelope` 里；节点之间通过有界通道连接，`cap` 是容量。

在真实工程里，**图引擎仍然是底座**，只是多了一层一层的"业务零件"。阅读顺序还是从一条 `connections` 入手，但找的东西更多：

```text
找到节点名 → 找 ty（节点类型）→ 看 inp/out 端口 → 看 exec 做了什么
           → 找它调用的 ImageOp / Model / Filler / FilterBase
```

## 第一次打开目录，只看三个地方

在编辑器里打开 `/data/algorithm_warehouse/pplcore-rs-std`。文件名后缀 rs 表示用 Rust 语言写的代码。现在不用会写 Rust。

1. 打开 `Cargo.toml`。找到 `[package]` 下面的 name。看到 `pplcore-std` 就知道这个目录提供的库叫什么。目录名比库名多了 rs，看到两种拼法不用去找第二份代码。
2. 打开 `src/lib.rs`。看到 `pub mod nodes;` 时，读成「这里对外提供一组叫 nodes 的代码」。同一页还能找到 image_ops、models、resources。这个文件像目录页，许多功能由别的文件实现。
3. 打开 `src/nodes/graph_preprocess.rs`。搜索 `original_image`。先认出它在取「原始画面」这份资料，然后合上文件。在[入口节点](entry.md)里我们会逐行读它下面的判断。

## 1. mini-flow 的记忆，哪些能带过来

| mini-flow 里学过的 | 真实工程里的对应 | 可以带过来的直觉 | 必须重新确认的地方 |
|---|---|---|---|
| `Builder` 按名字注册节点 | `flow_rs::node_register!` 与 `std_node_register!` | 字符串能找到实现 | 标准库节点名带前缀 `pplcore_std::`；业务过滤器又是另一种注册表 |
| `Envelope<u64>` 信封 + 正文 | `Envelope<ArcFrameResult>` | 信封的路由信息和正文分开 | 正文是一份**可共享、带读写锁**的帧结果，不是简单数字 |
| 节点 `a` 有两个工作实例 | 图里的 `cloned = 4` / `parallelism` | 一个逻辑位置可能有多份工作实例 | 真实调度、共享节点、资源生命周期要另外查，不能套用 mini-flow 的全部假设 |
| `drive` 反复调用 `exec`，返回 `Ok(false)` 退出 | `#[derive(Node)]` + `#[methods]`，`exec` 返回 `Result<()>` | 每次调用只做一小部分事 | 退出协议不同；很多节点永远循环，靠通道关闭结束 |
| 内置 `Reorder` 按 `partial_id` 排序 | 多个叫 `Reorder` 的实现（`pplcore_std::Reorder`、`flow_rs` 裸名 `Reorder`） | 有状态节点通常关心顺序 | **必须按完整 `ty` 区分实现**，同名不同实现不保证行为一样 |
| `cap` 是有界通道容量 | 图的 `connections` 里仍有 `cap` | 满了会反压上游 | 真实图的瓶颈常在模型/内存池，而不只是通道 |

## 2. 五个项目分别放什么

这是真实算法仓的"零件分层"。看图：

```text
megflow-city-std（城管业务仓）
  业务卡、图生成器 graph.py、模型参数 param.json、报警 JSON、平台打包规格
        │ 使用
        ├─ pplcore-std（本仓库 pplcore-rs-std）
        │     图像预处理算子、模型执行节点、标准 Filler、跟踪器、重排、编码
        ├─ pplcore-rs（另一个仓库）
        │     AlarmV2 节点、公共报警过滤器（FilterBase）、报警规则、输出处理
        └─ 业务自定义代码（例如城管仓的 [megcity]combination_filter）
        │ 共同依赖
        ▼
flow-rs / flow-message
       节点运行框架、节点宏、信封与帧/目标/图像的数据结构
        │
        ▼
MPP（libmpp.so / mpp crate）
       设备内存、图像算子（裁剪/缩放/仿射）、模型会话（推理）
```

| 项目 | 一句话职责 | 你需要去那里找什么 |
|---|---|---|
| `pplcore-std`（本书主角） | 视觉标准库 | 节点：`SyncInference` 等；图像算子：`CropResize`；后处理：各类 Filler；组批、NMS、跟踪工具 |
| `pplcore-rs` | 报警与通用业务库 | `AlarmV2` 节点、公共过滤器（`threshold_filter`、`roi_filter`、`cooldown_filter`…）、`FrameConverterV2`、输出协议 |
| `flow-rs` / `flow-message` | 图引擎与消息类型 | 节点 `exec` 怎么被反复调用、`Envelope` 结构、`FrameResult` / `ItemResult` / `Image` 定义 |
| `MPP` | 硬件抽象 | 模型怎么加载执行、裁剪缩放怎么在 GPU/设备上做、内存怎么分配 |
| 业务仓（如城管仓） | 具体业务 | `graph.py` 怎么连图、`param.json` 怎么配模型、报警 JSON 怎么配过滤链、自定义过滤器 |

> **💡 小白理解：**  
> `pplcore-rs-std` 提供的是"标准乐高积木"；业务仓用它拼出一辆具体的车。**遇到一个字段找不到定义，不要只在一个仓库里转**——先想它属于哪一层，再去对应项目找。

**为什么库文件夹里找不到“从头到尾运行”的 main？** 算法仓有两个容易混淆的时刻。构建时，Rust 的工具 Cargo 根据 Cargo.toml 和锁定文件 Cargo.lock 选择依赖，把需要的实现编进程序或库。运行时，宿主程序加载配置、创建节点，再把帧送进来。库里有一段代码，仅说明这份源文件定义了功能。它是否被编入、是否注册、当前图是否选它，还要分别核实。

读本机源码可以做一次对照。打开标准库的 Cargo.toml 看自身版本，再打开城管仓 Cargo.lock 搜索 `name = "pplcore-std"`。当前两处分别是 0.6.69 和 0.6.50。把两个目录摆在同一台电脑上不会自动改变依赖关系。想解释城管程序的表现，应从城管实际构建所用版本往回找。

## 3. 真实视频的一条完整数据流

把前面零散的节点名串起来，真实视频推理大致是这样（不同版本会有出入，以生成图为准）：

```text
GliderServer（服务入口：收流/解码）
  │
  ▼
FrameConverterV2（把原始帧包成 FrameResult，并把平台下发的布控规则挂到帧上）
  │
  ▼
pplcore_std::MainGraphPreprocess（必要时搬设备内存/转颜色；塞入整图 "IMAGE" 目标）
  │
  ▼
[pplcore_std::SyncInference]*（检测器：裁图 → 推理 → Filler 解码 → 新增 ItemResult）
  │
  ▼
pplcore_std::Reorder（并行分支后按 partial_id 恢复顺序）
  │
  ▼
pplcore_std::IoUTracker（按类别给同一目标分配跨帧稳定的 track_id / track_state）
  │
  ▼
SkipNodeV2（把帧按事件分发给各自的分支）
  │
  ▼
[AlarmV2]*（每个事件一个节点：按报警 JSON 的过滤器链逐关筛选，写报警）
  │
  ▼
OrderedMergeV2 → ToAlgoResultV2（合并、序列化成对外协议）
  │
  ▼
pplcore_std::Encode（需要时把报警画面/目标编码成 JPEG）
  │
  ▼
GliderServer:inp（结果返回客户端）
```

图片分支基本一样，只是没有跟踪节点（生成图时 `wo_track=True`）；嵌入式设备（如 MC40）没有 `GliderServer`，图直接作为设备 SDK 里的 `.pkg` 运行。

> **📌 和 mini-flow 的对应：**  
> - `GliderServer` 是真实的服务入口节点（来源）；mini-flow 的 `inp` 是图入口；  
> - `Envelope<ArcFrameResult>` 对应 mini-flow 的 `Envelope<u64>`，只是正文换成了帧结果；  
> - `cloned=4` 的检测器对应 mini-flow 里 `a` 的两个实例；  
> - `pplcore_std::Reorder` 就是你在 mini-flow 第 1 章手推过的"按序号排队"节点的放大版。

## 4. 从源码看：库对外暴露了什么

打开 `pplcore-rs-std/src/lib.rs`，先看它暴露的模块。`pub mod nodes` 让节点能编译注册；`prelude` 重导出常用类型；`pub use flow_message::algo_base::*` 把帧/目标/图像类型带进来。

<details class="source"><summary>读源码 · 库对外暴露的模块</summary>

**S · pplcore-std 0.6.65**　`src/lib.rs` 第 1～16 行

```rust,ignore
pub mod core;
mod hook;
pub mod image_ops;
pub mod models;
pub mod nodes;
pub mod resources;
pub mod utils;

pub mod prelude {
    pub use crate::core::*;
    pub use crate::utils::memoize::Memoize;
    pub use crate::utils::parse::{deser_height, deser_width};
}
```

</details>

<details class="source"><summary>读源码 · 帧类型来自哪里</summary>

**S · pplcore-std 0.6.65**　`src/core/mod.rs` 第 1～13 行

```rust,ignore
mod algo_base_ext;
pub mod matrix;
mod mpp_ext;
mod registry;

use std::collections::HashMap;

pub use algo_base_ext::*;
pub use flow_message::algo_base::*;
pub use flow_message::dr::Dr;
pub use matrix::*;
pub use mpp_ext::*;
pub use registry::*;
```

</details>

所以你在标准库里搜不到 `struct ItemResult` 的定义是正常的——它来自 `flow-message`。顺着 `pub use` 找过去就行。

## 5. `export()` 做了什么：程序启动时的初始化

城管仓的 Rust 入口没有 `main.rs`，它编译成一个插件（`megflow.so`）。插件被加载时，业务仓的 `export` 先设置帧率信息，再分别调用报警库和标准库的 `export`：

<details class="source"><summary>读源码 · 应用怎样接入两个库</summary>

**C · megflow-city-std**　`src/lib.rs` 第 11～19 行

```rust,ignore
pub fn export(workspace_dir: impl AsRef<std::path::Path>) -> flow_rs::error::Result<()> {
    set_fps(&FpsInfo {
        video_fps: 25.,
        algo_fps: 8.,
        ..Default::default()
    });
    pplcore_rs::export(&workspace_dir).expect("pplcore-rs export failed");
    pplcore_std::export(&workspace_dir)
}
```

</details>

标准库的 `export` 用 `Once` 保证初始化逻辑全进程只执行一次。它依次尝试从环境变量 `MPP_LIB_PATH`、Python 相关位置、工作目录查找 `libmpp`，找不到就退回按库名加载（依赖 `LD_LIBRARY_PATH`），然后调用 `mpp::initialize()`。

<details class="source"><summary>读源码 · 初始化和首次结果缓存</summary>

**S · pplcore-std 0.6.65**　`src/lib.rs` 第 26～75 行

```rust,ignore
pub fn export(workspace: impl AsRef<Path>) -> Result<()> {
    let init = || {
        let mpp_jenc_env = "MPP_MC40_JENC_INITIALIZED";
        if std::env::var(mpp_jenc_env).is_err() {
            std::env::set_var(mpp_jenc_env, "1");
        }
        let libname = lib_name("mpp");
        if let Some(lib_path) = utils::find_lib::LibPath::new(&libname)
            .from_env("MPP_LIB_PATH")
            .from_python("mpp", ".")
            .from_dir(workspace.as_ref())
            .into_inner()
        {
            mpp::load(lib_path)?;
            let _mpp_version = mpp::initialize()?;
            #[cfg(feature = "backtrace")]
            mpp::register_dwarf_symbol_resolver()?;
        } else {
            warn!("{libname} not found, fallback to search `LD_LIBRARY_PATH`");
            mpp::load(libname)?;
            let _mpp_version = mpp::initialize()?;
            #[cfg(feature = "backtrace")]
            mpp::register_dwarf_symbol_resolver()?;
        }

        Ok(())
    };

    // it is safe, because of writing only in INIT_ONCE
    unsafe {
        INIT_ONCE.call_once(|| {
            EXPORT_RET = init();
            #[allow(static_mut_refs)]
            if let Err(err) = EXPORT_RET.as_ref() {
                log::error!("{:?}", err);
            }
        });

        #[allow(static_mut_refs)]
        match &EXPORT_RET {
            Ok(()) => Ok(()),
            Err(err) => Err(anyhow!(err.to_string())),
        }
    }
}
```

</details>

**两个容易漏的点：**

1. **加载 `libmpp.so` 失败**和**模型文件加载失败**是两个不同阶段。前者发生在 `export`，后者发生在图构建某个节点调用 `Model::new` 时。
2. 初始化结果存在静态变量 `EXPORT_RET` 里。第一次失败后，同一进程里仅修改环境变量再调用 `export` 不一定会重新搜索。排查时先记录进程实际能看到的环境变量和依赖版本。

> **⚠️ 小白避坑：** 运行时提示 `libmpp.so not found` / `dynamic library [mpp] is not found`，先查**打包镜像里有没有这个 `.so`、`MPP_LIB_PATH`/`LD_LIBRARY_PATH` 有没有指到它**，不要先去改 `CropResize` 参数。

## 6. 本章小结与自测

本轮你要能用自己的话说清：

- 标准库 `pplcore-std`、报警库 `pplcore-rs`、图引擎 `flow-rs`/`flow-message`、硬件层 `MPP`、业务仓各自负责什么；
- 一帧从 `GliderServer` 到 `GliderServer:inp` 大致经过哪些节点；
- `export()` 只做库加载和初始化，不处理帧；
- mini-flow 的哪些直觉可以用，哪些必须换。

**自测：**

1. 你在 `pplcore-std` 里找不到 `ItemResult` 的结构体定义，下一步应该去哪找？为什么？
2. 运行时报错 "filter `xxx` not in registry"，应该先查 `CropResize` 还是查报警库/业务库的注册名和链接？
3. `export()` 失败后，在同一进程改环境变量再调一次，会重新搜索库吗？为什么？

<details><summary>参考答案</summary>

1. 去 `flow-message`。`pplcore-std/src/core/mod.rs` 里 `pub use flow_message::algo_base::*;` 重导出了帧/目标类型。
2. 先查报警过滤器注册：`register_filter_v2!` 的名字、对应 Rust 文件有没有被 `mod.rs` 引入、业务库有没有被链接进插件；`CropResize` 只负责图像处理。
3. 不一定。标准库和报警库的 `export` 用 `Once`/缓存保存了第一次初始化结果；第一次失败后不会再跑 `init`。需要重启进程或查清环境后重新加载。

</details>
