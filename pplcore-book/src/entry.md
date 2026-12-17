# 整图入口为什么要新增 IMAGE

把火焰测试图的两段配置放在一起读。先找 `connections`，再按其中的名字定位节点。图内 nodes 与顶层 nodes 都可能出现。遇到图内找不到的 preprocess，要向文件前面找。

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


```text
异步测试   ImageSource → MainGraphPreprocess → ImageProcess → AsyncInference → IoUTracker
同步测试   ImageSource → MainGraphPreprocess → SyncInference
```

这里的 ImageSource 来自测试辅助模块。它把样例图片准备成可供图处理的输入。真实部署可能从服务或解码器接入，别把测试数据源当成必选节点。

## 跟进 MainGraphPreprocess::exec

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
```

</details>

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
// {
```

</details>


1. 从 inp 收信。如果 skipped 为真，直接把原信发到 out 并返回。该次调用不会在这里新建 IMAGE。
2. 对正常信封，unpack 取得共享帧。需要格式转换的分支会准备目标内存，把结果重新写入 original_image。这个键不保证永远指向解码器最初那块字节。
3. 读取当前图宽高，生成左上角 (0,0)、右下角 (W,H)、score 为 1 的矩形，调用 add_item 增加 IMAGE。
4. 下游只要按类别选目标就行。整图检测选择 IMAGE，属性模型可以选择 person，不必为整图额外设计一套取图协议。

## 一个看起来矛盾的配置

火焰测试的 image_process.class_names 写 IMAGE，model_params.class_names 写 fire。前者回答「从已有目标里裁谁」，后者回答「这个模型能识别什么」。若把前者也改成 fire，刚进来的空白结果只有 IMAGE，候选列表就会空，SyncInference 很可能原样转发而不执行模型。

再看异步测试，第 218～219 行附近的 tracker 只处理 person，而配置里的检测类别为 fire。这条测试可以学习节点接线，不能据此断言火焰被赋了跟踪 ID。看见测试通过时还要问它到底验证了什么。

**纸笔检查**：1920×1080 图片进入该分支后，新增的 IMAGE 宽高是多少？仍是 1920×1080。1280×768 是后续 CropResize 的模型输入目标，二者可以同时存在。
