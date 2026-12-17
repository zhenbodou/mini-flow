# 从三条消息读懂 engine

从 [examples/graph.rs](examples/graph.rs) 开始。你只需要会看箭头，暂时不用懂图论，也可以先跳过 Rust 里那些很长的类型。

这份文档有三种读法。

- **第一次读**，看第 1～4 节。能用自己的话解释「为什么先发 12，却先打印 10」就够了。
- **跟着代码读**，看第 5～9 节。准备一张纸，左边画三个队列，右边记下排序节点的两个变量。
- **想自己动手**，看第 10～12 节。每次只改一处，先猜结果再运行。

## 1. 先看结果，再画图

在仓库根目录，也就是能同时看到 `engine/` 和 `flows/` 的位置运行：

```bash
cargo run -p engine --example graph
```

示例实际打印：

```text
Some(0) → 10
Some(1) → 11
Some(2) → 12
```

回头看发送代码：

```rust
for id in [2, 0, 1] {
    let mut msg = Envelope::new(10_u64 + id);
    msg.info_mut().partial_id = Some(id);
    input.send(msg).await?;
}
```

把每条消息想成一个信封。信封外面写着序号，里面装着一个数。

| 发送次序 | 信封外的序号 partial_id | 里面的数 msg |
|---|---|---|
| 第一封 | Some(2) | 10 + 2 = 12 |
| 第二封 | Some(0) | 10 + 0 = 10 |
| 第三封 | Some(1) | 10 + 1 = 11 |

`Some(2)` 表示「有序号，值为 2」。Rust 用 `Option<u64>` 表达这个字段可以有值，也可以没有值。没有值写作 `None`。**序号 0 也是有效的序号。**

谁改变了顺序？把 [flows/basic.toml](../flows/basic.toml) 画出来就能找到答案。

```text
示例的发送代码
      │
      ▼
  图入口 in
      │
      ▼
  ┌─────────────────────────┐
  │ a    Transport          │  收到什么，就转发什么
  └─────────────────────────┘
      │
      ▼
  ┌─────────────────────────┐
  │ b    Reorder            │  从序号 0 开始，按连续序号发出
  └─────────────────────────┘
      │
      ▼
  图出口 out
      │
      ▼
示例的打印代码
```

**图**就是一组处理步骤，以及它们之间的连接关系。这里有两个步骤，叫作**节点**。箭头表示数据流动的方向，节点之间的连接叫作**边**。在这张图里，a 是 b 的**上游**，b 是 a 的**下游**。

如果把 b 换成另一个原样转发的节点，就没人负责按序号整理消息了。这个例子里，10 能先打印，关键就在 b。

### 用纸笔扮演一次 b

你面前只有一张桌子和一张便签。桌子叫 `waiting`，用来暂存收到的信封。便签叫 `next`，写着下一封必须发出的序号，初始值为 0。

假设 b 按 2、0、1 的顺序收到消息。后面会讲为什么这只是可能的顺序之一。

| 动作 | 动作前 next | 桌上暂存的序号（放入后） | 这一步发出的正文 | 动作后 next | 桌上还剩 |
|---|---:|---|---|---:|---|
| 收到 2 | 0 | 2 | 无，找不到 0 | 0 | 2 |
| 收到 0 | 0 | 0、2 | 10，接着找不到 1 | 1 | 2 |
| 收到 1 | 1 | 1、2 | 先发 11，再发 12 | 3 | 空 |

最后一行最重要。发完 1，把便签改成 2，再看一眼桌子。2 早就到了，所以可以接着发。整个过程也不用等所有消息都到齐，0 一到就可以发。

**自测**：如果序号 0 装着 99，序号 1 装着 3，先打印哪个？答案是 99。b 只读信封上的序号，根本不需要知道里面的数有多大。

## 2. 读懂配置里的每个名字

打开 [basic.toml](../flows/basic.toml)。下面是完整配置。

```toml
main = "Example"

[[graphs]]
name = "Example"
inputs = [{ name = "in", cap = 1, ports = ["a:inp"] }]
outputs = [{ name = "out", cap = 1, ports = ["b:out"] }]
nodes = [
    { name = "a", ty = "Transport", cloned = 2 },
    { name = "b", ty = "Reorder" },
]
connections = [{ cap = 1, ports = ["a:out", "b:inp"] }]
```

建议先读 `nodes`，再读 `connections`，最后读 `inputs` 和 `outputs`。

### 2.1 节点名、类型名和端口名

`name = "a"` 给这个节点起名字。`ty = "Transport"` 指定它要做什么。就像「小王」和「快递员」，两个人可以做同一种工作，但在同一张图里要有不同的名字。

**端口**是节点收发消息的位置。可以把一个节点画成一个左右各有一个接口的盒子。

```text
          节点 a                          节点 b
       ┌───────────┐                   ┌─────────┐
  ───► inp       out ────────────────► inp     out ───►
       │ Transport │                   │ Reorder │
       └───────────┘                   └─────────┘
       a:inp   a:out                   b:inp  b:out
```

- `a:inp` 读作「节点 a 的 inp 口」。
- `b:inp` 也是输入口，属于另一个节点。
- `b:out` 是节点 b 的输出口。`graph.output("out")` 中的 `out` 是整张图的出口名。两者由配置连在一起，名字可以不同。

这就解释了为什么有时写 `in`，有时写 `inp`。图外的调用者只认识图的名字，节点内部只认识自己的端口名，接线时才需要完整名字。

### 2.2 三段连接

| 配置位置 | 谁发送 | 谁接收 |
|---|---|---|
| inputs | 示例代码持有的 input | a:inp |
| connections | a:out | b:inp |
| outputs | b:out | 示例代码持有的 output |

`main = "Example"` 选出要运行的主图。`[[graphs]]` 表示往图列表里添加一张图，所以同一个文件可以定义多张图。这里的 `main` 是配置字段，Rust 的 `main()` 是程序入口。

### 2.3 cap = 1 到底限制了什么

每段连接可以想成一个队列。发送端往里放，接收端从里面取。队列的两个把手在代码里常写成 `tx` 和 `rx`。

```text
发送端 Sender (tx) ──► [ 一个空位 ] ──► Receiver (rx) 接收端
```

假设第一封信已经放进队列，暂时没人取。发送第二封时，`send(...).await` 会等待空位。有人取走第一封，第二封才能放进去。反过来，队列空着且还可能收到新消息时，接收者会等。

这种下游处理慢、上游随之放慢的现象叫**背压**。发送成功只说明消息已经交给通道，此时 b 可能还没有处理它。

三个队列各有一个位置。此外，节点手中还可以拿着消息，b 的桌子上也可能放着很多封信。**cap = 1 限制的是单个队列的容量，整张图仍然能处理任意多轮消息。** 如果 0 一直没到，后续不同序号持续到达，当前实现的 `waiting` 会继续增长。

### 2.4 cloned = 2 画出来是什么样

配置里有两个逻辑节点，运行时有三个节点实例。下面 Q1、Q2、Q3 是为了讲解给三条有效通道取的名字。

```text
                   ┌─► a#0 ─┐
发送 ──► Q1 ───────┤        ├──► Q2 ──► b#0 ──► Q3 ──► 打印
                   └─► a#1 ─┘
```

a#0 和 a#1 从**同一个 Q1** 取信。第一封被 a#0 取走，a#1 就取不到这一封了。它俩也向同一个 Q2 发送。谁先取到、各取几封、谁先转发，都没有固定保证。一个实例取走全部三封也可能发生。

例如 a#0 取走 2 后暂时没运行，a#1 取走 0 并先转发，b 就会先看到 0。第 1 节的表格只是其中一种推演。只要 0、1、2 各到一次，b 就会按 0、1、2 发出。

这里的并发表示多个任务能交替推进。每个实例没有专属线程，`cloned = 2` 也不保证速度翻倍。

## 3. 从上到下读完示例程序

源码在 [engine/examples/graph.rs](examples/graph.rs)。先把它分成五块。

### 3.1 准备异步运行环境

```rust
use engine::{Builder, Envelope};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
```

`use` 把这两个名字引入当前文件。`#[tokio::main]` 负责建立 Tokio 运行环境，让异步任务能运行。`async` 函数可以在需要等待时暂停，把执行机会让给其他任务。读到 `.await` 时，可以先念成「等这件事有结果，再往下走」。

`anyhow::Result<()>` 表示成功时返回空值 `()`，失败时返回错误。后面的 `?` 可以念成「成功就取出里面的值，失败就把错误返回给调用者」。

### 3.2 造好图，取出把手，再启动

```rust
let mut graph = Builder::new().template_file("flows/basic.toml")?.build()?;
let input = graph.input("in").expect("图缺少 in");
let output = graph.output("out").expect("图缺少 out");
let handle = graph.start();
```

把第一行分开，效果相同：

```rust
let builder = Builder::new();                         // 准备可用的节点类型
let builder = builder.template_file("flows/basic.toml")?; // 把文件读成字符串
let mut graph = builder.build()?;                     // 解析、检查、接线、创建实例
```

构建完成时，节点还没开始收消息。`start()` 才把工作交给 Tokio。`handle` 让我们稍后知道整张图是否顺利结束。

为什么图的输入是 `Sender`，输出却是 `Receiver`？站在调用者的位置看，你要**往图里发，才能给图输入；从图里收，才能拿到输出**。

[Graph::input 和 output](src/graph.rs#L105-L111) 内部调用 `HashMap::remove`，取到把手后就从图中移除。所以 `graph` 要写 `mut`，同名把手第二次取会得到 `None`。`expect` 遇到 `None` 会触发 panic 并打印指定文字。`start(self)` 会消耗整个 graph，因此要先取把手。

### 3.3 定义发送工作

```rust
let send = async move {
    for id in [2, 0, 1] {
        let mut msg = Envelope::new(10_u64 + id);
        msg.info_mut().partial_id = Some(id);
        input.send(msg).await?;
    }
    input.close();
    anyhow::Ok(())
};
```

`10_u64` 是类型为 64 位无符号整数的 10。`Envelope::new` 装入正文，`info_mut()` 让我们修改信封上的信息。`send(msg)` 移走信封的所有权，发送者接下来不能再使用这个 msg。

`async move { ... }` 创建一份将来可以执行的异步工作，并把用到的 input 移进去。**程序走到这个定义时，循环还没有开始。** 这和上一段已经调用 `tokio::spawn` 的 `graph.start()` 有区别。

`input.close()` 表示不会再往 Q1 放新消息。排队中的消息仍然能取出来。`anyhow::Ok(())` 给这个异步块一个明确的成功结果。

### 3.4 定义接收工作

```rust
let receive = async move {
    while let Some(msg) = output.recv::<u64>().await? {
        println!("{:?} → {}", msg.info().partial_id, msg.msg);
    }
    anyhow::Ok(())
};
```

`::<u64>` 告诉引擎「我期待正文是 u64」。把一次接收拆开看，有三种最终结果。

| 接收结果 | 含义 | 示例的动作 |
|---|---|---|
| Ok(Some(msg)) | 取到信，正文类型正确 | 打印并继续收 |
| Ok(None) | 通道已关闭且消息已经取完 | 退出循环 |
| Err(error) | 例如实际正文类型不对 | 由 ? 返回错误 |

暂时没有消息、通道还开着时，程序会在 `.await` 等待。`None` 表示这条通道已经读完。

打印时 `{:?}` 使用调试格式，所以序号显示为 `Some(0)`。`{}` 使用普通显示格式，所以正文显示为 `10`。

### 3.5 让发送、接收和图一起推进

```rust
    let (sent, received, done) = tokio::join!(send, receive, handle);
    done??;
    sent?;
    received?;
    Ok(())
}
```

`join!` 同时推进发送和接收，并等待已启动的图任务，直到三者都结束。它返回的三个结果按照参数位置排列，和谁先结束无关。

为什么不先发完再收？想象连续发一万封，Q3 满了却没人取，b 就可能停在发送处。接着 Q2 塞满，两个 a 也发不出去，最后 Q1 塞满，发送代码还在等空位，永远走不到接收代码。三封信未必能复现这个问题，但并发收发能避免这种互相等待。

`done??` 可以拆成两行：

```rust
let graph_result = done?; // 外层：Tokio 的任务是否正常返回，例如有没有 panic
graph_result?;            // 内层：图本身是否成功，例如有没有缺失序号
```

`sent?` 和 `received?` 各检查一次对应异步块的结果。这里先检查图，再检查发送和接收。如果几处同时出错，先遇到的错误会先返回。

## 4. 最后一封信发完，程序为什么能退出

这一步能帮你把整张图连起来。假设消息都合法，且没有额外保留的通道把手。

1. 发送代码关闭 Q1。两个 a 继续把能取的消息转发完。
2. Q1 关闭且为空后，两个 a 各自在接收时得到 `None`，返回 `Ok(false)`，结束工作。
3. 每个 a 结束时都会释放自己持有的 Q2 发送端。**最后一个**发送端释放后，Q2 自动关闭。一个 a 先结束时，另一个还可以继续发。
4. b 读完 Q2，检查桌子上是否还有等不到前序的信。桌子为空就正常结束，释放 Q3 发送端。
5. 打印代码读完 Q3，收到 `None`，退出循环。图的管理任务也会等所有节点结束。`join!` 收齐结果后，程序返回。

可以把关闭理解为沿着箭头逐段传下去的「后面没有了」。这里没有额外发送一封特殊的结束消息。

本例即使去掉显式的 `input.close()`，发送块结束时唯一的 input 也会被释放。显式关闭能清楚表达意图。如果另有发送端副本一直存活，单独释放一个把手就未必足够。

---

## 5. 进入源码，先找每个文件负责的事

Rust 里，一个 crate 可以先理解为一个编译单元。这里的 engine 库从 [src/lib.rs](src/lib.rs) 开始。示例程序是使用这个库的独立程序。注意下面两个同名文件的区别。

| 文件 | 带着什么问题读 |
|---|---|
| [examples/graph.rs](examples/graph.rs) | 应用程序怎样使用引擎？ |
| [src/lib.rs](src/lib.rs) | 库对外提供了哪些名字？ |
| [src/config.rs](src/config.rs) | TOML 读进来以后，数据长什么样？ |
| [src/envelope.rs](src/envelope.rs) | 怎样让不同类型的消息走同一种通道？ |
| [src/actor.rs](src/actor.rs) | 节点怎样收发？谁在反复调用节点？ |
| [src/builtin.rs](src/builtin.rs) | 各种内置节点具体做了什么？ |
| [src/graph.rs](src/graph.rs) | 谁负责把配置变成通道、实例和任务？ |
| [src/message.rs](src/message.rs) | 当前为空。消息实现位于 envelope.rs。 |

[lib.rs](src/lib.rs) 中的 `mod graph;` 让编译器加载 graph 模块，`pub use graph::*;` 把其中公开的名字重新导出到库的顶层。因此示例能直接写 `use engine::Builder`。内部的 `Wiring` 和 `Job` 没写 `pub`，依然属于内部实现。`pub mod actor;` 还公开了模块本身。

[engine/Cargo.toml](Cargo.toml) 里的 `workspace = true` 表示依赖版本等信息从[根目录配置](../Cargo.toml)继承。六个依赖各有分工。

| 依赖 | 在这份代码里做什么 |
|---|---|
| serde | 根据结构体定义生成反序列化逻辑 |
| toml | 读取 TOML 格式，配合 serde 得到 Rust 结构体 |
| async-channel | 提供能异步等待的有界队列 |
| tokio | 运行异步任务，等待任务完成 |
| async-trait | 让带异步方法的 Actor 在这里可以通过 dyn Actor 调用 |
| anyhow | 统一返回错误，补充错误发生的位置和原因 |

## 6. 跟着序号 2 的信封走进通道

现在只看第一封。它的正文是 12，序号是 2。可以先记住下面这条路线。

```text
示例创建        Envelope<u64>                  正文是 u64
发送时 seal     Envelope<Arc<dyn Any + ...>>   通道统一使用这种形式，简称 Sealed
a 转发          Sealed                         不查看正文
b 暂存和发出    Sealed                         只查看序号
接收时 typed    Envelope<Arc<u64>>             确认正文确实是 u64
```

### 6.1 为什么要有 Envelope

看 [envelope.rs](src/envelope.rs#L4-L42) 的两个结构体。把 `T` 当成「留给正文类型的空格」。填入 u64 就能装整数，填入 String 就能装字符串。

```rust
pub struct Envelope<T> {
    info: Arc<EnvelopeInfo>,
    pub msg: T,
}
```

`EnvelopeInfo` 保存额外信息。默认创建时，以下字段都是 `None`。

| 字段 | 当前代码怎样使用它 |
|---|---|
| partial_id | Reorder 用作序号 |
| to_addr | Demux 用来选择输出端口 |
| from_addr、transfer_addr | 预留的地址信息，当前内置节点没有读取 |
| tag | 可选字符串标签 |
| extra_data | 可选的共享附加数据，可以存不同类型的值 |

`info()` 只借用信息来读。`info_mut()` 使用 `Arc::make_mut`。可以把 Arc 理解为多人持有同一份数据的把手。只有自己持有时可以直接改，有其他强引用共享时先复制一份信息再改，避免改到另一封信。

`map` 消耗原信封，拿出正文交给一个函数，再把结果放进保留原有信息的新信封。例如：

```rust
let mut letter = Envelope::new(12_u64);
letter.info_mut().partial_id = Some(2);
let converted = letter.map(|n| n.to_string());
assert_eq!(converted.msg, "12");
assert_eq!(converted.info().partial_id, Some(2));
```

这也解释了 `FnOnce(T) -> U`，它表示这里传入的函数只需要能被调用一次，接受 T，返回 U。

### 6.2 为什么发进去是 u64，取出来多了一层 Arc

看 [seal 和 typed](src/envelope.rs#L44-L63)。引擎想让转发节点既能处理整数，也能处理字符串。如果每种正文都要一套独立的转发实现，接线和保存任务都会复杂很多。这里统一使用：

```rust
pub type Sealed = Envelope<Arc<dyn Any + Send + Sync>>;
```

从内向外读：

- `Any` 保留运行时识别具体类型的能力。这里要求类型满足 `'static`，例如拥有数据的 String 可以，临时借用局部变量的引用通常不行。
- `Send` 和 `Sync` 约束数据可以在线程之间安全转移或共享。
- `dyn` 表示这里通过统一接口操作，具体是 u64 还是 String 可以在运行时检查。
- `Arc` 让多个信封副本可以共享同一份正文。广播时复制把手通常比复制大块数据便宜。
- 最外层的 `Envelope` 仍然带着序号等信息。

`seal()` 通过 `map` 包装正文。这里没有序列化成字节，也没有加密。`typed::<u64>()` 使用 `downcast` 检查类型，成功后得到 `Arc<u64>`。如果实际装着 u32，即使数值也是 12，也会返回类型不匹配的错误。它不会自动把 u32 转成 u64。

示例中 `println!` 能直接显示 `msg.msg`。如果想把里面的整数取出来算术运算，可以写 `let n: u64 = *msg.msg;`。这里能直接复制出来是因为 u64 实现了 Copy。

### 6.3 actor.rs 的两套收发方法

打开 [actor.rs 开头](src/actor.rs#L1-L37)。`bounded(cap)` 创建队列，返回配对的 Sender 和 Receiver。外面的两个同名包装结构体让库可以添加自己的收发逻辑。`self.0` 表示拿到包装结构体的第一个字段，也就是底层通道把手。

| 方法 | 调用者知道正文类型吗 | 做了什么 |
|---|---|---|
| send | 知道 | 调用 seal，然后交给 send_any |
| send_any | 无需知道 | 把 Sealed 放入队列，下游关闭时返回错误 |
| recv_any | 无需知道 | 取出 Sealed，关闭且取完时得到 None |
| recv::<T> | 期待类型 T | 先 recv_any，再用 typed 检查类型 |

最难读的一行大概是：

```rust
self.recv_any().await.map(Sealed::typed).transpose()
```

可以把它在脑子里替换成下面这段等价写法：

```rust
match self.recv_any().await {
    None => Ok(None),
    Some(letter) => {
        let typed_letter = letter.typed::<T>()?;
        Ok(Some(typed_letter))
    }
}
```

这里的 `map` 属于 Option，只在 Some 时调用函数。前面讲的 `Envelope::map` 属于信封，操作对象不同。`transpose()` 把 `Option<Result<...>>` 调整成 `Result<Option<...>>`，于是调用者可以先用 `?` 处理错误，再用 `while let` 判断还有没有消息。

## 7. 谁让节点一直工作

### 7.1 Ports 是一个节点自己的收发把手

看 [Ports 和 Actor](src/actor.rs#L39-L69)。`HashMap` 可以先看成一本按名字查东西的字典。a#0 手里的字典大致如下：

```text
ports.inputs  = { "inp" → Q1 的接收端 }
ports.outputs = { "out" → Q2 的发送端 }
```

b#0 的字典也有 inp 和 out，内容却是 Q2 的接收端和 Q3 的发送端。节点只需要知道自己的端口，哪怕重新接线，Transport 的代码也不需要改。

### 7.2 Actor 描述共同的工作规则

`trait` 可以理解成一份约定。任何实现 Actor 的类型，都能被引擎按同样的方式驱动。代码里的 `Box<dyn Actor>` 让同一个任务列表可以装下不同类型的节点。Box 持有具体实例，调用方法时会找到这个实例自己的实现。

| 方法 | 调用时机 | 默认行为 |
|---|---|---|
| initialize | 实例开始时一次 | 成功 |
| exec | 每轮一次 | 由具体节点实现 |
| finalize | 正常结束，或 exec 出错时 | 成功 |

真正的循环在 [drive](src/actor.rs#L56-L69)。按源码顺序翻译：

```text
先调用 initialize
    如果失败，直接返回错误
反复调用 exec
    Ok(true)  → 继续下一轮
    Ok(false) → 调用 finalize，返回它的结果
    Err(e)    → 尝试 finalize，保留原来的错误 e
```

所以 `Ok(false)` 是正常结束，和出错是两回事。初始化失败时不会进入循环，任务被取消或 panic 时也不能依赖这里一定执行 finalize。

### 7.3 Transport 一轮做什么

[Transport 的完整实现](src/builtin.rs#L5-L16)只有一个需要自己实现的方法。核心代码如下：

```rust
let Some(msg) = ports.inputs["inp"].recv_any().await else {
    return Ok(false);
};
ports.outputs["out"].send_any(msg).await?;
Ok(true)
```

逐行念一遍：从 inp 等一封信。已经读完就结束。拿到信就原样交给 out。交付成功后，请 drive 再叫我一次。

这里没有 `loop` 仍然能连续工作，因为循环在外面的 drive。a#0 和 a#1 各有自己的 drive。

### 7.4 Reorder 为什么需要保存状态

看 [Reorder](src/builtin.rs#L18-L43)。Transport 收一封转一封，上一轮发生什么无关紧要。Reorder 必须记住之前的事。

```rust
#[derive(Default)]
pub struct Reorder {
    next: u64,
    waiting: BTreeMap<u64, Sealed>,
}
```

默认值让 next 从 0 开始，waiting 从空表开始。`BTreeMap` 是按键有序的字典，键是序号，值是整封信。`&mut self` 让同一个 b 实例能在多轮 exec 之间保留并更新这两个字段。

每一轮分四步：

1. 读一封信。如果输入结束，检查 waiting。还有信就报告「缺少序号 next」，空表就正常结束。
2. 取出 `partial_id`。没有这个字段就报错。小于 next 表示已经发过；还在 waiting 里表示之前收过、正在等。这两种情况都属于重复。
3. 把新信放入 waiting，键为它的序号。
4. 尝试连续取出当前需要的信。

```rust
while let Some(item) = self.waiting.remove(&self.next) {
    ports.outputs["out"].send_any(item).await?;
    self.next = self.next.checked_add(1).context("序号溢出")?;
}
```

`remove(&self.next)` 只找指定序号，找到就从表中拿走。即使表里最小的键已经是 2，只要 next 还是 0，就一封也不会发。`checked_add(1)` 在超过 u64 能表示的范围时返回 None，随后 context 把它变成错误。

再回到第 1 节最后一行。收到 1 时，这个 while 先成功取出 1，再成功取出 2，最后找不到 3 才停。**外层 drive 每轮收一封，内层 while 每轮可以发零封、一封或多封。**

这个节点不知道预计总数。只收到 0、1 就关闭，它会正常结束。收到 0、2 就关闭，它会报告缺少 1，因为还有 2 在等。没有更大的序号作为线索时，它无法知道末尾是否少了一封。

### 7.5 其余内置节点各适合什么情况

| 注册名 | 行为 | 实现位置 |
|---|---|---|
| Transport | 原样转发 | [builtin.rs](src/builtin.rs#L5-L16) |
| Transform | 当前也创建 Transport 实例，名称不同，行为相同 | [注册代码](src/graph.rs#L37-L38) |
| Reorder | 按 partial_id 从 0 连续输出 | [builtin.rs](src/builtin.rs#L18-L43) |
| Demux | 读取 to_addr，0 发给 out:0，1 发给 out:1。缺地址或找不到对应口会报错 | [builtin.rs](src/builtin.rs#L45-L63) |
| Bcast | 遍历所有输出口，每个口发一份 | [builtin.rs](src/builtin.rs#L65-L78) |

记住三种不同需求。让两个工人分担任务，用 cloned。让两个下游都看见同一封信，用广播。让信按指定地址去一个下游，用 Demux。

## 8. 手动执行一次 build，看配置怎样变成能运行的图

[8.4 图内外的把手](#step-8-4) · [8.7 三次接线](#step-8-7) · [8.9 发放端口](#step-8-9) · [8.10 创建实例](#step-8-10)

先把 [示例第 5 行](examples/graph.rs#L5) 和 [引擎第 218 行](src/graph.rs#L218) 并排打开。想象程序已经执行完 `template_file`，马上要进入 `build()`。暂停一下，问自己：

> 配置文件里只有字符串 `"a:out"` 和 `"b:inp"`。谁让 a 发出去的 12，恰好能被 b 收到？

先做一个小实验。暂时不写 TOML，不造节点，也不用 Tokio 启动任务。假设在一个异步函数里手动写：

```rust
let (tx2, rx2) = engine::bounded(1);
tx2.send(Envelope::new(12_u64)).await?;
let letter = rx2.recv::<u64>().await?.unwrap();
assert_eq!(*letter.msg, 12);
```

为什么收得到？因为 **tx2 和 rx2 是同一次 bounded 调用给出的两个把手**。把 tx2 交给 a，把 rx2 交给 b，就把这两个节点连上了。把它们分别放进两本字典，也不会改变它们指向同一个队列的事实。

现在看一个很像、却会出问题的写法：

```rust
let (tx2, _rx2) = engine::bounded(1);
let (_tx_other, rx_other) = engine::bounded(1);
tx2.send(Envelope::new(12_u64)).await?;
let letter = rx_other.recv::<u64>().await?; // 会一直等，别直接运行这段
```

第一条队列里有 12，第二条队列是空的。第二条的发送端还活着，接收者只能等。**本章最重要的技能，就是沿着代码追踪同一对把手最后到了谁手里。**

### 8.1 先画出我们希望 build 交付的结果

沿用前面的 Q1、Q2、Q3，数字按消息经过的顺序编号。源码重复使用局部变量名 tx 和 rx，下面给它们加数字方便辨认。

```text
图外发送者      a 的两个实例共用这段连接       b             图外接收者

   tx1 → [Q1] → rx1    tx2 → [Q2] → rx2    tx3 → [Q3] → rx3
                 └─ a ──┘             └─ b ──┘
```

从左往右用手指走一遍。**经过队列**时，消息靠配对的 tx 和 rx 传递。**经过节点**时，消息靠节点的 exec 从左边收，再向右边发。rx1 和 tx2 属于不同队列，是 Transport 的代码把它们之间的流程接了起来。

[src/graph.rs 第 98～103 行](src/graph.rs#L98-L103)

```rust
#[derive(Default)]
pub struct Graph {
    inputs: HashMap<String, Sender>,
    outputs: HashMap<String, Receiver>,
    jobs: Vec<Job>,
}
```

Graph 的三个字段就是本章的答题纸。先给出填好的结果，读到第 8.10 节时我们会亲自填一遍。

```text
graph.inputs  = { "in"  → tx1 }
graph.outputs = { "out" → rx3 }
graph.jobs    = [
    Node("a#0", Transport, { inp: rx1, out: tx2 }),
    Node("a#1", Transport, { inp: rx1, out: tx2 }),
    Node("b#0", Reorder,   { inp: rx2, out: tx3 })
]
```

这是示意图，省略了 Box 和字典的具体 Rust 写法。两行里都写 rx1，表示两个接收把手指向同一条 Q1。现在三个节点都还没开始收信。

**本章阅读路线**：第一次先跟着 8.2～8.10 走完 basic.toml。8.11～8.12 单独解释这份配置没有走到的分支。第九章再按下启动按钮。

### 8.2 配置中写一个 Transport，为什么就能创建 Rust 对象

[src/graph.rs 第 10～20 行](src/graph.rs#L10-L20)

```rust
type Factory = Box<dyn Fn(&NodeSpec) -> Result<Box<dyn Actor>>>;
struct Entry {
    inputs: Vec<String>,
    outputs: Vec<String>,
    factory: Factory,
}

pub struct Builder {
    text: String,
    registry: HashMap<String, Entry>,
}
```

先看最下面的 Builder。它保存配置文字 text，以及一本按类型名查找的字典 registry。字典里每一页是一个 Entry，写着三件事：

1. 这个类型有哪些输入口？
2. 这个类型有哪些输出口？
3. 真要一个实例时，调用哪个函数来造？

[src/graph.rs 第 29～44 行](src/graph.rs#L29-L44)

```rust
pub fn new() -> Self {
    Self {
        text: String::new(),
        registry: HashMap::new(),
    }
    .register("Bcast", &["inp"], &["out:0", "out:1"], |_| {
        Ok(Box::new(Bcast))
    })
    .register("Transport", &["inp"], &["out"], |_| Ok(Box::new(Transport)))
    .register("Transform", &["inp"], &["out"], |_| Ok(Box::new(Transport)))
    .register("Reorder", &["inp"], &["out"], |_| {
        Ok(Box::<Reorder>::default())
    })
    .register("Demux", &["inp"], &["out:0", "out:1"], |_| {
        Ok(Box::new(Demux))
    })
```

盯住 Transport 这一行，把四个实参按位置代入下面的 register。

[src/graph.rs 第 46～63 行](src/graph.rs#L46-L63)

```rust
pub fn register(
    mut self,
    ty: &str,
    inputs: &[&str],
    outputs: &[&str],
    create: impl Fn(&NodeSpec) -> Result<Box<dyn Actor>> + 'static,
) -> Self {
    let names = |list: &[&str]| list.iter().map(|s| s.to_string()).collect();
    self.registry.insert(
        ty.into(),
        Entry {
            inputs: names(inputs),
            outputs: names(outputs),
            factory: Box::new(create),
        },
    );
    self
}
```

| 形参 | 这一次实际拿到的值 | 保存到哪里 |
|---|---|---|
| ty | `"Transport"` | registry 的键 |
| inputs | `&["inp"]` | Entry.inputs |
| outputs | `&["out"]` | Entry.outputs |
| create | `\|_\| Ok(Box::new(Transport))` | Entry.factory |

`names` 是定义在函数里的小函数。`iter()` 逐个看端口名，`map` 把每个名字变成自己持有的 String，`collect()` 收集成列表。这样 Entry 就能自己保存名字。`ty.into()` 也在这里把类型名转换为 String。

`mut self` 表示这个方法接过整个 Builder 并允许修改它。末尾单独写的 `self` 是返回值。于是第一次 register 返回的 Builder，可以直接接着做第二次 register。五次之后，注册表里有 Bcast、Transport、Transform、Reorder 和 Demux。Transform 目前也创建 Transport。

再拆最上面的长类型 `Box<dyn Fn(&NodeSpec) -> Result<Box<dyn Actor>>>`：

- 先读 `Fn(&NodeSpec)`，拿一份节点配置的引用来调用它。
- 箭头右边的 `Result` 表示创建可能失败，因此以后调用时要处理错误。
- 里面的 `Box<dyn Actor>` 保存造出来的节点。不同类型都能按 Actor 约定工作。
- 外面的 `Box<dyn Fn(...) ...>` 保存不同的创建函数，让它们都能放在同一种 Entry 里。

这里有两个不同的时间点。注册时，`|_| Ok(Box::new(Transport))` 整体是一个函数，竖线里的下划线表示忽略传入的配置。建图时才执行函数体。a 要两个实例，后面就会调用这个函数两次。Reorder 的创建函数每执行一次，都会得到一份新的 next 和 waiting。

[src/graph.rs 第 65～72 行](src/graph.rs#L65-L72)

```rust
pub fn template(mut self, text: impl Into<String>) -> Self {
    self.text = text.into();
    self
}

pub fn template_file(self, path: impl AsRef<Path>) -> Result<Self> {
    Ok(self.template(std::fs::read_to_string(path)?))
}
```

从里往外读 `template_file`。先读文件，读失败就由 `?` 返回错误。成功后，template 把文字放入 self.text，返回 Builder，外面再用 Ok 包起来。现在即使文件里写错了端口，读取文字仍可能成功。检查端口还要再往后走。

### 8.3 build 先找到这次要建的那一张图

[src/graph.rs 第 218～228 行](src/graph.rs#L218-L228)

```rust
pub fn build(self) -> Result<Graph> {
    let cfg: Config = toml::from_str(&self.text)?;
    let mut specs = HashMap::new();
    for spec in cfg.graphs {
        ensure!(
            !self.registry.contains_key(&spec.name),
            "图名与节点类型冲突"
        );
        ensure!(specs.insert(spec.name.clone(), spec).is_none(), "重复图名");
    }
    let main = specs.get(&cfg.main).context("找不到主图")?;
```

左边的 Config 告诉解析器要生成什么类型。对应定义在 [config.rs](src/config.rs)。

```text
Config
├─ main = "Example"
└─ graphs 是一个列表
   └─ GraphSpec，name = "Example"
      ├─ inputs       → Boundary   { name: "in",  cap: 1, ports: ["a:inp"] }
      ├─ outputs      → Boundary   { name: "out", cap: 1, ports: ["b:out"] }
      ├─ nodes        → NodeSpec   { name: "a", ty: "Transport", cloned: Some(2), ... }
      │                 NodeSpec   { name: "b", ty: "Reorder",   cloned: None, ... }
      └─ connections  → Connection { cap: 1, ports: ["a:out", "b:inp"] }
```

- `Vec<...>` 表示可以有多项。Boundary 描述图边界，需要名字供外界访问。Connection 只在图内接线，不需要对外起名。
- `#[derive(Deserialize)]` 让 serde 生成从配置数据构造结构体的逻辑。
- `#[serde(default)]` 让省略的 inputs、outputs、connections 各自成为空列表。后续建图仍会检查节点声明的端口是否接好。
- `#[serde(deny_unknown_fields)]` 让 Config、GraphSpec、Boundary 和 Connection 拒绝不认识的字段。
- NodeSpec 的 `#[serde(flatten)]` 将额外字段收进 args 表，供创建函数读取。例如把 cloned 拼错，拼错的字段可能进入 args，真正的 cloned 仍为 None。当前内置创建函数不会使用这些额外参数。

现在把循环代入本例：

```text
cfg.main                  = "Example"
cfg.graphs                = [一份名为 Example 的 GraphSpec]
specs 最初                = {}
第一轮 spec.name          = "Example"
registry 有 Example 吗？  = 没有，通过第一次 ensure!
插入前这个键有旧值吗？    = 没有，insert 返回 None，第二次检查通过
specs 最终                = { "Example" → 那份 GraphSpec }
main                      = 借用上面那份 GraphSpec
```

`ensure!(条件, 错误信息)` 可以先读成「条件为假就立即返回错误」。为什么排除同名？后面看到一个 `ty`，需要能判断它是注册过的普通节点，还是配置里定义的子图。

`insert(...).is_none()` 做了两件事。先插入，随后检查返回的旧值。没有旧值说明第一次出现；有旧值说明重复，整个建图立即失败。后面检查重复接线时还会看到这个写法。

`specs.get(...)` 得到 Option。`.context("找不到主图")?` 在查到时交出引用，在查不到时把 None 转成带说明的错误并返回。至此还没有创建任何通道。

<a id="step-8-4"></a>

### 8.4 为什么建图先造 Q1 和 Q3，中间的 Q2 去哪了

[src/graph.rs 第 229～245 行](src/graph.rs#L229-L245)

```rust
    let mut graph = Graph::default();
    let mut boundary = Ports::default();
    for b in &main.inputs {
        ensure!(b.cap > 0, "容量必须大于零");
        let (tx, rx) = bounded(b.cap);
        graph.inputs.insert(b.name.clone(), tx);
        boundary.inputs.insert(b.name.clone(), rx);
    }
    for b in &main.outputs {
        ensure!(b.cap > 0, "容量必须大于零");
        let (tx, rx) = bounded(b.cap);
        graph.outputs.insert(b.name.clone(), rx);
        boundary.outputs.insert(b.name.clone(), tx);
    }
    self.expand(main, &specs, boundary, &mut graph.jobs, &mut Vec::new())?;
    Ok(graph)
}
```

前两行的 `default()` 分别创建空 Graph 和空 Ports。把 graph 想成留给调用者的东西，把 boundary 想成暂时保管图内把手的地方。后者的结构和一个节点的 Ports 相同。

**第一轮，读 main.inputs。** 这里的循环变量 b 是一条 Boundary 配置，和名叫 b 的 Reorder 没关系。把它在脑子里改名叫 boundary_spec 就更好读了。

```text
b.name = "in"    b.cap = 1    b.ports = ["a:inp"]

(tx1, rx1) = bounded(1)
graph.inputs["in"]    ← tx1      调用者用它向图中发
boundary.inputs["in"] ← rx1      稍后交给 a，让 a 从图入口收
```

**第二轮，读 main.outputs。** 从外面看，我们想拿到结果，所以这次给外面的是接收把手。

```text
b.name = "out"   b.cap = 1    b.ports = ["b:out"]

(tx3, rx3) = bounded(1)
graph.outputs["out"]    ← rx3    调用者用它收结果
boundary.outputs["out"] ← tx3    稍后交给 b，让 b 发到图出口
```

暂停，检查一下。`graph.jobs` 仍然是空的。两轮循环只看了图边界，`connections` 还完全没读。Q2 的创建位置在 8.7 的第三次接线。

最后一行调用 expand。它只返回 `Result<()>`，那它做出来的节点怎么带回去？看参数里的 `&mut graph.jobs`。这是直接借给它修改的同一份列表，往 jobs 里追加，graph.jobs 就跟着变。

[src/graph.rs 第 249～256 行](src/graph.rs#L249-L256)

```rust
fn expand(
    &self,
    spec: &GraphSpec,
    specs: &HashMap<String, GraphSpec>,
    mut boundary: Ports,
    jobs: &mut Vec<Job>,
    stack: &mut Vec<String>,
) -> Result<()> {
```

| 形参 | 本次传入 | 阅读时怎么理解 |
|---|---|---|
| &self | 当前 Builder | 借用注册表，查类型和创建函数 |
| spec | main | 本次正在处理的 Example |
| specs | &specs | 所有图，遇到子图时查找 |
| mut boundary | 刚才装有 rx1、tx3 的 Ports | 拿走这份 Ports，可以把里面的把手移出来 |
| jobs | &mut graph.jobs | 往最终清单添加工作 |
| stack | &mut Vec::new() | 初始为空，记录当前正在展开的图名 |

注意 `mut boundary` 和 `&mut graph.jobs` 的区别。前者把整个值交进来，后者允许函数修改调用者保留的值。expand 结束后，build 只需返回已经装好 jobs 的 graph。

### 8.5 expand 的第一趟循环，只认识端口，暂时不接线

[src/graph.rs 第 257～267 行](src/graph.rs#L257-L267)

```rust
ensure!(!stack.contains(&spec.name), "递归子图 {}", spec.name);
stack.push(spec.name.clone());
let mut valid = HashMap::new();
let mut layouts = Vec::new();
let mut names = HashSet::new();
for node in &spec.nodes {
    ensure!(
        !node.name.contains(':') && names.insert(&node.name),
        "非法或重复节点 {}",
        node.name
    );
```

stack 最初是空的，检查通过后变成 `["Example"]`。递归问题先留到 8.12。这里另外准备了三个空容器，边走边填。names 是集合，插入一个从未出现过的名字会返回 true，重复插入返回 false。节点名中不允许冒号，因为后面要用冒号隔开节点名和端口名。

[src/graph.rs 第 268～290 行](src/graph.rs#L268-L290)

```rust
    let (ins, outs) = if let Some(entry) = self.registry.get(&node.ty) {
        (entry.inputs.clone(), entry.outputs.clone())
    } else {
        let sub = specs
            .get(&node.ty)
            .with_context(|| format!("未知节点类型 {}", node.ty))?;
        (
            sub.inputs.iter().map(|b| b.name.clone()).collect(),
            sub.outputs.iter().map(|b| b.name.clone()).collect(),
        )
    };
    for (keys, is_input) in [(&ins, true), (&outs, false)] {
        for key in keys {
            ensure!(
                valid
                    .insert(format!("{}:{key}", node.name), is_input)
                    .is_none(),
                "重复端口 {key}"
            );
        }
    }
    layouts.push((ins, outs));
}
```

第一轮 node 是 a。用 `node.ty` 也就是 Transport 查注册表，得到 `ins = ["inp"]` 和 `outs = ["out"]`。这里 clone 的是端口**名字**，还没有拿到任何队列把手。else 分支只在类型没注册时尝试查子图。

下面那层双循环，把一次看起来很抽象的操作分成两步：

```text
第一次   keys = ["inp"]   is_input = true
         key = "inp"     拼出 "a:inp"    valid 插入 "a:inp" → true

第二次   keys = ["out"]   is_input = false
         key = "out"     拼出 "a:out"    valid 插入 "a:out" → false
```

最后 `layouts.push((ins, outs))` 记住 a 以后要领哪些口。第二轮对 b 做同样的事情。循环完成时，桌上有三份记录。

```text
names   = { "a", "b" }
layouts = [ (["inp"], ["out"]),       对应 spec.nodes[0]，也就是 a
            (["inp"], ["out"]) ]      对应 spec.nodes[1]，也就是 b
valid   = { "a:inp": true,  "a:out": false,
            "b:inp": true,  "b:out": false }
```

为什么保留两份端口信息？给出 `"a:out"` 要查它的方向，用 valid 很方便。给出节点 a 要找它应该领取的全部端口，直接拿 layouts 里对应的一行就行。

**容易读反的地方**：`valid.get("a:out")` 返回 `Some(&false)`，可以正常接线，方向是输出。`valid.get("a:xxx")` 返回 None，才表示未知端口。

### 8.6 从 expand 跳进 connect 之前，先看调用方到底传了什么

[src/graph.rs 第 291～310 行](src/graph.rs#L291-L310)

```rust
let mut wiring = Wiring::default();
for b in &spec.inputs {
    let mut end = Ports::default();
    end.inputs.insert(
        b.name.clone(),
        boundary.inputs.remove(&b.name).context("重复图输入")?,
    );
    wiring.connect(&b.ports, b.cap, end, jobs, &valid)?;
}
for b in &spec.outputs {
    let mut end = Ports::default();
    end.outputs.insert(
        b.name.clone(),
        boundary.outputs.remove(&b.name).context("重复图输出")?,
    );
    wiring.connect(&b.ports, b.cap, end, jobs, &valid)?;
}
for c in &spec.connections {
    wiring.connect(&c.ports, c.cap, Ports::default(), jobs, &valid)?;
}
```

先把此处出现的四个容器分开。它们寿命和用途都不同。拿 rx1 举例，每一步都在搬同一个把手。

```text
boundary.inputs["in"]     整张图的边界，用图入口名查找
       │ remove("in")
       ▼
end.inputs["in"]          只装本次要接的这一条边界
       │ 作为参数传入，函数里面叫 outside
       ▼
wiring.readers["a:inp"]   接完线，改用完整端口名保管
       │ take("a", ...)
       ▼
ports.inputs["inp"]       交给节点后，节点只用自己的局部名字
```

这一路没有从 Q1 取出一条消息。`remove` 从字典里取出的是**接收把手**。真正读取消息是第九章才会遇到的 `recv_any().await`。

为什么为每个 b 新建一个 end？假如整张图有十个入口，这一次 connect 只处理其中一个。先从 boundary 移走对应把手，装进空 end，再传进去。下一次换新的 end。倘若重复声明同名入口，第二次 remove 就拿不到值，context 会报告重复图输入。

本例三个 for 各执行一次。忽略借用符号，用具体值写出三次调用：

```text
第①次   connect(["a:inp"],          1, 带 rx1 的 end, jobs, valid)
第②次   connect(["b:out"],          1, 带 tx3 的 end, jobs, valid)
第③次   connect(["a:out","b:inp"],  1, 空 Ports,      jobs, valid)
```

最重要的区别是第三次。两个端口都在图内，外界没有提供任何把手。现在去看同一段 connect 代码怎样分别处理这三种输入。

<a id="step-8-7"></a>

### 8.7 connect 慢动作，给每个局部变量填上实际值

[src/graph.rs 第 135～149 行](src/graph.rs#L135-L149)

```rust
#[derive(Default)]
struct Wiring {
    readers: HashMap<String, Receiver>,
    writers: HashMap<String, Sender>,
}

impl Wiring {
    fn connect(
        &mut self,
        names: &[String],
        cap: usize,
        mut outside: Ports,
        jobs: &mut Vec<Job>,
        valid: &HashMap<String, bool>,
    ) -> Result<()> {
```

`self` 在这里是 Wiring。每次调用都修改同一个 Wiring，所以第一次的接线记录会保留到第二次、第三次。相反，下面的 sources 和 targets 每次都从空列表开始。

#### 第一步，分清谁发谁收

[src/graph.rs 第 150～161 行](src/graph.rs#L150-L161)

```rust
ensure!(cap > 0, "容量必须大于零");
let mut sources = Vec::new();
let mut targets = Vec::new();
for name in names {
    match valid
        .get(name)
        .with_context(|| format!("未知端口 {name}"))?
    {
        true => targets.push(name),
        false => sources.push(name),
    }
}
```

想象你站在箭头中间。箭头从节点的**输出口**出发，所以输出口放入 sources。箭头指向节点的**输入口**，所以输入口放入 targets。valid 里的布尔值回答「是不是节点输入口」。

例如第三次，先查 `a:out`，得到 false，加入 sources。再查 `b:inp`，得到 true，加入 targets。数组里两个名字交换位置也没有影响。方向来自注册时声明的端口类型。

#### 第二步，取出边界把手，再检查两头是否齐全

[src/graph.rs 第 162～173 行](src/graph.rs#L162-L173)

```rust
let input = outside.inputs.drain().next().map(|(_, v)| v);
let output = outside.outputs.drain().next().map(|(_, v)| v);
ensure!(!targets.is_empty() || output.is_some(), "缺少接收端");
ensure!(!sources.is_empty() || input.is_some(), "缺少发送端");
ensure!(
    input.is_none() || sources.is_empty(),
    "图输入只能连接节点输入"
);
ensure!(
    output.is_none() || targets.is_empty(),
    "图输出只能连接节点输出"
);
```

把 `outside.inputs.drain().next().map(|(_, v)| v)` 拆开，只看第一次调用：

```text
outside.inputs        = { "in" → rx1 }
drain()               = 清空字典，并让我们能逐个取走原来的键值对
next()                = Some(("in", rx1))
map(|(_, v)| v)       = Some(rx1)      丢掉名字，留下把手
```

如果字典为空，next 就给 None，map 也得到 None。这里敢只拿第一项，是因为上一节的 end 每次至多装一条边界。Rust 里 `_` 表示这个位置的值不需要使用。

现在有四个局部变量。前两个是节点端口名，后两个是外界已提供的通道把手，别混在一起数。

| 哪次调用 | sources | targets | input | output |
|---|---|---|---|---|
| ① 图入口 | [] | [a:inp] | Some(rx1) | None |
| ② 图出口 | [b:out] | [] | None | Some(tx3) |
| ③ 图内连接 | [a:out] | [b:inp] | None | None |

初学时最容易卡在这里。**input 里放的是接收端 rx1，为什么它可以证明有人发送？** 回到 8.4。能够传入 rx1，是因为 build 已经把同一队列的 tx1 留给了图外调用者。这个接收把手代表一条已经从外面接进来的通道。同理，output 里的 tx3 对面已经有图外的 rx3。

把四条 ensure 译成四个问题。`!` 表示取反，`||` 表示两边至少一个成立。

| 要检查的条件 | 用普通话读 |
|---|---|
| targets 非空，或者有 output | 终点在哪里？至少有一个节点接收，或者已经通到图出口。 |
| sources 非空，或者有 input | 起点在哪里？至少有一个节点发送，或者已经从图入口接进来。 |
| input 为空，或者 sources 为空 | 如果接的是图入口，列表中就不能再放节点输出口。 |
| output 为空，或者 targets 为空 | 如果接的是图出口，列表中就不能再放节点输入口。 |

试着把第三次连接改成只有 `["a:out"]`。它有来源，却没有目标，也没提供图出口，第一条检查就会报「缺少接收端」。如果写成 `["a:out", "b:xyz"]`，更早在查 valid 时就会报「未知端口 b:xyz」。

#### 第三步，选出实际使用的把手

[src/graph.rs 第 174～192 行](src/graph.rs#L174-L192)

```rust
    let (tx, rx) = bounded(cap);
    let writer = output.unwrap_or(tx);
    for name in sources {
        ensure!(
            self.writers.insert(name.clone(), writer.clone()).is_none(),
            "重复接线 {name}"
        );
    }
    if !targets.is_empty() {
        let receivers = distribute(input.unwrap_or(rx), targets.len(), cap, jobs);
        for (name, reader) in targets.into_iter().zip(receivers) {
            ensure!(
                self.readers.insert(name.clone(), reader).is_none(),
                "重复接线 {name}"
            );
        }
    }
    Ok(())
}
```

先记一个读法。`option.unwrap_or(备用值)` 在 Some 时取里面的值，在 None 时取备用值。这里第 174 行已经无条件创建了新通道，后面的选择决定哪些把手会被留下来。

**调用①，入口 in 接 a:inp。** 代入第一行表格。把本次临时通道叫作 X。

```text
(tx, rx) = (txX, rxX)
writer   = None.unwrap_or(txX) = txX
sources  = []                       没有节点输出口，写入 writers 的循环执行 0 次
targets  = ["a:inp"]                要给一个节点输入口分配把手
选用接收端 = Some(rx1).unwrap_or(rxX) = rx1
receivers = distribute(rx1, 1, 1, jobs) = [rx1]
zip 配对  = [("a:inp", rx1)]
```

结果是 `readers["a:inp"] = rx1`。txX 没有交给任何节点，rxX 没被选中。临时通道 X 没有保留下来。如果误用了 rxX，图外往 tx1 发的信就永远到不了 a。

**调用②，b:out 接出口 out。** 这次临时通道叫作 Y。注意下面哪里跳过了整个 if。

```text
(tx, rx) = (txY, rxY)
writer   = Some(tx3).unwrap_or(txY) = tx3
sources  = ["b:out"]                循环一次
writers["b:out"] = tx3.clone()
targets  = []                       整个 if !targets.is_empty() 跳过
```

为什么不交给某个节点接收端？因为这段线的终点就是图外的 rx3，已经保存在 graph.outputs。临时通道 Y 也没有留下来。`writer.clone()` 复制发送把手，局部 writer 离开作用域时，字典中的副本仍能向 Q3 发送。

**调用③，a:out 接 b:inp。** 这次新通道正是我们一直在等的 Q2。

```text
(tx, rx) = (tx2, rx2)
writer   = None.unwrap_or(tx2) = tx2
sources  = ["a:out"]                writers["a:out"] = tx2.clone()
targets  = ["b:inp"]
选用接收端 = None.unwrap_or(rx2) = rx2
receivers = distribute(rx2, 1, 1, jobs) = [rx2]
zip 配对  = [("b:inp", rx2)]         readers["b:inp"] = rx2
```

回到本章开头的提问。**第 174 行造出配对的 tx2 和 rx2，第 178 行把 tx2 的副本交给 a:out，第 186 行把 rx2 交给 b:inp。** 这三行合起来完成了 a 到 b 的连接。此时把手还暂存在 Wiring 里。

`zip` 可以想象成把两列按行贴在一起。左列是目标端口名，右列是接收把手，第一行对第一行，第二行对第二行。`insert(...).is_none()` 要求每个完整端口名首次出现，防止同一个端口被两条独立的线反复接入。

#### 第四步，合上源码，核对三次调用的累计结果

| 时刻 | wiring.readers | wiring.writers | jobs 长度 |
|---|---|---|---:|
| 开始 | 空 | 空 | 0 |
| ① 后 | a:inp → rx1 | 空 | 0 |
| ② 后 | a:inp → rx1 | b:out → tx3 | 0 |
| ③ 后 | a:inp → rx1，b:inp → rx2 | b:out → tx3，a:out → tx2 | 0 |

按实际创建顺序，五次 bounded 依次创建 Q1、Q3、X、Y、Q2。每次目标数都不超过 1，所以 distribute 没有额外建通道。最终参与传输的是 Q1、Q2、Q3。**只有 basic.toml 这个例子是这个数量。**

再做一次检查。tx1 和 rx3 为什么不在这两本字典里？因为 Wiring 负责节点端口，这两个把手从一开始就留在 Graph 里等示例拿走。

### 8.8 check_cycles 怎样从四个端口看出 a 在 b 上游

三个接线循环结束后，[第 311 行](src/graph.rs#L311) 调用 check_cycles。它要回答的问题是「从某个节点出发，一直沿箭头往前走，有没有可能走回它自己？」有就叫环，引擎会拒绝这张图。

[src/graph.rs 第 335～350 行](src/graph.rs#L335-L350)

```rust
fn check_cycles(spec: &GraphSpec, valid: &HashMap<String, bool>) -> Result<()> {
    let mut deps: HashMap<_, HashSet<_>> = spec
        .nodes
        .iter()
        .map(|n| (n.name.as_str(), HashSet::new()))
        .collect();
    for conn in &spec.connections {
        let owner = |s: &String| s.split(':').next().unwrap().to_owned();
        for target in conn.ports.iter().filter(|s| valid[*s]) {
            for source in conn.ports.iter().filter(|s| !valid[*s]) {
                deps.get_mut(owner(target).as_str())
                    .unwrap()
                    .insert(owner(source));
            }
        }
    }
```

先做一个小翻译。`HashMap<_, HashSet<_>>` 的下划线让编译器推断类型。外层字典按节点名查找，内层集合保存它直接依赖哪些上游节点。同一上游出现多次，集合也只记一次。

```text
遍历 spec.nodes，给每个节点一份空集合
deps = { "a": {}, "b": {} }

遍历 spec.connections，只有 ["a:out", "b:inp"]
filter(|s| valid[*s])     留下输入口 "b:inp"，它是 target
filter(|s| !valid[*s])    留下输出口 "a:out"，它是 source
owner("b:inp") = "b"     按冒号切开，取第一段
owner("a:out") = "a"
deps.get_mut("b")         拿到 b 那份集合的可修改引用
insert("a")               在 b 的集合里记下直接上游 a
deps = { "a": {}, "b": {"a"} }
```

为什么看到 a → b，却写进 b 的集合？因为这里每一行回答「我前面有谁」。读作「b 前面有 a」就顺了。`owner("x:out:0")` 也只取第一段 x，所以多段端口名不会被当成节点名。前面 connect 已检查端口存在，valid 也来自本图节点，这些检查为这里按键索引和 unwrap 提供了前提。

[src/graph.rs 第 351～363 行](src/graph.rs#L351-L363)

```rust
    while !deps.is_empty() {
        let ready = deps
            .iter()
            .find(|(_, parents)| parents.is_empty())
            .map(|(&name, _)| name)
            .ok_or_else(|| anyhow!("图中存在环"))?;
        deps.remove(ready);
        for parents in deps.values_mut() {
            parents.remove(ready);
        }
    }
    Ok(())
}
```

这一段只在纸上划名字。先找一行上游集合为空的节点 ready，把这一行删掉，再从每一行的上游集合里划掉 ready。两个 remove 做的事情不同。

| 动作 | a 的上游 | b 的上游 | 解释 |
|---|---|---|---|
| 初始 | 空 | {a} | 可以先划掉 a |
| deps.remove("a") | 整行已删 | {a} | 只删了 a 自己那一行 |
| parents.remove("a") | 整行已删 | 空 | b 不再依赖表中任何节点 |
| 下一轮删 b | 整行已删 | 整行已删 | deps 为空，检查通过 |

换成 a → b → a，两行分别是 `a: {b}` 和 `b: {a}`。字典还没空，find 却找不到一行上游为空的记录，`ok_or_else` 就构造「图中存在环」错误。即使前面还能划掉几个无关节点，最后留下一个圈也会失败。

这就是拓扑排序中逐步移除入度为零节点的思路。入度可以先理解为指向它的边数，这里只关心有没有上游。这里没有保存排序结果。**它既不会删除真实节点，也不会要求运行时 a 全部做完后 b 才能启动。** 第九章里 b 完全可能最先跑起来。

<a id="step-8-9"></a>

### 8.9 Wiring::take 给 a 和 b 分别发放把手

[src/graph.rs 第 193～214 行](src/graph.rs#L193-L214)

```rust
fn take(&mut self, name: &str, inputs: &[String], outputs: &[String]) -> Result<Ports> {
    let mut ports = Ports::default();
    for key in inputs {
        let full = format!("{name}:{key}");
        ports.inputs.insert(
            key.clone(),
            self.readers
                .remove(&full)
                .with_context(|| format!("未接线 {full}"))?,
        );
    }
    for key in outputs {
        let full = format!("{name}:{key}");
        ports.outputs.insert(
            key.clone(),
            self.writers
                .remove(&full)
                .with_context(|| format!("未接线 {full}"))?,
        );
    }
    Ok(ports)
}
```

从 [expand 第 312～313 行](src/graph.rs#L312-L313) 回到这里。`spec.nodes.iter().zip(layouts)` 把节点和第 8.5 节保存的端口列表按位置配对。第一对是 a 与它的端口列表。把参数写实：

```text
name = "a"     inputs = ["inp"]     outputs = ["out"]
ports = 空的 Ports

输入循环
  key = "inp"
  full = "a:inp"
  wiring.readers.remove("a:inp") → Some(rx1)
  ports.inputs.insert("inp", rx1)

输出循环
  key = "out"
  full = "a:out"
  wiring.writers.remove("a:out") → Some(tx2)
  ports.outputs.insert("out", tx2)
```

第一轮结束时，a 拿到自己的 Ports。再走一轮 b，过程完全一样，换成 rx2 和 tx3。

| 调用后 | Wiring 还保管哪些把手 | 本次返回的 Ports |
|---|---|---|
| take("a", …) | b:inp → rx2，b:out → tx3 | inputs["inp"] → rx1，outputs["out"] → tx2 |
| take("b", …) | 空 | inputs["inp"] → rx2，outputs["out"] → tx3 |

这里解释了三个看似相近的错误。写了一个根本不存在的端口名，connect 查 valid 报「未知端口」。同一个口接了两次，connect 插入 Wiring 时会报「重复接线」。如果直接删掉整行 connections，两个边界仍能接好，但 take 给 a 领取 out 时字典里没有它，就会报「未接线 a:out」。

换个角度看，为什么节点内部只用写 `ports.inputs["inp"]`？因为 take 在放入节点自己的字典时把键从 full 换回了 key。以后即使把 a 改名成 worker，只要配置里的完整端口名一同更改，Transport 的实现仍然可以保持原样。

<a id="step-8-10"></a>

### 8.10 为什么 take 只调用两次，最后却有三个 Job

[src/graph.rs 第 312～331 行](src/graph.rs#L312-L331)

```rust
for (node, (ins, outs)) in spec.nodes.iter().zip(layouts) {
    let ports = wiring.take(&node.name, &ins, &outs)?;
    let count = node.cloned.unwrap_or(1);
    ensure!(count > 0, "cloned 必须大于零");
    for index in 0..count {
        if let Some(entry) = self.registry.get(&node.ty) {
            let actor =
                (entry.factory)(node).with_context(|| format!("创建 {}", node.name))?;
            jobs.push(Job::Node(
                format!("{}#{}", node.name, index),
                actor,
                ports.clone(),
            ));
        } else {
            self.expand(&specs[&node.ty], specs, ports.clone(), jobs, stack)?;
        }
    }
}
stack.pop();
Ok(())
```

先用手指找两对大括号。外层 for 遍历配置节点，内层 for 遍历这个节点要求的实例。**领取把手在外层，创建 Actor 和复制把手在内层。** 如果把 take 放到内层，a#0 已经把字典中的把手移走，a#1 再取就会报未接线。

| 外层 node | count 的计算 | 内层 index | factory 当场创建 | jobs 新增 |
|---|---|---:|---|---|
| a | Some(2).unwrap_or(1) → 2 | 0 | 第一个 Transport | a#0 |
| 仍然是 a | 沿用 2 | 1 | 第二个 Transport | a#1 |
| b | None.unwrap_or(1) → 1 | 0 | next 为 0，waiting 为空的 Reorder | b#0 |

`0..2` 包含 0 和 1，不含 2。显式写 `cloned = 0` 时会被检查挡住。`(entry.factory)(node)` 先取出字段里的函数，再以 node 为参数调用它。若创建失败，with_context 会加上「创建 a」之类的信息。

再看三种经常被混为一谈的操作：

| 代码 | 新增的东西 | 仍然共享的东西 |
|---|---|---|
| `(entry.factory)(node)` | 一个独立 Actor | 本例的两个 Transport 没有可变状态需要共享 |
| `ports.clone()` | 一份端口字典及其中的把手副本 | 每个把手仍指向原来的底层队列 |
| `jobs.push(...)` | 清单里的一项待执行工作 | 全部工作都写进 graph.jobs |

因此 a#0 和 a#1 有各自的 Ports，却只能从同一个 Q1 取走消息。某封信一旦被取走，另一实例就取不到它了。没有任何一步复制了队列里的信。

**反过来推一遍**。如果 b 也设置 `cloned = 2`，两次 factory 会创建两份独立的 next 和 waiting。假设 b#0 取走 0，b#1 取走 1。b#0 发出 0，b#1 仍在等自己的 0。即使整张图从未丢消息，这个实例也可能在关闭时报告缺号。这就是为什么需要全局排序时，本例只用一个 b。

最后 stack.pop() 把 Example 从当前展开路径里移走。expand 返回，build 返回 graph。核对 8.1 的答题纸，此时 Wiring、layouts、valid 都已经完成使命。今后发送每一封信时，无需再查一次 TOML 或重新执行 connect。

### 8.11 支线一，两个接收者什么时候各得一份

[src/graph.rs 第 126～133 行](src/graph.rs#L126-L133)

```rust
fn distribute(rx: Receiver, count: usize, cap: usize, jobs: &mut Vec<Job>) -> Vec<Receiver> {
    if count == 1 {
        return vec![rx];
    }
    let (senders, receivers) = (0..count).map(|_| bounded(cap)).unzip();
    jobs.push(Job::Broadcast(rx, senders));
    receivers
}
```

先代入本例。connect 处理 a:inp 时，targets 里只有一个名字，即使 a 有两个实例，`count` 在这里仍是 1。于是直接返回 `vec![rx1]`。这个 count 来自 `targets.len()`，和 8.10 的 `node.cloned` 是两个不同的数字。

现在假设一条连接的 ports 改成 `["s:out", "x:inp", "y:inp"]`。只看这一条线，其他端口假设已经接好。此时目标数为 2。逐步展开第 130 行：

```text
(0..2).map(...)  建两次队列 → [(txX, rxX), (txY, rxY)]
unzip()          把每对的左、右项分别收集
senders   = [txX, txY]
receivers = [rxX, rxY]
jobs.push(Broadcast(原来的 rx, [txX, txY]))
返回 [rxX, rxY]，由 connect 的 zip 分给 x:inp 和 y:inp
```

```text
                                             ┌─ txX → [X] → rxX → x
s → tx → [共用的上游队列] → rx → Broadcast ──┤
                                             └─ txY → [Y] → rxY → y
```

这里产生一个额外的工作，它会主动把同一封信向两个下游各发送一次。只有等第九章启动后，它才开始复制和发送消息。相反，若有两个来源、一个目标，connect 会给两个来源各一份 writer 的副本，消息汇入同一队列，单个接收者逐封取走。

记一个判断方法。先看一条连接列出了几个不同的目标口，决定要不要广播。再看每个目标节点有几个实例，决定有几个实例共享该口的接收队列。两种机制可以同时存在。

### 8.12 支线二，expand 为什么还会调用自己

假设我们想把 a 包进一张叫 Pass 的小图，大图仍然有 b。下面是完整的替代配置，用来理解子图。原 basic.toml 不需要改动。

```toml
main = "Example"

[[graphs]]
name = "Example"
inputs = [{ name = "in", cap = 1, ports = ["c:enter"] }]
outputs = [{ name = "out", cap = 1, ports = ["b:out"] }]
nodes = [
    { name = "c", ty = "Pass" },
    { name = "b", ty = "Reorder" },
]
connections = [{ cap = 1, ports = ["c:leave", "b:inp"] }]

[[graphs]]
name = "Pass"
inputs = [{ name = "enter", cap = 1, ports = ["a:inp"] }]
outputs = [{ name = "leave", cap = 1, ports = ["a:out"] }]
nodes = [{ name = "a", ty = "Transport", cloned = 2 }]
```

从外面看 c 是一个有 enter、leave 两个口的盒子。打开盒子才看到 a。跟着 [查找类型](src/graph.rs#L268-L278) 和 [递归调用](src/graph.rs#L325-L327) 走一遍：

1. 展开 Example，stack 变成 `["Example"]`。registry 里没有 Pass，specs 里找到了它。读取 Pass 的边界名，登记 `c:enter` 为输入、`c:leave` 为输出。
2. 父图接线，take 给 c 的 Ports 填入 `inputs["enter"] = rx1` 和 `outputs["leave"] = tx2`。
3. 没有 Pass 对应的普通创建函数，于是把这份 Ports 的副本作为 boundary，调用 `expand(Pass, ...)`。传下去的 jobs 和 stack 仍然是原来的两份列表。
4. stack 变成 `["Example", "Pass"]`。子图有自己新建的 valid 和 Wiring。它从 boundary 取出 rx1 给 a:inp，取出 tx2 给 a:out，接着加入 a#0 和 a#1。
5. 子图 pop 后返回父图，stack 又是 `["Example"]`。父图接着加入 b#0，最后再 pop。

因此，没有一个叫 c 的任务先收一次再转发一次。c 表示一组展开规则，最终实际执行的还是 a#0、a#1、b#0。子图入口沿用父图交下来的把手。

如果 Pass 内部又把 Example 当成子图，第三次进入 expand 会发现 Example 已经在当前 stack 中，立即报递归子图。两处防循环检查可以这样区分：

| 问题 | 看哪个结构 | 什么时候发现 |
|---|---|---|
| 图定义一层包含一层，能不能展开完？ | stack 记录当前包含路径 | 进入 expand 时 |
| 同一张图里的箭头会不会绕回起点？ | deps 记录节点的直接上游 | 接线之后的 check_cycles |

第八章到这里结束。停下来做一个小检查。**现在 Q1、Q2、Q3 各有几封信？** 都是零。我们用了一整章，做的事情仅仅是把每个把手放到正确的位置。

## 9. 按下 start 之后，谁在运行，谁在等谁

[9.3 启动任务](#step-9-3) · [9.7 逐步追踪三封信](#step-9-7) · [9.8 关闭通道](#step-9-8) · [9.11 追踪错误](#step-9-11)

这一章再打开 [examples/graph.rs](examples/graph.rs)。第八章解决了「信可以从哪里走到哪里」，现在要回答「谁负责动手把信从一个队列搬到下一个队列」。

如果你只能记住本章的一句话，就记住：**沿着通道走的是消息，沿着任务句柄返回的是完成结果。** 打印的 10 是从 output 收到的，`handle` 等到的是图有没有运行成功。

### 9.1 先分清两张图，消息往哪走，谁负责等任务

第一张图在第八章已经画过。它回答「12 从哪儿来」。

```text
                    ┌─ a#0 ─┐
send → Q1 ──────────┤       ├─→ Q2 → b#0 → Q3 → receive
                    └─ a#1 ─┘
```

第二张图才是这章的重点。它回答「b#0 退出以后谁知道」。下面的缩进表示等待关系。

```text
main 里的 tokio::join!
├─ send                    发送循环的结果
├─ receive                 打印循环的结果
└─ handle                  等待图的管理任务
   └─ 管理任务里的 JoinSet
      ├─ 等待 a#0 的 Job::run → drive → Transport::exec
      ├─ 等待 a#1 的 Job::run → drive → Transport::exec
      └─ 等待 b#0 的 Job::run → drive → Reorder::exec
```

第一张图里看不到管理任务，因为管理任务不经手消息。第二张图里 a 和 b 是并列的，因为管理任务分别启动它们。**b 需要等 a 发来下一封信，并不需要等 a 的整个任务退出。** 这是理解流水线并发的关键。

### 9.2 回到 main，第 6～8 行各自改变了什么

[examples/graph.rs 第 6～8 行](examples/graph.rs#L6-L8)

```rust
let input = graph.input("in").expect("图缺少 in");
let output = graph.output("out").expect("图缺少 out");
let handle = graph.start();
```

[src/graph.rs 第 105～111 行](src/graph.rs#L105-L111)

```rust
impl Graph {
    pub fn input(&mut self, name: &str) -> Option<Sender> {
        self.inputs.remove(name)
    }
    pub fn output(&mut self, name: &str) -> Option<Receiver> {
        self.outputs.remove(name)
    }
```

把 8.1 的答题纸拿出来，跟着代码划掉被移走的东西。

| 执行位置 | graph.inputs | graph.outputs | main 手里多了什么 |
|---|---|---|---|
| build 刚返回 | in → tx1 | out → rx3 | graph |
| input("in") 之后 | 空 | out → rx3 | input 持有 tx1 |
| output("out") 之后 | 空 | 空 | output 持有 rx3 |
| start() 返回后 | graph 已被消耗 | 同左 | handle |

`&mut self` 让 input、output 可以修改图中保存的字典，同时 graph 仍在调用者手里。`start(self)` 接走 graph 本身。现在即使你想再调用一次 `graph.output("out")`，Rust 也会在编译时提示 graph 已经被移动。

`remove` 会返回 Option。示例里 `expect` 遇到缺口会 panic，所以如果配置把入口改名为 frames，而示例仍然取 in，程序就会在 start 之前停下。此时任何节点都还没有机会运行。

<a id="step-9-3"></a>

### 9.3 start 看起来没有 await，为什么图能自己跑起来

[src/graph.rs 第 112～123 行](src/graph.rs#L112-L123)

```rust
pub fn start(self) -> JoinHandle<Result<()>> {
    tokio::spawn(async move {
        let mut tasks = JoinSet::new();
        for job in self.jobs {
            tasks.spawn(job.run());
        }
        while let Some(done) = tasks.join_next().await {
            done??;
        }
        Ok(())
    })
}
```

先遮住中间，只看最外层：

```rust
pub fn start(self) -> JoinHandle<Result<()>> {
    tokio::spawn(async move {
        // 管理任务稍后执行这里的代码
        Ok(())
    })
}
```

`start` 是一个普通函数。它调用 `tokio::spawn`，把一个异步任务提交给 Tokio，并把返回的 JoinHandle 直接交给 main。`async move` 使任务能拥有自己需要的 jobs，即使 start 返回，任务也可以继续使用它们。

把执行过程画成两列。两列内部各自从上到下读，横向没有严格的一一对应时间。

```text
main 这边                                 管理任务这边
调用 graph.start()
  └─ spawn 提交管理任务 ──────────────────► 获得运行机会后开始
拿到 handle，继续往下走                    建立 JoinSet
构造 send 和 receive                       逐个提交三个 Job
进入 join!                                 等哪个 Job 先结束
  ├─ 推进 send
  ├─ 推进 receive
  └─ 等 handle ◄───────────────────────── 管理任务返回结果
```

管理任务可能在 main 准备发送工作时已经运行，也可能稍晚才运行。main 不需要等它完成初始化。因为通道早在 build 时就存在，send 如果先运行，可以先把一封信放进 Q1。

这里有三个相似的写法，建议停一下，分别判断它们有没有把工作提交给 Tokio。

| 写法 | 执行到这句话时发生什么 |
|---|---|
| `let send = async move { ... };` | 创建一个将来可以推进的计算，循环还没跑 |
| `let handle = tokio::spawn(async move { ... });` | 把一个独立任务交给 Tokio 调度，拿到句柄 |
| `tokio::join!(send, receive, handle)` | 在当前任务中轮流推进三个等待对象，直到全部完成 |

Rust 把「将来可以继续推进并最终得到结果的计算」叫作 Future。先把 Future 想成一份带有进度记录的工作。普通 async 块创建后需要被推进；spawn 负责安排独立任务获得运行机会；等待 handle 可以拿到那项任务最后的结果。

### 9.4 打开管理任务，逐行执行第 114～117 行

[src/graph.rs 第 114～117 行](src/graph.rs#L114-L117)

```rust
let mut tasks = JoinSet::new();
for job in self.jobs {
    tasks.spawn(job.run());
}
```

`JoinSet::new()` 创造一个空集合，管理任务用它记录自己提交的工作。`for job in self.jobs` 会把清单中的 Job 一个个移出来。第八章最后留下的三项工作，按下表提交。

| 第几轮 | job 里装着谁 | job.run() 做了什么 | tasks.spawn 做了什么 |
|---|---|---|---|
| 1 | a#0、Transport、rx1 和 tx2 | 构造第一个异步计算 | 提交任务，由 JoinSet 跟踪 |
| 2 | a#1、Transport、rx1 和 tx2 | 构造第二个异步计算 | 同上 |
| 3 | b#0、Reorder、rx2 和 tx3 | 构造第三个异步计算 | 同上 |

for 循环里面没有逐个 `.await`。第一个任务提交后，就能继续提交第二、第三个。不同任务何时第一次得到运行机会由调度决定。提交顺序不保证首次收信顺序，也不保证结束顺序。

**为什么不能写成下面这样？** 这是一个只用来推理的反例，别替换项目代码。

```rust
for job in self.jobs {
    job.run().await?;
}
```

现在管理任务必须等 a#0 整个退出，才会进入第二轮。Q2 容量只有 1。a#0 转发第一封后，Q2 已满。它取到第二封，想再往 Q2 放时只好等。谁能腾出空位？b#0。可是管理任务还在等 a#0 退出，根本没轮到启动 b#0。双方都在等对方先往前走。

这也解释了为什么本例需要并发。只要下游能在上游等待时获得运行机会，就有机会打破这段等待。这里并不要求每个节点独占一条操作系统线程。

### 9.5 Job::run 怎么知道该调用哪个节点的 exec

[src/graph.rs 第 75～96 行](src/graph.rs#L75-L96)

```rust
enum Job {
    Node(String, Box<dyn Actor>, Ports),
    Broadcast(Receiver, Vec<Sender>),
}

impl Job {
    async fn run(self) -> Result<()> {
        match self {
            Self::Node(name, actor, ports) => drive(actor, ports)
                .await
                .with_context(|| format!("节点 {name}")),
            Self::Broadcast(rx, outputs) => {
                while let Some(msg) = rx.recv_any().await {
                    for tx in &outputs {
                        tx.send_any(msg.clone()).await?;
                    }
                }
                Ok(())
            }
        }
    }
}
```

`enum Job` 表示一项工作有两种可能的形状。Node 这一种装着名字、实例和端口。Broadcast 这一种装着一个接收把手和一组发送把手。`match self` 会拆开当前这一项，选择对应的代码路径。

把 a#0 代入第一个分支：

```text
name  = "a#0"
actor = 装着 Transport 的 Box
ports = { inputs: {"inp": rx1}, outputs: {"out": tx2} }

进入 drive(actor, ports)
       │
       ├─ 正常返回 Ok(()) → 整个 Job 也返回 Ok(())
       └─ 返回 Err(e)     → 加上一层“节点 a#0”，再把错误交给管理任务
```

`with_context(|| format!("节点 {name}"))` 里的闭包只在需要补充错误说明时执行。它不会打印每条消息。第 11 章实验看到的「节点 b#0」正是从这里来的。

再进去一层，打开 [actor.rs](src/actor.rs#L57-L69)。

[src/actor.rs 第 57～69 行](src/actor.rs#L57-L69)

```rust
pub async fn drive(mut actor: Box<dyn Actor>, ports: Ports) -> Result<()> {
    actor.initialize().await?;
    loop {
        match actor.exec(&ports).await {
            Ok(true) => continue,
            Ok(false) => return actor.finalize(&ports).await,
            Err(error) => {
                let _ = actor.finalize(&ports).await;
                return Err(error);
            }
        }
    }
}
```

这里的 `actor` 是一个具体实例，`ports` 也是这个实例自己的那份把手。drive 持有它们直到任务结束。每次 exec 只借用 ports，结束一轮后可以继续借给下一轮。`mut actor` 允许 Reorder 在每一轮中更新自己的 next 和 waiting。

把两条调用链并排读：

```text
a#0 的 drive                         b#0 的 drive
initialize()                         initialize()
循环                                 循环
  Transport::exec(&ports)              Reorder::exec(&ports)
  ├─ 从 rx1 收                         ├─ 从 rx2 收
  ├─ 给 tx2 发                         ├─ 改 waiting，检查 next
  └─ 告诉 drive 是否继续               ├─ 给 tx3 发零封或多封
                                       └─ 告诉 drive 是否继续
```

为什么同一行 `actor.exec(&ports)` 在左边做转发，右边却会排序？因为 Box 里面装着不同的具体对象。通过 `dyn Actor` 调用方法时，Rust 根据对象选择对应实现，这叫动态分发。这里无需再查 `node.ty` 字符串。第八章调用 factory 时已经决定了具体类型。

#### 另一个分支 Broadcast 在等什么

本例没有这个任务。回想 8.11 的两个目标 x 和 y。`while let Some(msg)` 取一封，`for tx in &outputs` 依次向两个口发送 `msg.clone()`。每次复制的是封好的信封及其共享把手。两个队列都能收到这一封，正文可以共享。

如果 X 队列满了，任务可能暂停在给 X 发送的那一行，尚未轮到 Y。等 X 腾出位置后才接着发 Y。当前这一封的发送循环结束后，才去上游取下一封。若其中一次发送报错，`?` 会提前结束这项工作，后续目标未必收到这一封。这个分支直接写了自己的循环，不经过 drive。

### 9.6 理解 await，先只看一个 Transport 的一轮

[src/builtin.rs 第 9～15 行](src/builtin.rs#L9-L15)

```rust
async fn exec(&mut self, ports: &Ports) -> Result<bool> {
    let Some(msg) = ports.inputs["inp"].recv_any().await else {
        return Ok(false);
    };
    ports.outputs["out"].send_any(msg).await?;
    Ok(true)
}
```

这里有两处 await。暂停的位置不同，手里拿着的东西也不同。

| 执行到哪 | 队列状态 | 本实例此时持有什么 | 下一步 |
|---|---|---|---|
| recv_any().await | Q1 空且仍开着 | 还没取到消息 | 等消息到来，或等 Q1 关闭 |
| recv_any().await | Q1 有信 | 从 Q1 取出一封 | 进入发送代码 |
| recv_any().await | Q1 已关闭且取空 | 得到 None | 返回 Ok(false) |
| send_any(msg).await | Q2 满且仍开着 | 这次发送操作持有待发的信 | 等 Q2 有位置，或等通道关闭 |
| send_any(msg).await | Q2 有空位且开着 | 信交给通道 | 返回 Ok(true)，drive 再来一轮 |
| send_any(msg).await | Q2 已关闭 | 发送失败 | ? 把错误返回给 drive |

**等待不等于重新执行。** 假设 a#0 已经取走 12，暂停在第二处 await。Q1 里已经没有这封信。a#1 可以从 Q1 取下一封。等 Q2 有空位，a#0 继续完成刚才那次发送，不会退回第一行再收一遍 12。

如果想再往 Rust 底层理解一点，可以把一次等待想成 Tokio 问这份工作「现在能继续吗」。条件满足时直接拿到结果，这叫 Ready。暂时不满足时，异步操作安排好以后如何通知当前任务，返回 Pending。运行环境可以先去推进其他任务。等有变化，任务会再次获得被检查的机会。因此写了 await 并不意味着每次都一定暂停。

<a id="step-9-7"></a>

### 9.7 完整推演，三封信在每一刻具体在哪里

这一节把运行速度放慢，挑选**一种可能的执行顺序**。这是一份教学推演，程序没有记录调度日志，实际某一轮未必由同一个 a 取信。这里把同一段连续代码拆成几行方便观察，表格每行也不代表 Tokio 必然切换了一次任务。

约定如下：

- 表里只写序号。看到 2 就想成「序号 2，正文 12」。`—` 表示空。
- Q1、Q2、Q3 三列只记还在队列中的信。取出后还没发出的信写在动作里。
- waiting 只记 b 的字典里还有哪些序号。next 是 b 下一次要发的序号。
- 为了看清最后两封连续发送的过程，先让接收代码取走第一封，再让它稍晚一点取第二封。

#### 第一段，2 已经通过 a，为什么终端还什么都没有

| 步 | 刚发生的动作 | Q1 | Q2 | Q3 | waiting | next | 新打印 |
|---:|---|---|---|---|---|---:|---|
| 0 | 三个节点已启动，暂时没有信 | — | — | — | — | 0 | — |
| 1 | send 把 2 放进 Q1 | 2 | — | — | — | 0 | — |
| 2 | a#0 取出 2，手中拿着它 | — | — | — | — | 0 | — |
| 3 | a#0 把 2 放进 Q2 | — | 2 | — | — | 0 | — |
| 4 | b 取出 2，插入 waiting | — | — | — | {2} | 0 | — |
| 5 | b 查找 0 失败，结束本轮，下一轮等 Q2 | — | — | — | {2} | 0 | — |

第 5 步，三个队列全空，但一封信仍然在图里。它现在归 b 的 waiting 管。此时 receive 等 Q3，b 等 Q2，两个 a 可以继续等 Q1。没有人需要把 2 退回上游。

#### 第二段，0 到了，为什么只打印一封

| 步 | 刚发生的动作 | Q1 | Q2 | Q3 | waiting | next | 新打印 |
|---:|---|---|---|---|---|---:|---|
| 6 | send 放入 0 | 0 | — | — | {2} | 0 | — |
| 7 | a#1 取出 0，再转发给 Q2 | — | 0 | — | {2} | 0 | — |
| 8 | b 取出 0，插入 waiting | — | — | — | {0,2} | 0 | — |
| 9 | b 取出键 0，成功发给 Q3，next 加一 | — | — | 0 | {2} | 1 | — |
| 10 | b 找不到 1，退出内部 while | — | — | 0 | {2} | 1 | — |
| 11 | receive 取走 0，检查正文类型，打印 | — | — | — | {2} | 1 | Some(0) → 10 |

第 9 步发送成功，第 11 步才打印。发送完成和终端显示发生在不同的代码位置。b 此时即使能看到 2，也不能跳过 1。

#### 第三段，1 到了，为什么 b 会在同一轮里发两次

[src/builtin.rs 第 36～41 行](src/builtin.rs#L36-L41)

```rust
self.waiting.insert(id, msg);
while let Some(item) = self.waiting.remove(&self.next) {
    ports.outputs["out"].send_any(item).await?;
    self.next = self.next.checked_add(1).context("序号溢出")?;
}
Ok(true)
```

先看代码顺序。第 37 行 remove，第 38 行发送，第 39 行才让 next 加一。这三件事并非同时发生。

| 步 | 刚发生的动作 | Q1 | Q2 | Q3 | waiting | next | 新打印 |
|---:|---|---|---|---|---|---:|---|
| 12 | send 放入 1 并关闭 Q1，里面还有这封信 | 1 | — | — | {2} | 1 | — |
| 13 | a#0 取完最后一封，转发到 Q2 | — | 1 | — | {2} | 1 | — |
| 14 | b 取出 1，插入 waiting | — | — | — | {1,2} | 1 | — |
| 15 | b 拿出 1，成功发给 Q3，next 加一 | — | — | 1 | {2} | 2 | — |
| 16 | b 拿出 2，但 Q3 满，发送 2 的操作正在等 | — | — | 1 | — | 2 | — |
| 17 | receive 取走 1，Q3 有空位 | — | — | — | — | 2 | Some(1) → 11 |
| 18 | b 完成刚才那次发送，next 加一 | — | — | 2 | — | 3 | — |
| 19 | b 找不到 3，结束这一轮 exec | — | — | 2 | — | 3 | — |
| 20 | receive 取走 2 | — | — | — | — | 3 | Some(2) → 12 |

**盯住第 16 步。** waiting 已经空了，Q3 里还是 1，那 2 去哪了？它已经被 remove 取出，进入 `send_any(item).await` 对应的发送操作，正在等待一个位置。执行还没到下一行，所以 next 仍为 2。第 18 步这次发送完成后，next 才变成 3。

这也回答了另一个常见问题。Q3 只能放一封，b 却可以在同一轮 exec 中发两封，因为两次发送中间可以暂停，等 receive 把前一封取走。

#### 换一种调度，试着自己推一次

假设 a#0 拿到 2 后稍晚才转发，a#1 先转发 0 和 1。现在 b 看到的顺序是 0、1、2。

| b 收到 | 本轮发送 | 本轮后 waiting | 本轮后 next |
|---|---|---|---:|
| 0 | 0 | 空 | 1 |
| 1 | 1 | 空 | 2 |
| 2 | 2 | 空 | 3 |

上一种顺序每轮分别发 0、1、2 封，这一种每轮各发 1 封。终端输出完全相同。因此只凭终端的三行输出，推断不出哪一个 a 拿了第一封，也推断不出 b 收到它们的先后。

<a id="step-9-8"></a>

### 9.8 为什么输入只关一次，另外两条队列也能结束

第 20 步已经打印完所有正文。假如所有队列只是空着，却没有关闭，receive 还会回到 while 开头继续等。要让程序结束，必须知道「现在没有」和「以后也不会有」之间的区别。

先数把手。下表只数 build 返回、main 取走外部把手、任务都仍持有各自端口时的长期把手。构建期间的临时副本已经释放。

| 通道 | 谁持有发送端 | 谁持有接收端 | 正常情况下如何结束发送 |
|---|---|---|---|
| Q1 | send 的 input | a#0、a#1 | 示例显式调用 input.close() |
| Q2 | a#0、a#1 | b#0 | 两个 a 都释放自己的发送端 |
| Q3 | b#0 | receive 的 output | b 释放最后一个发送端 |

这里用到了两种关闭方式。`input.close()` 主动关闭整条通道的发送方向。另一种是最后一个发送把手被释放，通道也会关闭。两种情况下，已经入队的信都可以继续取完。现在依次跟着代码走。

#### 第一棒，send 通知两个 a

第 12 步，Q1 已经关了，里面仍有 1。一个 a 把 1 取走，另一个 a 这时可能已经读到 None。它执行 Transport 里的 `return Ok(false)`，drive 调用 finalize，然后返回。

这时发生了一件源码里没有显式写成 `close()` 的事情。drive 拥有的 Ports 离开作用域，Ports 里的字典和把手随之释放。Rust 会自动清理这些值，通常把这个过程叫作 drop。

#### 第二棒，两个 a 的退出顺序为什么重要

假设 a#1 先退出，a#0 还在处理最后一封：

```text
两个 a 都在          Q2 的发送把手有 2 份     b 可以接收
a#1 已退出           Q2 的发送把手有 1 份     b 仍要等 a#0
a#0 发完最后一封
a#0 再收 Q1 得 None
a#0 也退出           Q2 的发送把手有 0 份     Q2 关闭，已入队的信仍可取
```

所以单个 a 不应该在自己结束时随意对共享的 Q2 调用 close。它可能抢先把另一个 a 还需要使用的通道关掉。当前代码依靠最后一份发送把手释放来结束这段连接。

#### 第三棒，b 检查自己有没有欠下的序号

[src/builtin.rs 第 26～30 行](src/builtin.rs#L26-L30)

```rust
async fn exec(&mut self, ports: &Ports) -> Result<bool> {
    let Some(msg) = ports.inputs["inp"].recv_any().await else {
        ensure!(self.waiting.is_empty(), "缺少序号 {}", self.next);
        return Ok(false);
    };
```

只有 Q2 关闭并取空，才会进入 else。b 如果仍暂停在上一次往 Q3 发送的位置，就要先完成那一轮，之后才会回到这里检查 Q2。

正常例子里 waiting 为空，检查通过，返回 Ok(false)。drive 完成 finalize 并退出，tx3 随 Ports 释放。Q3 的最后一份发送把手消失。

#### 第四棒，receive 读完 Q3

[examples/graph.rs 第 19～24 行](examples/graph.rs#L19-L24)

```rust
let receive = async move {
    while let Some(msg) = output.recv::<u64>().await? {
        println!("{:?} → {}", msg.info().partial_id, msg.msg);
    }
    anyhow::Ok(())
};
```

即使 Q3 已关闭，只要里面还有最后一封，第一次 recv 仍然得到 `Ok(Some(...))`。下一次确认已经取空，得到 `Ok(None)`。问号取出 None，while let 无法匹配 Some，于是退出循环并返回成功。

**做一个诊断练习。** 如果自定义节点额外复制了一份 tx2，在别处长期保存且没有显式关闭 Q2，会怎样？即使两个 a 都结束，Q2 仍然可能继续收到信。b 因此一直等下一次接收，tx3 也还活着，receive 继续等待，管理任务也在等 b。终端可能已经打印了全部数字，程序却没有退出。

### 9.9 管理任务究竟如何知道三个节点都结束了

前面只跟踪了消息和把手。现在回到第二张图，追踪任务的结果。

[src/graph.rs 第 118～121 行](src/graph.rs#L118-L121)

```rust
while let Some(done) = tasks.join_next().await {
    done??;
}
Ok(())
```

`tasks.join_next()` 可以念成「给我下一个完成的任务的结果」。它的外层 Option 容易和通道接收的 Option 混在一起。

| 表达式 | 暂时没结果 | 最终的 None |
|---|---|---|
| `rx.recv_any().await` | 通道空且还开着，继续等 | 通道关闭且已取空 |
| `tasks.join_next().await` | 集合里还有没结束的任务，当前没有可领取的结果，继续等 | 集合里已经没有待领取的任务 |

假设管理任务依次收到了 a#1、a#0、b#0 的完成结果。真实顺序可以不同，任务结束和管理任务领取结果也可能相隔一段时间。

| 第几次调用 join_next | 返回的内容 | 管理任务下一步 |
|---|---|---|
| 1 | Some(Ok(Ok(())))，来自 a#1 | 两层检查成功，再等 |
| 2 | Some(Ok(Ok(())))，来自 a#0 | 再等 |
| 3 | Some(Ok(Ok(())))，来自 b#0 | 再检查一次集合 |
| 4 | None | 跳出 while，返回 Ok(()) |

看到三层括号可能会晕。按下面三道问题从外往里剥：

```text
Option                              还有一个任务结果可以领取吗？
└─ Result<..., JoinError>           Tokio 有没有成功拿到该任务的返回值？
   └─ Result<(), anyhow::Error>     任务自己报告的是成功还是错误？
```

`while let Some(done)` 已经剥掉第一层，所以循环里面的 done 剩下两层。把第 119 行改写成等价的分步读法：

```rust
let job_result = done?; // 第一个问号，任务有没有正常返回一个值
job_result?;            // 第二个问号，返回的值表示成功还是失败
```

如果节点自己检查出了缺号，它正常返回了一个错误值，外层是 Ok，内层是 Err。如果任务发生了由 Tokio 捕获的 panic，外层就是 Err，连内层的返回值都没有拿到。

任何一层 `?` 提前返回，管理任务都会离开当前作用域。局部 JoinSet 随之被释放，尚未结束的任务会被请求中止。**出错路径不能假设其他节点仍会处理完所有在途消息，也不能依赖所有节点的 finalize 一定执行。**

### 9.10 main 的 join! 和管理任务的 JoinSet 有什么区别

[examples/graph.rs 第 25～29 行](examples/graph.rs#L25-L29)

```rust
let (sent, received, done) = tokio::join!(send, receive, handle);
done??;
sent?;
received?;
Ok(())
```

先看三个变量各自接到什么。为了读清楚，把 anyhow 的 Result 展开成普通的双参数 Result 表示。

```text
sent      = Result<(), anyhow::Error>
received  = Result<(), anyhow::Error>
done      = Result<Result<(), anyhow::Error>, tokio::task::JoinError>
```

send 和 receive 是 main 自己推进的异步块。两者各自直接返回一层结果。handle 是另一个独立任务的句柄，所以多一层 Tokio 报告的结果。

| 比较点 | 管理任务中的 JoinSet | main 中的 tokio::join! |
|---|---|---|
| 等的对象 | 建图时形成的各个 Job | send、receive 和管理任务句柄 |
| 数量 | 由配置和接线决定 | 本例写死三个 |
| 怎样拿结果 | join_next 每次领一个已完成的结果 | 三个都结束后，按参数位置得到元组 |
| 某一项返回 Err 时 | 本例在循环内用 ?? 提前返回 | join! 本身仍等其余分支结束，后面的 ? 才检查错误 |

两段代码都把变量叫做 done，但它们属于不同函数里的局部变量。

```text
src/graph.rs 的 done        检查一个 Job 任务
examples/graph.rs 的 done   检查整个管理任务
```

再看最后四行的顺序。main 先检查图管理任务，再检查发送块，再检查接收块，全部成功才返回 Ok(())。这是检查顺序，和谁先完成无关。如果多个分支同时失败，最先由问号返回的错误可能遮住其他分支的错误。

为什么这里仍要等 receive？因为管理任务成功只说明图内工作已经结束，Q3 中仍可能留着最后一封尚未打印的信。反过来，receive 读到 None 只知道输出通道已结束，无法区分 b 是正常完成还是因为缺号而退出。两边的结果都要看。

<a id="step-9-11"></a>

### 9.11 把错误从最底层一路追到终端

用第 11 章的缺号实验，把发送序号改为 `[0, 2]`。假设 0 已经打印，2 在 waiting 中，Q2 关闭并取空。终端会看到类似下面的内容。

```text
Some(0) → 10
Error: 节点 b#0

Caused by:
    缺少序号 1
```

下面按发生顺序追踪这条错误。为了便于阅读，用 E 代表最初的「缺少序号 1」，用 E' 代表补上节点名字后的同一个错误链。

| 步 | 在哪一层 | 发生了什么 |
|---:|---|---|
| 1 | [Reorder::exec](src/builtin.rs#L27-L29) | next 为 1，waiting 里有 2，ensure 检查失败，返回 Err(E) |
| 2 | [drive](src/actor.rs#L63-L66) | 进入 Err 分支，尝试 finalize，保留最初的 Err(E) |
| 3 | [Job::run](src/graph.rs#L83-L85) | with_context 加上「节点 b#0」，返回 Err(E') |
| 4 | [管理任务](src/graph.rs#L118-L121) | join_next 拿到 Some(Ok(Err(E')))，Tokio 成功拿到了这个错误值 |
| 5 | 管理任务的 done?? | 第一个 ? 取出 Err(E')，第二个 ? 让管理任务返回 Err(E') |
| 6 | main 等待的 handle | 管理任务正常返回了一个错误，handle 得到 Ok(Err(E')) |
| 7 | [main 的 done??](examples/graph.rs#L25-L29) | 等三个分支完成后，第二个 ? 把 E' 从 main 返回，终端显示错误链 |

这一条错误只有一个根源。两处问号都在传递它，Job::run 额外告诉我们是哪一个实例出的错。即使 receive 已经打印过 10 并正常结束，整张图仍然可以运行失败。之前已经输出的 10 不会被自动撤回。

再对照一个区别很大的问题。如果把配置中的 `b:inp` 写错，错误会在第八章查 valid 时出现。那时还没有 start、没有 Tokio 节点任务、没有 b#0 在运行。因此定位错误时可以先判断它发生在 build 期间，还是在某个节点的 exec 里。

### 9.12 自己在源码里跟一遍，卡住时看哪一行

如果你在编辑器里使用调试器，可以按下面的顺序设置断点。也可以不运行调试器，只在纸上填值。异步任务可能反复命中同一行，观察时先确认当前是哪个实例、哪个序号。表中运行阶段的行号按讲解路线排列，实际命中顺序会受调度影响。

| 想确认的问题 | 建议停在这里 | 具体观察什么 |
|---|---|---|
| 两个边界造完了吗 | [graph.rs 243](src/graph.rs#L243) | graph 和 boundary 各有一对外部或内部把手，jobs 仍为空 |
| 这次接的是哪条线 | [graph.rs 164](src/graph.rs#L164) | 分三次看 sources、targets、input、output，对照 8.7 |
| 节点要领什么 | [graph.rs 313](src/graph.rs#L313) | node.name、ins、outs，以及 wiring 里剩下哪些键 |
| 为什么 a 造了两份 | [graph.rs 320](src/graph.rs#L320) | node.name 和 index 依次组合出 a#0、a#1、b#0 |
| 第一次提交任务 | [graph.rs 116](src/graph.rs#L116) | 这里提交一个 Job，还没有等待它完成 |
| b 收到的真实顺序 | [builtin.rs 36](src/builtin.rs#L36) | 插入前的 id、self.next 和 self.waiting |
| b 实际发出了谁 | [builtin.rs 38～39](src/builtin.rs#L38-L39) | 发送前 item 的序号，发送成功后 next 的变化 |
| b 为什么退出 | [builtin.rs 28](src/builtin.rs#L28) | 输入读完时 waiting 是否为空 |
| 一个节点结束 | [graph.rs 119](src/graph.rs#L119) | 这是管理任务里单个 Job 的 done |
| 全部工作结束 | [示例第 26 行](examples/graph.rs#L26) | sent、received、done 各自报告了什么 |

最后盖住答案，试着复述四个瞬间：

1. **build 刚结束。** 把手已经分好，三个 Job 在清单里，还没有发送任何消息。
2. **start 刚返回。** 管理任务已经提交，main 拿到了 handle。此刻各节点启动到哪一步尚不确定。
3. **b 拿到 2，正在等 0。** 2 可以留在 waiting，其他节点继续工作。这里的等待是 b 继续收下一封，并没有专门从队列里挑出 0。
4. **终端刚打印最后一行。** 还要确认接收循环结束，管理任务成功，以及 send、receive 各自没有报错，main 才能报告成功。

如果可以解释这四个瞬间，再回到示例开头，你会发现 `build`、`start`、`send/recv`、`join!` 各自回答了一个不同的问题：连接怎么建立，任务谁来启动，数据怎样传递，最后怎样知道结果。

## 10. 读懂仓库里已有的测试

运行：

```bash
cargo test -p engine
```

当前 [one_wire 测试](src/graph.rs#L364-L388) 只验证一段最小连接，特别适合初学者。把它画成一条线：

```text
a.outputs["out"] ──► [容量 1] ──► b.inputs["inp"]
       发 16_u32                    收 u32，检查等于 16
```

测试先声明 a:out 是输出、b:inp 是输入，故意把 b:inp 写在连接数组前面。然后用 take 拿出两端，手动发送和接收，最后检查 `jobs.is_empty()`。只有一个目标，接线不需要额外广播任务。

这个测试里甚至没有创建 Transport。它单独验证了「两个端口能够传消息」。完整示例在它之上又加了配置解析、节点实例、并发运行和排序。

## 11. 三个可以亲手验证的实验

每次从原始示例开始，做完恢复这一处，再做下一题。每次运行同一条命令 `cargo run -p engine --example graph`。以下三组结果都用临时副本运行验证过。

### 实验一：究竟按正文还是序号排序

只把示例中的 `Envelope::new(10_u64 + id)` 改成 `Envelope::new(100_u64 - id)`。先在纸上写出序号 2、0、1 分别对应的正文。

```text
Some(0) → 100
Some(1) → 99
Some(2) → 98
```

正文从大到小，序号依然从小到大。回到 Reorder 看看，哪一行读取了正文？一行都没有。

### 实验二：去掉负责排序的逻辑

只改 basic.toml 的 nodes 部分：

```toml
nodes = [
    { name = "a", ty = "Transport", cloned = 1 },
    { name = "b", ty = "Transport" },
]
```

把 a 设为一个实例，排除两个实例并发转发对顺序的影响。现在每一步都原样转发。

```text
Some(2) → 12
Some(0) → 10
Some(1) → 11
```

如果把 a 恢复为两个实例，仍可能看到相同输出。单次运行碰巧按发送顺序输出，无法证明每次都能保序。

### 实验三：漏掉中间一封

恢复原配置，把示例里的 `[2, 0, 1]` 改成 `[0, 2]`。可以观察到以下输出和错误，终端显示标准输出和错误的先后可能不同。

```text
Some(0) → 10
Error: 节点 b#0

Caused by:
    缺少序号 1
```

收到 2 时，b 还不能判断 1 是迟到还是永远不会来。等到输入关闭、队列读空，它才知道 1 不会再来了。此时 next 是 1，waiting 里还有 2，于是第 7 节的结束检查失败。

### 遇到其他现象时去哪里找

| 现象 | 先检查哪里 |
|---|---|
| 找不到 flows/basic.toml | 当前运行目录和 template_file 的相对路径 |
| 未知节点类型 | ty 是否在 registry 或 specs 中 |
| 未知端口 | 接线里的完整端口名是否与注册声明一致 |
| 未接线 | 注册声明的某个端口没有分到通道 |
| 缺少 partial_id | 发送前有没有写入信封的序号 |
| 重复序号 | 序号是否已经发出，或正在 waiting 中 |
| 消息类型不匹配 | 发送时的具体 Rust 类型是否和 recv::<T> 一致 |
| 一直等不到输出 | b 正在等哪个 next，输入是否还开着，下游有没有持续接收 |
| 已经打印完但程序没有结束 | 是否还有发送端把手存活，导致下游仍在等新消息 |

## 12. 合上源码，试着讲给另一个人听

先遮住右侧答案，能回答前四题就说明你已经理解了这张图。

| 问题 | 答案 |
|---|---|
| 一共有几个逻辑节点、几个节点实例、几条实际传输消息的队列？ | 2 个节点，3 个实例，3 条队列。 |
| 第一封 12 到了 b，为什么不一定马上打印？ | 它的序号是 2，b 必须先发出 0 和 1。 |
| 两个 a 是谁决定哪一个拿下一封？ | 它们竞争同一个接收队列，具体结果取决于任务调度和接收时机。 |
| 如果 b 按 2、1、0 收到，哪一轮发出几封？ | 前两轮各发 0 封，第三轮连续发 3 封。 |
| 谁把 a:out 和 b:inp 变成一对收发把手？ | Wiring::connect 创建并分配通道，Wiring::take 把把手交给各节点。 |
| 谁负责重复执行节点？ | drive 调用 exec，直到节点结束或出错。 |
| 谁知道整张图已经完成？ | Graph::start 创建的管理任务等待所有 Job，示例通过 handle 取得结果。 |

最后把整个例子压缩成一句话：**配置写清楚谁连谁，Builder 把线接好，start 让节点开始工作，两个 a 分担转发，一个 b 按序号整理，示例从出口读到结果。**

下一次再打开 [examples/graph.rs](examples/graph.rs)，先找 input 和 output。只要能在纸上画出它们之间的三个队列，再顺着其中一封信走一遍，就有了阅读其余代码的起点。
