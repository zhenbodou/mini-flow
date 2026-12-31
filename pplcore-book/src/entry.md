# 整图入口为什么要新增 IMAGE

> **🎯 本章目标**  
> 这一章回答全书第一个"看起来矛盾"的问题：  
> **整图检测明明就是要看整张图，为什么还要先造一个叫 `IMAGE` 的假目标框？**  
> 读完你会理解：`MainGraphPreprocess` 在每帧上做了什么；以及 `image_process.class_names` 和 `model_params.class_names` 为什么不是同一个东西。

## 1. 先看两段真实测试图

把火焰测试的两段配置放在一起读。先找 `connections`，再按里面的名字定位节点。图内 `[[graphs.nodes]]` 和顶层 `[[nodes]]` 都可能出现节点定义；遇到图内找不到的 `preprocess`，往文件前面找。

<details class="source"><summary>读源码 · 异步测试的接线、跟踪和资源</summary>

**S · pplcore-std 0.6.65**　`tests/01-detect-inference.rs` 第 196～236 行

```rust,ignore
[[graphs]]
name="test"
outputs=[{name="out", cap=2, ports=["tracker:out"]}]
connections=[
    {cap=1,ports=["img_source:out", "graph_preprocess:inp"]},
    {cap=1,ports=["graph_preprocess:out", "preprocess:inp"]},
    {cap=1,ports=["preprocess:out", "inference:inp"]},
    {cap=1,ports=["inference:out", "tracker:inp"]},
]
[[graphs.nodes]]
name="img_source"
ty="node_ext::ImageSource"
loops=3
image_path=["resources/datas/sample_1.jpg", "resources/datas/sample_2.png"]

[[graphs.nodes]]
name="graph_preprocess"
ty="pplcore_std::MainGraphPreprocess"

[[graphs.nodes]]
name="tracker"
ty = "pplcore_std::IoUTracker"
related_nodes = []
process_class_names = [ "person" ]

[graphs.nodes.params]
input_width = 1920
input_height = 1080
sigma_h = 0.3
sigma_iou = 0.05
miss_tolerance = 2
max_history_len = 1
min_boxes = 1

[[resources]]
name = "mem_pool"
ty = "MemoryPool"

[resources.params]
device = "cuda"
nbytes = 283115520
```

</details>

<details class="source"><summary>读源码 · 同步测试的接线和模型参数</summary>

**S · pplcore-std 0.6.65**　`tests/01-detect-inference.rs` 第 269～310 行

```rust,ignore
[[graphs]]
name="test"
outputs=[{name="out",cap=2,ports=["fire_det_sync:out"]}]
connections=[
    {cap=1,ports=["img_source:out", "graph_preprocess:inp"]},
    {cap=1,ports=["graph_preprocess:out", "fire_det_sync:inp"]},
]
[[graphs.nodes]]
name="img_source"
ty="node_ext::ImageSource"
loops=3
image_path=["resources/datas/sample_1.jpg", "resources/datas/sample_2.png"]

[[graphs.nodes]]
name="graph_preprocess"
ty="pplcore_std::MainGraphPreprocess"

[[nodes]]
name="fire_det_sync"
ty="pplcore_std::SyncInference"

[nodes.params]
batch_size=8
timeout=1000
device="cuda"
[nodes.params.image_process]
op_type="CropResize"
class_names = ["IMAGE"]
device = "cuda"
width = 1280
height = 768
[nodes.params.model_params]
axes_order = "NHWC"
model_type="DetectorAnchorBase"
model_framework="mge"
model_path="resources/models/cuda/xy_ais_fire_20230316/xy_ais_fire_20230316.mge"
device="lite_cuda"
class_names=["fire"]
anchor_num=20460
score_norm="NONE"
score_thresh={ fire= 0.5 }
nms_thresh={ fire= 0.3 }
```

</details>

先画出两张图，直观对比：

```text
异步测试   ImageSource → MainGraphPreprocess → ImageProcess → AsyncInference → IoUTracker
同步测试   ImageSource → MainGraphPreprocess → SyncInference
```

这里的 `ImageSource` 来自测试辅助模块，它把样例图片准备成可供图处理的输入。真实部署的入口通常是服务或解码器（比如 `GliderServer` / `FrameConverterV2`），**别把测试数据源当成必选节点**。

在这两段配置里把相同的词分开读。资源段的 `device` 决定池里的内存向哪里申请，图像处理段的 `device` 决定缩放等操作选哪种后端，模型段的 `device` 由模型运行库读取。即使它们最后用了同一块显卡，含义仍然不同。

同样，`res = ["mem_pool"]` 表示节点使用这个名字的资源。它不是说帧里有一个叫 mem_pool 的目标。资源通常在初始化时取到，帧则在运行中一封一封收到。读到 `initialize` 先想“这个节点以后需要反复用什么”，读到 `exec` 再想“这一帧来了要做什么”。

## 2. 先理解节点选目标的规则：一切都要先有"目标"

假设我们用一张 8 列、4 行的小图代替摄像头画面。橙色的线是我们手工标出的答案，程序收到的画面里没有这条线。

![中间四列白色代表纸箱](tiles.svg)

现在把手绘框擦掉。让计算机自己去找。视频中暂停下来的这一张图叫**一帧**。我们约定它是第 42 帧。下面这张纸是我们替程序做的笔记。

```text
帧号        42
画面        8 格宽，4 格高，保存了每一格的颜色
目标记录    暂时为空
```

在图里，一个节点收到上游的东西，完成自己的工作，再把结果交给下游。现在碰到一个实际问题。检测节点可以看整张图，也可以只看上一站找到的某一小块。怎样告诉它这一次看哪里？

工程里用了一个很巧的办法。入口节点先写一条范围记录，把整个画面圈起来。给这条记录取个类别名叫 **IMAGE**，意思是「这里有一整张图可以拿来处理」。

```text
帧号        42
画面        仍是原来的 32 格
目标记录    10 号    IMAGE    (0, 0, 8, 4)
```

多出来的是一行说明。纸箱在哪儿仍然未知。10 是本例随手选的编号，程序运行时会分配编号。

### 把这行记录对应到 Rust

在标准库的 `src/nodes/graph_preprocess.rs` 中找这句。

```rust,ignore
frame.add_item("IMAGE".to_string(), image_rect);
```

用手盖住括号，先读 `frame.add_item`，意思是「往这帧里加一条目标记录」。再看括号里用逗号分开的两份材料。第一份是类别名 IMAGE，第二份是事先算好的整图范围。这里的 `to_string()` 只是在准备一段文字，不参与图像计算。

### 下一站要找谁？

检测节点得先挑出输入。有两种看起来都说得通的填法。你选哪一种？

- A．我要找杂物，所以请先把已有的杂物记录交给我。
- B．我要在整张图上找杂物，所以请先把整张图交给我。

<details><summary>选好再点开</summary>

选 B。把目光移回上面那张笔记，目标记录里只有 IMAGE。选 A 会找到零项。普通 SyncInference 在没有选中项时可以把帧直接送走。下游收到了第 42 帧，也可能一次模型都没跑。

如果上一站已经找到了三个人，下一站想逐个判断衣服颜色，就应当选已有的 person 记录。决定输入类别时问自己「现在手上已经有什么，准备把哪块图交出去？」

</details>

把刚才的选择题换成代码中的名字。后面会讲到的 `SyncInference` 和 `ImageProcess` 都要先做这几步。

1. 打开帧，看 `frame.items` 里有哪些目标；
2. 用 `class_names` 按 `item.category` 筛选；
3. 对选中的每个目标，用它的 `rect` 从原图上裁图；
4. 同步节点继续执行推理，独立前处理节点把处理好的图交给下游。

也就是说——**节点不是"凭空拿整张图去推"的，它是"拿已存在的目标框去推"的。**

而刚进入图的帧，`frame.items` 是**空的**（入口只填了原图像素）。没有目标，就选不出东西，模型一次也不会跑。

所以需要一个"代表整张图的目标"：类别就叫 `IMAGE`，框就是 `(0, 0, 宽, 高)`。这样整图检测只要在 `image_process.class_names` 里选 `IMAGE`，就能和其他"裁一个人脸去分类"的节点复用同一套选目标/裁剪/推理流程。

这就是 `MainGraphPreprocess` 的职责之一。

## 3. 跟进 `MainGraphPreprocess::exec`

<details class="source"><summary>读源码 · 跳过标记与帧访问</summary>

**S · pplcore-std 0.6.65**　`src/nodes/graph_preprocess.rs` 第 85～112 行

```rust,ignore
async fn exec(&mut self) -> Result<()> {
    if let Ok(mut ea) = self.inp.recv().await {
        self.input_num += 1;
        if ea.info().skipped {
            let stream_id = ea.info().from_addr.unwrap_or_default();
            self.out.send(ea).await.ok();
            self.output_num += 1;
            info!(
                "node[{:?}] input num: {}, output num: {}, stream_id: {}",
                self.name, self.input_num, self.output_num, stream_id
            );
            return Ok(());
        }
        debug!(
            "MainGraphPreprocess get frame {}",
            ea.info().partial_id.unwrap()
        );
        let arc_frame = ea.unpack();
        // let st = std::time::Instant::now();
        {
            {
                let mut frame = arc_frame.write().await;
                let image = frame.images.get_mut("original_image").unwrap();

                // XXX: cuda 的情况下，如果 image 不在 device 上，将其 copy 到 device
                if image.blob.device_ptr() == 0 {
                    debug!("we get in the copy to device in graph preprocess");
                    let new_blob = if let Some(cuda_node) = &self.cuda_memory_node {
                        let img_tensor = image.blob.as_mpp_ref();
                        let dst = copy_tensor_into(&img_tensor, *cuda_node);
                        Some(BlobProxy::from_mpp(dst))
                    } else {
                        None
                    };
                    if let Some(new_blob) = new_blob {
                        image.blob = new_blob;
                    }
                }
```

</details>

### 哪一行真的搬了像素？

展开上面的代码，从 get_mut 开始读。这里先假设这帧没有被标记跳过。

第一次看 Rust，先找等号。单个等号可以读成「把右边的结果交给左边这个名字」，两个等号读成「两边相等吗」。点号表示从前面的东西继续往里找或调用它的功能。花括号圈出一组要做的事。

1. **get_mut**。找到那张名叫 original_image 的图，并允许修改它。这里假设能找到，若没有，unwrap 会触发错误。取到记录本身还没搬像素。
2. **device_ptr() == 0**。这个对象目前没有给出可用的非零设备地址吗？0 指的是地址字段。它和图片第一个像素是黑是白无关。
3. **if let Some**。再确认有没有可用的 CUDA 内存节点。把 Some 读成「有」，None 读成「没有」。这里的内存节点描述向哪里申请内存，与流程图里收发帧的节点含义不同。
4. **as_mpp_ref**。先让底层库按它能理解的形式引用已有数据。本句还没有请求把整张图搬到显卡。
5. **copy_tensor_into**。这里才明确请求把数据复制到目标内存节点。dst 是 destination 的缩写，表示目的地的结果。
6. **image.blob = new_blob**。复制成功拿到新对象后，改掉图片记录中访问数据的入口。以后通过这条记录取图，就会找到新的存储。原有存储何时能回收，还要看是否有人继续使用它。

### 用三次输入验证刚才的理解

| 入口情况 | 第一道判断 | 第二道判断 | 这段代码会调用 copy_tensor_into 吗 |
|---|---|---|---|
| 没有设备地址，配置了 CUDA 内存节点 | 进入 | 有 | 会 |
| 已提供非零设备地址 | 跳过 | 没有执行 | 不会 |
| 没有设备地址，也没有 CUDA 内存节点 | 进入 | 无 | 不会 |

**一个很实用的排查细节。** 源码的 “we get in the copy to device” 调试日志写在第一道判断之后、第二道判断之前。只看到这行日志，能证明程序进入这个分支，不能证明复制已经完成。第三种输入就是反例。

<details class="source"><summary>读源码 · 转换后的图像与整图框</summary>

**S · pplcore-std 0.6.65**　`src/nodes/graph_preprocess.rs` 第 153～191 行

```rust,ignore
        let mut block = if let Some(mem_pool) = self.mem_pool.as_ref() {
            mem_pool.get(target_shape).await
        } else {
            unimplemented!()
        };
        executor.memory_copy(&mut block.as_mpp_mut(), &dst_tensor);
        let dst_image = Image {
            blob: block,
            mat: Mat::one().into(),
            batch_size: 1,
            width: ori_image.width,
            height: ori_image.height,
            stride: target_shape[3] * target_shape[2],
            nbytes: target_shape.iter().product(),
            pixel_format: target_format,
            image_format: ImageFormat::Raw,
            item_idx: None,
        };

        frame.images.insert("original_image".to_string(), dst_image);
    }
}

{
    let mut frame = arc_frame.write().await;
    let image = frame.images.get_mut("original_image").unwrap();

    // XXX: 是否需要加 frame_id or pts 的纠正, 貌似没有标准, 更多是在算法层面处理解码器应该保证正确的东西
    let (image_w, image_h) = (image.width, image.height);
    let image_rect = Rect {
        x1: 0.,
        y1: 0.,
        x2: image_w as f32,
        y2: image_h as f32,
        score: Some(1.0),
    };
    frame.add_item("IMAGE".to_string(), image_rect);
}
```

</details>

按执行顺序拆成 4 步：

1. **从 `inp` 收一封信。** 如果 `skipped == true`，直接把原信发到 `out` 并返回。走这个分支时**不会**创建 `IMAGE`（下游节点也会继续原样转发）。
2. **取共享帧。** `unpack()` 拿出 `ArcFrameResult`，拿写锁修改。
   - 某些平台（如 CUDA）如果原图还在主机内存（`device_ptr() == 0`），这里会先把它拷到设备内存；
   - 如果节点配置了 `pixel_format` 且与当前不同，会把图转换到目标颜色/格式，结果写回 `images["original_image"]`。**所以 `original_image` 这个键不保证永远指向解码器最初那块字节。**（走的是上方第 153 行那段 mem_pool + memory_copy 逻辑。）
3. **造整图框。** 读取当前图宽高 `(image_w, image_h)`，生成矩形 `(0, 0, W, H, score=1.0)`，然后 `frame.add_item("IMAGE", image_rect)`。
   - `add_item` 会分配一个新的 `item_id`（源码不保证就是 0，本书示例假设是 10）。
   - 同时还会按原图宽高生成 `normed_rect`（覆盖整个 0～1 范围）。
4. **交给下游。** 下游只要按类别选目标就行：整图检测选 `IMAGE`，属性模型选 `person`。不需要为"整图"额外设计一套取图协议。

> **💡 一句话记住：**  
> **`IMAGE` 是一个普通的 ItemResult，只不过它的类别叫 IMAGE、框恰好覆盖整张图。它让整图检测能复用"选目标 → 裁图 → 推理"的统一流程。**

### 如果第一段没拷贝，整条链就没拷贝吗？

继续往下找 pixel_format。若指定了目标颜色格式，且与原图格式不同，这里还会走颜色转换。想象原来每格按红、绿、蓝存放，现在接收方要蓝、绿、红。即便两边都在同一块显卡上，仍然需要处理排列。

在该分支中能找到目标形状、颜色转换、向内存池取块、`executor.memory_copy` 和重新写入 original_image。这里的数据复制可能发生在设备内部。看到 copy 这个词，要分别查来源和目的地，不能一律统计成主机到设备。

**自己复述一句。** 当入口已经有设备地址，而且无需转换颜色，能确定的只是上面这两段没有因为这些条件再搬一次。后面裁图、组批、取输出仍可能发生复制。

## 4. 一个"看起来矛盾"的配置

再看火焰同步测试的配置，有两个 `class_names`：

```text
image_process.class_names = ["IMAGE"]   → 从已有目标里裁谁？
model_params.class_names  = ["fire"]    → 这个模型能识别什么类别？
```

它们回答的是**两个完全不同的问题**：

- 前者是"**输入端**挑哪些已有目标来裁图"；
- 后者是"**输出端**这个模型认识哪些类别"（用于后处理类别名、阈值表等）。

如果把 `image_process.class_names` 也改成 `["fire"]` 会怎样？刚进来的帧里只有 `IMAGE` 这个目标，没有一个叫 `fire` 的目标，所以候选列表是空的。`SyncInference` 看到 `items.is_empty()` 就会把帧原样转发，**模型根本不会执行**。这时你无论怎么调 `score_thresh` 都不会有结果——因为根本没有推理发生。

> **⚠️ 小白避坑：** 调试"模型好像没跑"时，先看节点是不是选不到输入目标（`image_process.class_names` 和现有 `items` 的类别对不上、或者目标被 `filtered_nodes` 屏蔽了），再看模型阈值。

## 5. 测试图里的一个"不一致"

异步测试中，`tracker`（跟踪器）配置：

```toml
process_class_names = [ "person" ]
```

而检测模型输出类别是 `["fire"]`。这意味着这条测试里的火焰框**不会被跟踪**——跟踪器只处理 `person`。

这并不影响测试"节点接线是否正确"，但**不要根据测试通过就断言"火焰被赋了 track_id"**。看见测试通过时，还要问一句：它到底验证了什么？

## 6. 纸笔检查

一张 1920×1080 的图进入 `MainGraphPreprocess` 后：

| 东西 | 尺寸/内容 | 说明 |
|---|---|---|
| `images["original_image"]` | 仍是 1920×1080（可能换了内存/颜色格式） | 这是原图本身 |
| 新增的 `IMAGE` 目标 | 框 `(0,0,1920,1080)`，score=1.0 | 这是一个普通的 ItemResult |
| 后面 `CropResize` 的模型输入 | 1280×768 | 是**下一步**才产生的，和原图尺寸可以同时存在 |

## 7. 自测

1. 为什么整图检测需要先有一个 `IMAGE` 目标？如果去掉它，`SyncInference` 会怎样？
2. `MainGraphPreprocess` 收到 `skipped=true` 的帧时会加 `IMAGE` 吗？为什么？
3. 火焰同步测试里，`image_process.class_names` 和 `model_params.class_names` 分别填什么？如果把前一个改成 `["fire"]` 会发生什么？
4. `IMAGE` 的 `item_id` 一定是 0 吗？

<details><summary>参考答案</summary>

1. 因为 `SyncInference` 按 `class_names` 从 `frame.items` 里选已有目标再裁剪；没有 `IMAGE` 就选不到任何目标，帧会被原样转发，模型不执行。
2. 不会。`skipped` 分支直接转发原信并返回，在创建 `IMAGE` 之前就返回了。
3. 分别是 `["IMAGE"]` 和 `["fire"]`。若把前一个改成 `["fire"]`，刚进入的帧只有 `IMAGE` 目标，选不出候选 → 空列表 → 原样转发，模型不执行。
4. 不一定。`add_item` 分配全局递增的 `item_id`，具体值取决于前面已有多少目标；示例中取 10 只是为了讲解。

</details>
