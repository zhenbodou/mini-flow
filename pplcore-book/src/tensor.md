# 从 Image 到 Tensor，内存在谁手里

> **🎯 本章目标**  
> 模型真正吃进去的不是"图片"，而是**张量（Tensor）**。读完这一章，你要能回答：  
> 1. `N`、`H`、`W`、`C` 和 `NHWC` / `NCHW` 分别是什么？  
> 2. 颜色顺序（RGB/BGR）和维度顺序（NHWC/NCHW）为什么是两件独立的事？  
> 3. `stride` 是干什么的？为什么它算错会让画面"斜着"或"错位"？  
> 4. 一块输入内存到底是谁申请的、谁借用的、什么时候能复用？

## 1. 先认识张量：带形状的多维数组

图像是二维像素网格；彩色图每个位置又有几个颜色通道；把多张图放在一起时，还需要知道"这是第几张"。所以模型输入通常用**四维张量**描述。

不用怕"张量"这个词，**先把它理解成"带形状、类型和存放位置的多维数组"**。

### 用一行两个像素数一数

假设一行有 2 个像素：

```text
左像素 RGB = (10, 20, 30)      右像素 RGB = (40, 50, 60)
```

同样这 6 个数，可以按不同顺序摆放：

```text
NHWC  shape [1, 1, 2, 3]    10 20 30   40 50 60     先排同一像素的三个颜色
NCHW  shape [1, 3, 1, 2]    10 40   20 50   30 60   先排整张图的同一个通道
BGR 的 NHWC  shape [1,1,2,3] 30 20 10   60 50 40   只改颜色含义，布局仍是 NHWC
```

- `N` = 样本数（batch 大小）
- `H` = 高
- `W` = 宽
- `C` = 通道数

**关键点：**

- `NHWC` / `NCHW` 说的是**这四个维度的排列顺序**（数据怎么排）；
- `RGB` / `BGR` 说的是**三个通道数字分别代表什么颜色**（含义怎么读）；
- 两件事独立：BGR 的图也可以排成 NCHW，RGB 的图也可以排成 NHWC。

> **⚠️ 小白避坑：** 只改了 shape 顺序、没搬数据，等于"贴了新标签但内容没动"。看下面的源码就明白。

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
```

</details>

`AxesOrder::transpose_shape` 只改**形状数组**里的数字顺序（`[N,H,W,C]` 换成 `[N,C,H,W]`）。**真实的数据有没有被搬成 NCHW，要接着看 `DataCache::convert`。** 就像把一张写着"长×宽"的标签换成"宽×长"，盒子里的东西并不会自动转身。

## 2. `stride`：每一行实际占多少字节

想象一行有 6 个有效像素字节，但硬件为了对齐，每行实际分配了 8 字节：

```text
内存:  [第1行 6 字节有效][2 字节填充] [第2行 6 字节有效][2 字节填充] ...
偏移:   0 ... 5     6 7              8 ... 13        14 15
```

如果程序以为第二行从偏移 6 开始读，它会把第一行末尾的 2 个填充字节当成第二行的开头。**每行都错 2 个字节，整张图看起来就会倾斜/错位。**

> **什么时候会碰到 stride？**  
> - 读回模型输入/输出张量时；
> - 把设备内存拷贝到主机、准备保存调试图片时；
> - 图像解码/编码后的行对齐。
>
> **先确认你拿到的 `stride` 是哪一维的、单位是字节还是元素，再算偏移。**

## 3. 谁申请空间？什么时候能复用？

前处理完成后，图片可能躺在：

- **主机内存（host）**：CPU 能直接读写；
- **设备内存（device）**：GPU/NPU 上的显存，`blob.device_ptr() != 0` 表示在设备上。

`Image.blob` 是一个 `BlobProxy<u8>` 把手：它告诉你"像素在哪、多大、怎么读"，但不一定拥有那块内存。`Image.mat` 和 `item_idx` 则是坐标和归属信息（见 [crop.md](crop.md)）。

### 3.1 内存池 `MemoryPool`

<details class="source"><summary>读源码 · 由参数创建池和取块</summary>

**S · pplcore-std 0.6.65**　`src/resources/memory_pool.rs` 第 20～41、50～55 行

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
```

</details>

内存池是一块**提前申请好的大内存**（图顶层的资源 `mem_pool`，所有流共享）。节点按形状向它"取一块"（`get(shape)`），用完由引用计数归还。好处是避免每个目标、每一帧都向系统申请/释放显存。

### 3.2 `borrow_input`：直接借模型输入的内存

`SyncInference` 默认 `borrow_input = true`。意思是：**能不能不另外申请一块前处理缓存，直接把"模型的输入 buffer"借来写裁剪结果？**

但只有模型满足条件才行：

<details class="source"><summary>读源码 · 能否借输入内存</summary>

**S · pplcore-std 0.6.65**　`src/models/model/mod.rs` 第 492～521 行

```rust,ignore
if borrow_input {
    let inputs = model.file.count_inputs();

    match inputs == 1 {
        false => {
            // 多输入不支持 borrow_input
            borrow_input = false;
        }
        true => {
            let dtype = session.input_dtype(0);
            let shape = session.input_shape(0);
            // f32 or NCHW
            if dtype != mpp::DTypeRef::uint8().into() || (shape.len() == 4 && shape[3] > 4)
            {
                borrow_input = false;
            }
        }
    }
    if borrow_input {
        session.alloc_input(0, true);
    }
}
```

</details>

当前这版代码的判断：

1. 只能**单输入**（多输入直接关闭）；
2. 输入 dtype 必须是 `UInt8`；
3. 如果 shape 是四维且最后一维（`shape[3]`）大于 4，也关闭（注释写的就是 "f32 or NCHW" 这种情形）。

关闭后，`SyncInference` 会用前面提到的内存池自己申请缓存。**这里的判断是这一版的具体逻辑，不要把它当成对所有模型的通用识别。**

### 3.3 `BatchInput`：把分散的图片和一块大内存装在一起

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
        // ...
    }
}
```

</details>

两个值得注意的点：

1. `mem` 是**可选**的统一大块内存：同步路径在 `borrow_input`/内存池成功时传 `Some(cache)`；异步路径图片已经各自存在于 `Image` 里，传 `None`。
2. 如果传了 `mem` 且真实字节数不为 0，`nbytes` 会被改成**整块 mem 的字节数**。这会影响后面"按字节数选 batch 档位"的计算（见 [session.md](session.md) 的三个 batch 数）。

### 3.4 `to_tensor` 与 `DataCache::convert`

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
    // get frame_ids for debugging ...
    let images: Vec<&Image> = self
        .data
        .iter()
        .flat_map(|(images, _)| images.clone())
        .collect();
    cache.convert(origin, &images, padding)
}
```

</details>

它把 `data` 里所有分组里的图片按顺序**展平**成一个列表，连同可选的大块内存 `origin` 一起交给 `DataCache::convert`。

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

`convert` 的逻辑可以概括为：

- **快路径（`forward`）**：输入是 `UInt8`，且 `axes_order` 是 `NHWC`，或者最后一维通道数是 1（单通道）。这时图数据本身就可以直接当模型输入用（如可兼容的 `origin` 也满足），在 `padding` 分支里从大块内存切出目标大小 reshape 即可。
- **注意**：`forward` 快路径里 `padding == false` 的分支写着 `unimplemented!()`，说明不是所有组合都可用。
- **慢路径/常规路径**：按目标 `memory_node` 分配一块 `padding_shape` 大小的张量，把每张图 `memory_copy` 到对应位置，再把它们作为整批视图返回。

> **💡 一句话记住：**  
> 内存归属的链条是：**内存池或模型输入 buffer（谁持有）→ `Image.blob`（指向哪）→ `BatchInput`（怎么凑成批）→ `DataCache::convert`（排成模型要的张量）→ `Tensor`（交给 MPP）。**

## 4. 算一笔账：输入到底有多大

以紧凑的 `UInt8` 三通道、1280×768 为例：

```text
单张字节数 = 1280 × 768 × 3 = 2,949,120 字节 ≈ 2.81 MiB
8 张 = 23,592,960 字节 ≈ 22.5 MiB
```

如果元素类型是 `Float32`（每个元素 4 字节）：

```text
单张 = 1280 × 768 × 3 × 4 = 11,796,480 字节 ≈ 11.25 MiB
8 张 ≈ 90 MiB
```

这还只是**单份紧凑输入的理论值**，不包含输出张量、行对齐 padding、设备工作区和并发实例。

## 5. 常见问题与排障

| 你看到的现象 | 先查什么 | 为什么 |
|---|---|---|
| 画面颜色整体偏蓝/偏红 | `pixel_format`、RGB/BGR 转换 | 通道含义反了 |
| 画面斜成条纹、逐行错位 | `stride`、布局、通道顺序 | 每行或每个通道偏移算错 |
| 每个人的裁剪图都是第一个人 | 批内偏移、cache 偏移、`item_idx`、`batch_index` | 写入位置/归属映射串了 |
| 模型报输入 dtype/shape 不符 | `param.json` 的 `inputs[].tensor_dtype/tensor_shape` 与 `axes_order` | 配置和实际张量不一致 |
| 多输入模型 `borrow_input` 不生效 | 检查模型输入个数 | 只有单输入才可能借 |

> **提醒：** `Tensor` 也只是一个"带类型/形状/地址的视图"，它并不承诺数据连续。用 `ndarray` 或 MPP 访问时，先确认 stride/连续性，尤其是后面要讲的 NCHW 零拷贝视图（见 [layouts.md](layouts.md)）。

## 6. 自测

1. 一行两个像素 RGB=(10,20,30)/(40,50,60)，写成 NCHW 时 shape 和排列分别是什么？
2. `AxesOrder::transpose_shape` 会搬动像素数据吗？真正决定数据怎么排的是谁？
3. 一行有效 6 字节、每行实际占 8 字节，第二行第一个有效字节在内存的偏移是多少？
4. 同步推理里 `borrow_input` 什么情况下会被关闭？关闭后内存池多大？

<details><summary>参考答案</summary>

1. shape 是 `[1, 3, 1, 2]`，排列是 `10 40 20 50 30 60`（先放整张图的红色通道，再绿色、蓝色）。
2. 不会，`transpose_shape` 只改 shape 元数据；真正决定数据布局的是 `DataCache::convert`（是否 `memory_copy`、是否走 forward 快路径）。
3. 偏移 8。
4. 多输入、输入 dtype 不是 UInt8、或四维 shape 的最后一维大于 4 时关闭；关闭后 `SyncInference` 创建内存池，大小是 `batch_size * model.input_size()`。

</details>
