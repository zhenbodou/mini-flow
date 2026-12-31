# 一帧里装了哪些东西

> **🎯 本章目标**  
> 认识贯穿全书的"工单"：`FrameResult` 和它里面的 `ItemResult`、`Image`。读完你要能回答：  
> 1. 一帧里除了原图，还存了哪些东西？  
> 2. 哪些 ID 分别回答什么问题，为什么不能混用？  
> 3. 为什么代码里到处都是 `read().await`、`write().await` 和 `drop(frame)`？

![一帧结果长什么样](frame.svg)

## 1. 先把"信封"和"工单"分开

假设摄像头送来第 42 帧。沿着图流动的东西有两层：

```text
Envelope（信封，图引擎用）
  ├─ info.from_addr   = 3       从哪条流来
  ├─ info.partial_id  = 7       排序用序号
  ├─ info.skipped     = false   这一帧是否被标记跳过
  └─ 正文：ArcFrameResult
        └─ FrameResult（工单，业务用，所有节点共同修改）
```

> **🏭 打个比方：**  
> `Envelope` 是快递单（从哪来、第几件、要不要跳过）；`FrameResult` 是包裹里大家一起接力填写的工单；`ItemResult` 是工单上每个目标的一张"小票"。

### 想象我们在同一间办公室

一份 300 页的资料放在 5 号柜。你可以给同事写一张纸条「资料在 5 号柜」，也可以用复印机复印 300 页交给他。两个人都能读到内容，所花时间和占用的空间却大不一样。

| 说法 | 在例子里 | 在程序里 |
|---|---|---|
| 数据 | 300 页纸上写的内容 | 像素的数值 |
| 地址 | 从哪个柜子的哪个位置开始找 | 一块内存的起始位置 |
| 指针 | 记着位置的纸条 | 保存地址的值 |
| 缓冲区，buffer | 专门腾出来放这一批资料的地方 | 一段用来装数据的内存 |
| 共享 | 多个人查同一份资料 | 多份引用指向同一份内容 |
| 拷贝 | 复印一份 | 把字节读出来写到另一块空间 |

只知道柜号还不够。柜子在哪栋楼？有钥匙吗？资料还在吗？同样，**主机端拿到一个设备地址的数值，并不自动获得直接读取那块显存的能力**。程序需要让合适的库在合适的一侧使用它。

### PPLCore 里是一层套一层地找到像素的

```text
一条消息
  └─ 指向第 42 帧的共享引用
       ├─ 目标列表，里面记位置、类别等
       └─ 图片表，按名字找图片
            └─ original_image 这一项
                 ├─ width、height、像素格式、行步长
                 └─ blob，借它找到装像素的那块内存
```

图片表像通讯录。用一个名字能找到一条记录。你改变通讯录里某人的电话号码，他的名字仍然一样。同理，`original_image` 这个名字可以不变，里面引用的像素存储却可以换掉。

**Image** 描述怎样把这块数据读成图片。**BlobProxy** 是项目中用来访问底层数据的对象，可以带有形状、主机地址、设备地址以及保持存储有效所需的关联信息。**Tensor** 描述按若干维度组织的数字。把已有数据换一种方式描述，有时可以只建一个视图，完全复用原来的字节。若要实际改变数字的排列或存放地点，就要再看具体操作。

## 2. 读出源码：`FrameResult`、`ItemResult`、`Image`

<details class="source"><summary>读源码 · FrameResult 与 ArcFrameResult</summary>

**M · flow-message 0.8.42**　`src/algo_base/frame.rs` 第 10～39 行

```rust,ignore
#[derive(Default)]
pub struct FrameResult {
    // -- const --
    pub frame_id: usize,
    pub usr_frame_id: usize,
    pub pts: usize,
    pub recv_ts: usize,
    pub task_info: MetaInfo,
    // const container, mutable value
    pub items: HashMap<usize, crate::dr::Dr<ItemResult>>,
    // -- mutable container, const value --
    pub failed_tracks: RecordVec<FailedItem>,
    pub binds: RecordVec<(usize, usize)>,
    pub images: HashMap<String, Image>,
    pub output_images: HashMap<String, Image>,
    // -- mutable --
    pub metas: MetaInfo,
    pub metas_record: HashMap<String, usize>,
}

pub type FrameResultWithLock = RwLock<crate::dr::Dr<FrameResult>>;
#[cfg(feature = "python")]
pub type ArcFrameResult = crate::with::With<Arc<FrameResultWithLock>, pyo3::PyObject>;
#[cfg(not(feature = "python"))]
pub type ArcFrameResult = crate::with::With<Arc<FrameResultWithLock>>;
```

</details>

<details class="source"><summary>读源码 · 一个目标能附带哪些结果</summary>

**M · flow-message 0.8.42**　`src/algo_base/item.rs` 第 13～37 行

```rust,ignore
#[derive(Clone)]
pub struct ItemResult {
    // -- const --
    pub frame_id: usize,
    pub item_id: usize,
    pub category: String,
    pub normed_rect: Rect,
    pub rect: Rect,
    pub quality: f32,
    pub confidence: f32,
    pub track_id: usize,
    pub track_state: TrackState,
    pub keypoints: Option<Keypoints>,
    pub segmentation: Option<Segmentation>,
    pub ocr_text: Option<OCR>,
    // -- mutable container, const value --
    pub filtered_nodes: HashSet<u64>,
    pub regressed_results: HashMap<String, Regression>,
    pub classified_results: HashMap<String, Classify>,
    pub features: HashMap<String, Feature>,
    // -- mutable --
    pub metas: MetaInfo,
    pub metas_record: HashMap<String, usize>,
    pub describe: DescribeItem,
}
```

</details>

<details class="source"><summary>读源码 · 图像的存储与描述</summary>

**M · flow-message 0.8.42**　`src/algo_base/image.rs` 第 84～95 行

```rust,ignore
pub struct Image {
    pub blob: BlobProxy<u8>,
    pub mat: BlobProxy<f64>,
    pub batch_size: usize,
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub nbytes: usize,
    pub pixel_format: PixelFormat,
    pub image_format: ImageFormat,
    pub item_idx: Option<ItemIdx>,
}
```

</details>

## 3. 逐项翻译成大白话

### `FrameResult`（整帧工单）

| 字段 | 白话解释 | 举例 |
|---|---|---|
| `frame_id` | 第几帧 | 42 |
| `usr_frame_id` | 用户/来源侧的另一套帧号 | 可选 |
| `pts` | 这一帧的时间位置（毫秒或时间基） | 1680 |
| `recv_ts` | 收到这帧时的系统时间戳 | 用于耗时统计 |
| `task_info` | 挂在这帧上的任务/布控信息 | 动态报警规则、流配置等都在这类元信息里 |
| `items` | **目标小票表**：`item_id → ItemResult` | `items[21]` 是人物框，`items[57]` 是杂物框 |
| `images` | 图像表，按名字取 | `images["original_image"]` 是原图 |
| `output_images` | 要输出的图（比如编码后的 JPEG） | `Encode` 节点写入 |
| `binds` | **同帧内**目标之间的关联 ID 对 | `(21, 22)`：人 21 的脸是 22 |
| `failed_tracks` | 已结束/丢失的轨迹记录 | 跟踪器写入，供有状态过滤器清理 |
| `metas` / `metas_record` | 帧级别的元数据/报警记录 | 帧级报警就写在这里 |

### `ItemResult`（一张目标小票）

| 字段 | 白话解释 | 注意点 |
|---|---|---|
| `frame_id` / `item_id` | 属于哪帧、本帧内编号 | 由 `add_item` 分配，**每帧重新开始** |
| `category` | 类别名 | 如 `"person"`、`"fire"`、`"urban_sundry"`、`"IMAGE"` |
| `rect` | 实际像素框 `(x1,y1,x2,y2)`，还带 `score` | 原点左上，x 右 y 下 |
| `normed_rect` | 归一化框（除以图宽/高） | 和 `rect` 是两套坐标，别混用 |
| `score` / `confidence` | 分数/置信度 | 检测模型的 score 在 `rect.score`；不同模型写法略不同 |
| `quality` | 质量分 | 某些 PF/质量模型会填 |
| `track_id` | 跨帧身份编号 | 跟踪器分配；0 常表示未跟踪/无效 |
| `track_state` | 轨迹状态 | `New`/`Update`/`Miss`/`Die` 等 |
| `keypoints` | 关键点集合 | 回归或热力图模型写入 |
| `segmentation` | 像素级分割结果 | 语义/实例分割 |
| `ocr_text` | 识别出的文字 | OCR 模型写入 |
| `filtered_nodes` | 哪些节点已经"屏蔽"了这个目标 | 例如跟踪器把不合格目标屏蔽给报警节点，让它看不见 |
| `classified_results` | 分类属性域：`域名字 → Classify` | 例如 `classified_results["age"]` |
| `regressed_results` | 回归属性域：`域名字 → Regression` | 例如 `regressed_results["pf"]` |
| `features` | 特征向量 | 某些模型/业务用 |
| `metas` | 目标的元数据 | 例如 `motion_state`、报警记录 |
| `describe` | 可解释/调试信息 | 开 describe 时记录过滤器通过/拒绝情况 |

### `Image`（一张图的"身份证 + 存储把手"）

| 字段 | 白话解释 |
|---|---|
| `blob` | 像素数据存在哪里（主机内存还是设备内存）的把手 |
| `mat` | 坐标变换矩阵：这张图的坐标 ↔ 原图坐标 |
| `width` / `height` | 这张图自己的宽高 |
| `stride` | 每行实际占多少字节（可能含对齐填充） |
| `nbytes` | 数据总字节数 |
| `pixel_format` | 颜色/像素格式（BGR、RGB、Gray、Nv12…） |
| `image_format` | 原始像素还是压缩图（Raw / Jpeg） |
| `item_idx` | 这张图是从哪个 `item_id` 裁出来的（`idx`），常用于回填属性 |

**把索引和内容拆开。** 假设第 42 帧有三条记录。

```text
images["original_image"]  → 画面的存储和读法
items[10]                 → IMAGE，全图范围
items[11]                 → person，甲的位置
items[12]                 → person，乙的位置
```

如果只交换 11 和 12 的位置记录，屏幕底图不会动，但后续按编号裁出的两个人会对调。如果只改底图却沿用旧框，就可能裁出空背景。若把两份引用交给不同下游，它们仍可能看到同一帧上的修改。要保留修改前的证据，应在相应时刻记录所需的具体值，仅留一个共享引用无法保证以后还看得到旧值。

## 4. 这些 ID 千万不能互换

| 名称 | 回答的问题 | 谁分配 | 用错时会怎样 |
|---|---|---|---|
| `from_addr` | 这封信从哪条流/哪个地址来 | 图/上游节点 | 把不同摄像头的数据混在一起看 |
| `partial_id` | 这封信在图里该排第几 | 上游/图引擎 | 拿它去查 `items` 肯定查不到 |
| `frame_id` | 第几帧 | 解码/入口 | 时间统计错位 |
| `pts` | 这一帧对应哪个时间点 | 解码器 | 用帧号直接当秒数，持续时间算错 |
| `item_id` | 本帧内，这条结果小票是哪一个 | `add_item` | 属性写到另一个目标上 |
| `track_id` | 跨帧看，这是不是同一个东西 | 跟踪器 | 每帧都当新目标，持续时间累计异常 |
| `item_idx.idx` | 这张裁剪图来自哪个 `item_id` | 前处理算子 | 分类/属性结果找不到原目标 |
| `batch_index` | 本次模型输入里的第几个样本 | 组批/推理侧 | 同一帧里多个人拿到了同一张裁剪图或同一行结果 |

再用一个例子记：

```text
帧 42：
  items[21] 人 A      items[22] 脸 A     binds = [(21,22)]
帧 43：
  items[21] 人 A'     items[22] 脸 A'    track_id 仍然是 5
```

- **同帧关联**（`binds`）：在第 42 帧里，脸 22 属于人 21；
- **跨帧连续性**（`track_id`）：第 43 帧里的人 A' 还是第 42 帧里的那个人，所以 `track_id = 5`。

**这是两种完全不同的关系，用的 ID 也不同。**

## 5. 为什么到处是 `read().await`、`write().await`、`drop(frame)`

先看类型链条：

```text
ArcFrameResult
  = With< Arc< RwLock< Dr< FrameResult > > > >
        │      │       │      │
        │      │       │      └─ 真正的帧数据（Dr 是包装器，可以直接点字段）
        │      │       └─ 读写锁：读可以多人同时，写只能一个人
        │      └─ 引用计数：多个节点/多个持有者共享同一份
        └─ 外层包装（和 Python 互操作时还带一个 Python 对象）
```

所以代码里经常这样写：

```rust,ignore
let frame = arc_frame.read().await;          // 申请读锁
let ids: Vec<_> = frame.items.values().map(|x| x.item_id).collect();
drop(frame);                                  // 释放读锁，ids 里的整数仍可用
```

- **读锁**允许多个读者同时读；**写锁**必须独占。
- 如果你手里还握着读锁，又去等待同一份数据的写锁，就可能把自己堵住（死锁）。
- 所以 `SyncInference` 先拿读锁收集一批整数 `item_id`，然后 `drop(frame)` 释放读锁，后面再按 ID 拿写锁修改目标。
- `drop(frame)` 只是放掉本次访问资格，**不是删掉帧**——底层的帧还被 `Arc` 里的其他把手持有。

> **⚠️ 另一个坑：** `frame.items.values()` 来自 `HashMap`，遍历顺序**不是业务顺序**。不要用"第一个 item 配第一张脸"这种写法。找归属看 `item_idx` 和 `binds`，找跨帧身份看 `track_id`。

### 三个经常混在一起的问题

1. **谁还在用？** 多个使用者可以共享同一份对象。Rust 里看到 Arc，可以先想到「有多个持有者，最后一个放手后才有机会释放它所管理的内容」。一处变量用完，其他地方还可能持有它。
2. **谁现在可以改？** 多个人一起看同一张表通常没问题，边读边改就可能读到一半新一半旧。读锁和写锁用来协调访问。看见 frame.read().await 就读成「等到可以读这帧」，write().await 则是等到可以独占修改。锁解决的是访问次序。
3. **设备算完了吗？** 部分设备调用只把任务交给设备排队，CPU 就能继续。要由运行库或调用方按接口约定确认完成，才能读取或复用相应数据。拿到帧的读锁本身不能证明显卡已经算完。

## 6. 常见问题

**问：`images["original_image"]` 和 `items[IMAGE]` 是一回事吗？**  
不是。前者是**像素本身**（一张 `Image`：宽高、格式、内存、矩阵）；后者是**一个目标小票**，类别叫 `"IMAGE"`，范围覆盖整张图。下游节点按类别选目标时靠 `items[IMAGE]`，真正裁图时从 `images["original_image"]` 取像素。见 [entry.md](entry.md)。

**问：为什么 `FilterBase::run` 里 `item_results.retain(...)` 删掉了候选，整帧的 `frame.items` 还在？**  
因为过滤器拿到的是 `Vec<&mut Dr<ItemResult>>`——一个**引用的列表**。`retain` 只是让这个列表不再包含某些引用，帧的 `items` 字典里记录还在（除非你通过引用改了字段）。这个设计方便追踪"谁被哪道关删了"。

**问：`item.rect.score` 和 `item.confidence` 有什么区别？**  
它们都是分数类字段，但由不同阶段/模型写入。检测器通常把检测分数放在 `rect.score`；分类/PF 可能写 `confidence` 或 `classified_results`/`regressed_results`。**下游过滤器读哪个字段，要看具体过滤器的实现**，不能想当然。

## 7. 自测

1. 一帧里 `items[21]` 和下一帧的 `items[21]` 一定是同一个物体吗？为什么？
2. `partial_id` 和 `item_id` 都能当"编号"，为什么不能用 `partial_id` 查 `frame.items`？
3. 你拿到 `ArcFrameResult`，想先遍历所有 `item_id`，再逐个修改目标，应该怎么拿锁才不会卡住？

<details><summary>参考答案</summary>

1. 不一定。`item_id` 每帧分配，同一物体在下一帧可能是别的 `item_id`；跨帧是不是同一个物体要看 `track_id`。
2. `partial_id` 是消息在图里的排序序号（`Envelope.info` 里的值），不是目标表的键；`frame.items` 的键是 `item_id`。
3. 先 `read().await` 收集 `Vec<item_id>`，再 `drop(frame)` 释放读锁；然后需要修改时再 `write().await` 拿写锁。不要握着读锁去等写锁。

</details>
