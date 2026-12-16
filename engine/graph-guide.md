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

## 8. 拆开 src/graph.rs，亲手把三条线接起来

这个文件最容易让人迷路。它把建图、接线和运行写在了一起。阅读时可以跳着看，按照调用关系走。

```text
Builder::new
  └─ register                  记下有哪些节点类型
template_file
  └─ template                  保存配置文字
build
  ├─ toml::from_str            文字变成 Config
  ├─ bounded                   建立 Q1 和 Q3
  └─ expand
       ├─ 收集端口信息
       ├─ Wiring::connect      连接两端，建立中间的 Q2
       │    └─ distribute      有多个目标时添加广播任务
       ├─ check_cycles         检查有没有绕回自己的路径
       ├─ Wiring::take         把把手分给各节点
       └─ factory 或 expand    创建普通节点，或进一步展开子图
Graph::start
  └─ Job::run
       └─ drive                反复调用普通节点的 exec
```

### 8.1 Builder::new 为什么看不到 a 和 b

看 [graph.rs 第 10～73 行](src/graph.rs#L10-L73)。Builder 只有两样东西，配置文字 text 和注册表 registry。注册表按节点**类型名**查找 Entry。以其中两项为例：

| registry 的键 | inputs | outputs | factory 调用后得到什么 |
|---|---|---|---|
| Transport | inp | out | 一个新的 Transport |
| Reorder | inp | out | 一个 next 为 0、waiting 为空的 Reorder |

```rust
type Factory = Box<dyn Fn(&NodeSpec) -> Result<Box<dyn Actor>>>;
```

先读中间的 `Fn(&NodeSpec) -> Result<...>`。这是一个可以反复调用的创建函数，输入是一份节点配置的引用，输出可能是一个节点，也可能是错误。外层 Box 保存函数，内层 Box 保存创建出的节点。注册时只保存创建方法，建图时才知道需要几个实例。

`register` 把端口名转成拥有所有权的 String，再把 Entry 插入字典，最后返回 self，所以可以连续写多个 `.register(...)`。内置创建函数里的 `|_|` 表示这里不使用传入的配置。自定义创建函数可以读取配置参数。同名注册时，当前实现的 insert 会覆盖原条目。

`template_file` 通过 `std::fs::read_to_string` 读取文件，再调用 `template` 保存文字。你也可以直接传入 TOML 字符串。路径按运行程序时的工作目录解析，这就是为什么开头让你在仓库根目录运行。

### 8.2 配置文字如何变成结构体

[build 的第一行](src/graph.rs#L218-L219) 是 `let cfg: Config = toml::from_str(&self.text)?;`。左边的 Config 告诉解析器要生成什么类型。对应定义在 [config.rs](src/config.rs)。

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

### 8.3 build 先准备两端

看 [build](src/graph.rs#L217-L246)。它把各个图按图名保存到 specs，拒绝重复图名和与注册类型冲突的图名，然后按 cfg.main 找主图。

接下来创建空的 Graph 和临时的 boundary。把这两个变量分别写在纸的左右两边。每调用一次 bounded，就画一对把手。

| 通道 | Graph 暂存，稍后交给示例 | boundary 暂存，稍后交给图内节点 |
|---|---|---|
| Q1 | graph.inputs["in"] = tx1 | boundary.inputs["in"] = rx1 |
| Q3 | graph.outputs["out"] = rx3 | boundary.outputs["out"] = tx3 |

现在图外的两端已经准备好了。还不知道图内谁拿 rx1、谁拿 tx3，也还没接上 a 到 b 的线。这几件事交给 expand。

### 8.4 expand 先列出所有合法的端口

看 [expand 前半段](src/graph.rs#L248-L290)。每读到一个节点，先检查名字是否合法，再查它的类型有哪些输入口、输出口。这里有几个很容易混淆的临时变量。

| 变量 | 本例的内容 | 用途 |
|---|---|---|
| names | a、b | 防止同一图内节点重名，节点名也不能带冒号 |
| layouts | a 和 b 各自都有一组 inp、out | 保留每个节点需要哪些口，稍后逐个分配 |
| valid | a:inp 和 b:inp 为 true，a:out 和 b:out 为 false | 按完整端口名查询方向 |
| stack | 当前展开路径里有 Example | 防止子图无限包含自己 |

**valid 里 false 也表示合法端口。** true 代表节点输入，false 代表节点输出。查不到这个键才表示端口未知。

### 8.5 Wiring::connect 实际调用三次

先看 [expand 的三段循环](src/graph.rs#L291-L311)，再跳到 [connect](src/graph.rs#L141-L192)。Wiring 是两本临时字典。readers 给节点输入口存接收端，writers 给节点输出口存发送端。

函数先按照 valid 把端口分成 sources 和 targets。节点输出是消息来源，节点输入是消息目的地。outside 提供来自图边界的另一端。用本例填表：

| 调用 | sources | targets | outside 提供 | 最终写入 Wiring |
|---|---|---|---|---|
| 图入口 in | 空 | a:inp | rx1 | readers["a:inp"] = rx1 |
| 图出口 out | b:out | 空 | tx3 | writers["b:out"] = tx3 |
| 内部连接 | a:out | b:inp | 无 | writers["a:out"] = tx2，readers["b:inp"] = rx2 |

最值得单步看的就是第三行。创建 Q2 后，把 tx2 放在 a 的 out 口，把与它配对的 rx2 放在 b 的 inp 口。到这里，a 只要往 tx2 写，b 就可以从 rx2 收。代码里无需出现 `a.call(b)`。

对照源码你会发现，每次 connect 都执行了 `let (tx, rx) = bounded(cap);`。为什么图上只画三条队列？图边界已经有把手时，`output.unwrap_or(tx)` 或 `input.unwrap_or(rx)` 会优先选用已有把手。这个例子中，两次边界接线临时创建的多余通道没有参与最终传输。Q1、Q2、Q3 只标出了实际使用的通道。

connect 还会检查容量大于零、端口存在、有发送方也有接收方、边界方向正确、同一端口没有重复接线。一个连接里的端口顺序不决定方向，写成 `["b:inp", "a:out"]` 也能正确连接。

#### 如果一条连接里有多个端口呢

[distribute](src/graph.rs#L126-L133) 在只有一个目标时直接交出接收端。多个目标时，它为每个目标各建一条队列，额外添加一个 [Job::Broadcast](src/graph.rs#L75-L96)，每收到一封就向各个目标各发一份。

```text
同一端口的两个实例                    一条线连两个不同的输入端口

           ┌─ a#0 取走某一封                          ┌─ 队列 ─► x:inp
共享队列 ──┤                           队列 ─► 广播 ──┤
           └─ a#1 取走另一封                          └─ 队列 ─► y:inp
```

左边只有一个目标端口 a:inp，后面才克隆它的把手。右边在接线阶段就有两个目标端口。区分它们的关键是**先数目标端口，再看每个节点有几个实例**。

如果有多个来源，它们会得到同一个 writer 的副本，消息汇入同一队列。广播任务则会逐个等待各输出发送完成，所以慢的目标也可能拖慢其他目标。显式 Bcast 是用户写进配置的节点，隐式 Broadcast 是引擎接线时添加的任务。

### 8.6 check_cycles 为什么要不断删除节点

[check_cycles](src/graph.rs#L335-L363) 检查顺着箭头走能不能绕回原节点。能绕回来就叫**有环**。这个引擎拒绝有环的连接图。方向明确又没有环的图，通常叫有向无环图，简称 DAG。

例如 a → b，先写下每个节点依赖谁：

```text
第一轮    a 等 {}      b 等 {a}    找到不等任何人的 a，划掉 a
第二轮                 b 等 {}     找到不等任何人的 b，划掉 b
结束      全部划掉，检查通过
```

假设 a → b → a，a 等 b，b 等 a，第一轮就找不到可以划掉的节点，于是报「图中存在环」。这里删的是临时依赖表 deps 里的记录。这个算法也叫拓扑排序中的消除入度为零节点的方法。

**检查顺序和执行顺序要分开。** 运行时 b 可以先启动并等待消息。它无需等 a 处理完全部消息才开始工作。

### 8.7 Wiring::take 把四个把手交给节点

看 [take](src/graph.rs#L193-L215) 和 [创建实例的循环](src/graph.rs#L312-L332)。take 用完整名字从 Wiring 移走把手，再用局部名字放进 Ports。注册时声明了某个口却没接线，就会在这里报告「未接线」。

```text
取出 a:inp、a:out   →   a 的 Ports { inp: rx1, out: tx2 }
取出 b:inp、b:out   →   b 的 Ports { inp: rx2, out: tx3 }
```

`node.cloned.unwrap_or(1)` 把未指定的实例数设为 1。明确写 0 会报错。每个实例都会调用一次 factory 创建新的 Actor，同时执行 `ports.clone()` 共享底层通道。最终 graph.jobs 可以想成这份清单：

| 工作名 | 独立的实例 | 输入 | 输出 |
|---|---|---|---|
| a#0 | Transport | rx1 | tx2 |
| a#1 | Transport | rx1 的副本 | tx2 的副本 |
| b#0 | Reorder，自带 next 和 waiting | rx2 | tx3 |

为什么不顺手把 b 也改成两个实例？两个 Reorder 会分别从 0 开始等，却各自只收到一部分消息。例如一个拿到 0，另一个拿到 1，后者会一直等自己没拿到的 0。**端口可以共享，节点内部状态各自独立。** 需要全局顺序时，本例让同一个 Reorder 看到全部消息。

### 8.8 如果 ty 指向另一张图

`expand` 查不到已注册类型时，会去 specs 查同名图。假设把一段流程定义成名为 Clean 的图，声明入口 in、出口 out。主图里就可以用 `{ name = "c", ty = "Clean" }`，通过 c:in 和 c:out 连接它。

引擎把 c 的 Ports 当作子图边界，再调用一次 expand，把内部工作加入同一个 jobs 列表。进入时把图名压入 stack，返回时弹出。若 Example 包含 Clean，Clean 又包含 Example，第二次进入 Example 时就会发现它还在 stack 里。

这和上一节的环检查解决不同问题。stack 检查图定义是否无限嵌套，check_cycles 检查同一张图里的消息连线是否绕圈。两个并列节点使用同一种子图是允许的。

## 9. 从清单到真正运行

回到 [Graph::start](src/graph.rs#L98-L124)。Graph 只保存对外的 inputs、outputs 和待执行的 jobs。示例取走两个外部把手后，剩下的主要工作就是运行清单里的三个任务。

1. 外层 `tokio::spawn` 启动一个管理任务，把它的 JoinHandle 返回给示例。
2. 管理任务创建 JoinSet，把每个 `job.run()` 分别交给 Tokio 执行。
3. [Job::run](src/graph.rs#L80-L96) 遇到 Node 就调用 drive，给错误补上节点名。遇到 Broadcast 就运行收一封、转发给各目标的循环。本例没有额外的广播任务。
4. `tasks.join_next().await` 每次等待一个任务结束。哪个先完成就先检查哪个。内部 `done??` 先检查单个任务有没有异常退出，再检查它的业务结果。
5. 全部成功后，管理任务返回 `Ok(())`。某项检查失败时会提前返回错误，JoinSet 被丢弃时会中止其中尚未结束的任务。

这里出现两处 `done??`。图内部检查一个个节点任务，示例里检查整个管理任务。如果看到「节点 b#0」和「缺少序号 1」，前者来自 Job::run 添加的上下文，后者来自 Reorder。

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
