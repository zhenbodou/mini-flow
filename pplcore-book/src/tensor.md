# 从 Image 到 Tensor，内存在谁手里

图像是二维像素网格。彩色图每个位置又有三个通道。把多张图放在一起，通常要四个维度才能描述数据。Tensor 可以先理解为带形状、类型和存储位置的多维数组。

## 先数六个数字

一行两个像素，左边 RGB=(10,20,30)，右边 RGB=(40,50,60)。固定颜色解释不变，仅改变排列。

```text
NHWC  [1,1,2,3]    10 20 30   40 50 60       先取同一像素的三个颜色
NCHW  [1,3,1,2]    10 40   20 50   30 60     先取整张图的一种颜色
BGR 的 NHWC         30 20 10   60 50 40       交换颜色含义，布局仍是 NHWC
```

N 是样本数，H 是高，W 是宽，C 是通道数。把 shape 的四个数顺序改了，底层六个数如果仍按旧顺序读取，颜色就错。`AxesOrder::transpose_shape` 操作的是形状；真实数据是否转换要接着读 DataCache。

<details class="source"><summary>读源码 · 维度顺序和形状变换</summary>

**S · pplcore-std 0.6.65**　`src/core/mod.rs` 第 17～41 行

```rust,ignore
#[derive(Deserialize, Default, Copy, Clone, Serialize, Debug, Eq, PartialEq)]
pub enum AxesOrder {
    NCHW,
    #[default]
    NHWC,
}

impl AxesOrder {
    pub fn order(&self) -> [usize; 4] {
        match self {
            Self::NCHW => [0, 3, 1, 2],
            Self::NHWC => [0, 1, 2, 3],
        }
    }

    pub fn transpose_shape(&self, s: &mut [usize]) {
        if matches!(self, Self::NCHW) {
            s.swap(1, 3);
            s.swap(2, 3);
        }
    }
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
```

</details>

<details class="source"><summary>读源码 · 为什么有些输入能直接使用</summary>

**S · pplcore-std 0.6.65**　`src/models/model/data_cache.rs` 第 55～95 行

```rust,ignore
pub fn convert(
    &mut self,
    origin: Option<mpp::Tensor>,
    images: &[&Image],
    padding: bool,
) -> Result<mpp::Tensor> {
    if images.is_empty() {
        return Err(anyhow!("empty input for inference"));
    }

    // n, the shape of an image
    let mut padding_shape = images[0].blob.shape().to_vec();

    // NHWC 原图和所有 channel = 1 的都能直接 forward
    let forward = matches!(self.dtype.to_enum(), mpp::DTypeEnum::UInt8)
        && (matches!(self.axes_order, AxesOrder::NHWC)
            || padding_shape[padding_shape.len() - 1] == 1);
    if let Some(origin) = origin {
        let compatible = match self.compatible {
            Some(compatible) => compatible,
            None => {
                let compatible = self.memory_node.is_compatible_with(origin.memory_node());
                self.compatible.replace(compatible);
                compatible
            }
        };

        if forward && compatible {
            if padding {
                let origin_bytes = origin.size_in_bytes();
                let target_bytes = self.shape.iter().product::<usize>();
                assert!(origin_bytes >= target_bytes);
                let origin = origin.reshape_into(&[origin_bytes]);
                let origin = origin.select_range_into(0, 0..target_bytes);
                return Ok(origin.reshape_into(&self.shape));
            } else {
                // we have no slice_into
                unimplemented!()
            }
        }
    }
```

</details>

<details class="source"><summary>读源码 · 需要搬运时怎样逐样本复制</summary>

**S · pplcore-std 0.6.65**　`src/models/model/data_cache.rs` 第 115～144 行

```rust,ignore
let memory_node = if images[0].blob.device_ptr() != 0 {
    mpp::MemoryNode::default_device()
} else {
    mpp::MemoryNode::default_host()
};
let origin = if self.memory_node.is_compatible_with(memory_node) && !forward {
    images.iter().map(|image| image.blob.as_mpp_ref()).collect()
} else {
    if self.origin.is_none() {
        self.origin = Some(
            mpp::Tensor::builder()
                .shape(&padding_shape)
                .memory_node(self.memory_node)
                .dtype(mpp::DType::uint8())
                .alloc(),
        );
    }
    let cache = self.origin.as_mut().unwrap();
    let mut mems = vec![];
    for (i, image) in images.iter().enumerate() {
        let mut cache = cache.sub_mut(0, i, i + 1);
        self.comp_node
            .memory_copy(&mut cache, &image.blob.as_mpp_ref());
    }
    for i in 0..images.len() {
        mems.push(cache.sub(0, i, i + 1));
    }

    mems
};
```

</details>


以紧凑的 UInt8 三通道、1280×768 为例，每张 2,949,120 字节，8 张 23,592,960 字节，也就是 22.5 MiB。同样元素数若是 Float32，每个元素 4 字节，总量 90 MiB。这只是单份紧凑输入的理论值，不含输出、对齐、设备工作区和并发实例。

## stride 的问题用一排小格子看

假设一行有效像素占 6 字节，后端为了对齐每行放 8 字节。第二行从偏移 8 开始。如果错误地从 6 开始读，前两个字节就是填充。每行都错一点，最终画面倾斜。一个 batch 中相邻样本的起点也可能有物理间距。先确认你拿到的 stride 是哪一维、单位是字节还是元素，再算偏移。

## 谁申请空间，什么时候能用

<details class="source"><summary>读源码 · 由参数创建池和取块</summary>

**S · pplcore-std 0.6.65**　`src/resources/memory_pool.rs` 第 20～41 行

```rust,ignore
    pub fn new(_: String, args: &Args) -> Result<Self> {
        let params: Params = args["params"].clone().try_into().unwrap();
        Self::by_params(&params)
    }

    pub fn by_params(params: &Params) -> Result<Self> {
        let memory_node = mpp::MemoryNode::load(&params.device)?;
        Ok(Self {
            pool: Arc::new(pool::Pool::new(params.nbytes, MppAllocator(memory_node))),
            memory_node,
        })
    }

    pub fn memory_node(&self) -> mpp::MemoryNode {
        self.memory_node
    }

    #[inline]
    pub async fn get(&self, block_shape: [usize; 4]) -> BlobProxy<u8> {
        self.pool.get(&MppShape(block_shape)).await
    }
}
```

</details>

<details class="source"><summary>读源码 · 记录 nbytes 与内存位置</summary>

**S · pplcore-std 0.6.65**　`src/models/model/batch_input.rs` 第 17～49 行

```rust,ignore
pub fn new(
    mem: Option<BlobProxy<u8>>,
    data: Vec<(Vec<&'a Image>, &'a ArcFrameResult)>,
) -> Self {
    let mut nbytes = data
        .iter()
        .flat_map(|(images, _)| images.iter().map(|image| image.nbytes))
        .sum();
    if let Some(mem) = mem.as_ref() {
        assert!(nbytes <= mem.nbytes());
        // 固定内存模式，nbytes 应该是 bind_input/borrow_input 的内存大小
        if nbytes != 0 {
            nbytes = mem.nbytes();
        }
    }
    let memory_node =
        if let Some(image) = data.iter().flat_map(|(images, _)| images.iter()).next() {
            if image.blob.device_ptr() != 0 {
                mpp::MemoryNode::default_device()
            } else {
                mpp::MemoryNode::default_host()
            }
        } else {
            mpp::MemoryNode::default_host()
        };
    Self {
        mem,
        memory_node,
        data,
        nbytes,
        #[cfg(feature = "image_rs")]
        dump_channels: None,
    }
```

</details>

<details class="source"><summary>读源码 · 包装已有内存与展平图片列表</summary>

**S · pplcore-std 0.6.65**　`src/models/model/batch_input.rs` 第 94～128 行

```rust,ignore
pub(super) async fn to_tensor(
    &self,
    cache: &mut DataCache,
    padding: bool,
) -> Result<mpp::Tensor> {
    let origin = self.mem.as_ref().map(|mem| unsafe {
        mpp::TensorRef::builder()
            .shape(mem.shape())
            .host_addr(mem.host_ptr() as _)
            .device_addr(mem.device_ptr() as _)
            .memory_node(self.memory_node)
            .dtype(mpp::DType::uint8().into())
            .from_raw_parts()
    });

    // get frame_ids for debugging
    debug!("frame_id list for BatchInput.to_tensor: {:?}", {
        let mut frame_ids = vec![];
        for (images, frame) in &self.data {
            let frame_w = frame.read().await;
            let frame_id = frame_w.frame_id;
            let length = images.len();
            // repeat frame_id for each image
            frame_ids.extend(vec![frame_id; length]);
        }
        frame_ids
    });

    let images: Vec<&Image> = self
        .data
        .iter()
        .flat_map(|(images, _)| images.clone())
        .collect();
    cache.convert(origin, &images, padding)
}
```

</details>


- 内存池路径先准备一块可容纳输入的区域，多张子图按偏移写入。缓存把手还被下游持有时，底层内容仍需有效。
- borrow_input 路径尝试复用模型会话提供的输入空间。是否真能借到要看 ModelSession 构建和模型约束。某一步省掉复制不等于整条管线零复制。
- BatchInput 可以同时知道一块连续 mem 和若干张 Image 的来源，也可以只拿到分散的 Image。to_tensor 最后调用 cache.convert，由它检查类型、布局、内存节点兼容性和 padding。

这里有个很具体的限制。当前 DataCache 中，输入为 UInt8 且 NHWC 或最后一维是单通道时才满足 forward 条件。若还提供了兼容的 origin，该快速路径在 padding 分支中切出目标大小；其中的非 padding 分支写着 unimplemented!。这说明不能凭函数名保证所有组合可用，也不能推断正常配置一定会走到这个分支。

**检查题**：调试图整体偏蓝，先查 RGB/BGR；图像斜成条纹，先查 stride 和布局；所有人的图都显示第一人，先查批内偏移和 item_idx。每一种只是排查起点。
