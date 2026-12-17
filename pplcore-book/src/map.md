# 从 mini-flow 迁移到真实工程

在 mini-flow 第八章，你用 `Wiring::take` 给每个节点分配把手。这里仍可以从一条 connections 入手，不过图引擎只是底座。阅读顺序换成「找到节点名 → 找 ty → 看端口 → 看 exec → 找它调用的组件」。

| mini-flow 的记忆 | 这里的阅读入口 | 可以迁移的直觉 | 需要重新确认的细节 |
|---|---|---|---|
| Builder 注册节点 | flow_rs 与 std_node_register! | 字符串可定位实现 | 标准库用宏注册，节点名带前缀 |
| `Envelope<u64>` | Envelope 中装 ArcFrameResult | 信封和正文可分开 | 正文包含可共享、受锁保护的帧 |
| a 的两个实例 | 真实图的 cloned | 一个逻辑位置可能有多份工作实例 | 需另查真实调度、共享节点和资源，别套用 Q1 的全部假设 |
| drive 反复调用 exec | #[derive(Node)]、#[methods] 或 Actor 实现 | 一次调用只做一部分事 | 这里常见 Result<()>，不能套用 Ok(false) 退出协议 |
| b 按 partial_id 排序 | 名叫 Reorder 的多个实现 | 有状态环节通常关心顺序 | 必须按完整 ty 区分实现 |

## 五个项目分别放什么

```text
megflow-city-std           业务卡、图生成器、模型参数、报警 JSON、平台规格
  ├─ pplcore-std           图像处理、模型执行、模型结果回填、跟踪等节点
  ├─ pplcore-rs            AlarmV2、公共过滤器、报警规则与输出处理
  └─ 城管自定义过滤器       例如 [megcity]combination_filter
        ↓ 共同使用
flow-rs / flow-message     节点运行与消息结构
MPP                        图像算子、设备内存和推理会话等底层能力
```

对照 `src/lib.rs`。`pub mod nodes` 暴露节点模块，`prelude` 重导出常用名字，`pub use flow_message::algo_base::*` 又把帧类型带进来。因此在标准库中搜不到 `struct ItemResult` 时，下一步应该顺着重导出找 flow-message。

<details class="source"><summary>读源码 · 库对外暴露的模块</summary>

**S · pplcore-std 0.6.65**　`src/lib.rs` 第 1～13 行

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


## export 做了什么

城管仓的入口先设置 FPS 信息，接着分别调用两个库的 export。标准库的 export 用 Once 保证这一份初始化逻辑只执行一次。依次尝试从环境、Python 相关位置和工作目录定位 MPP 库，找不到时再尝试按库名加载。成功加载后调用 initialize。这个过程还没有收到视频帧。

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

<details class="source"><summary>读源码 · 初始化和首次结果缓存</summary>

**S · pplcore-std 0.6.65**　`src/lib.rs` 第 26～65 行

```rust,ignore
}

// Export the crate, this will be called by downstream crate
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
```

</details>


有两个易漏点。第一，库加载失败和模型文件加载失败属于不同阶段。第二，初始化结果会被保存，第一次失败后，在同一进程里仅仅修改环境变量再调用 export 不一定会重新搜索。排查先记录进程实际能看到的环境和依赖版本。

**小测**：运行时提示找不到某个 filter，应该先改 CropResize 吗？先查 AlarmV2 使用的注册名和业务库是否被链接。CropResize 只处理图像。
