# 一张图有五个人，为什么会推两次

`batch_size` 的单位是模型样本。整图检测一般一帧一张输入；人体属性模型可能一帧有五个输入；空帧还可能一个都没有。拿 `batch_size=3`，帧 A 有五个人 A1～A5，帧 B 有 B1 一个人。我们手动执行 `src/utils/batching.rs`。

![两帧拆成两批](batch.svg)

<details class="source"><summary>读源码 · 元素、容器和三个计数</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 3～28 行

```rust,ignore
pub trait ElemsIn {
    type Container;
    type Element;

    fn elements(&self) -> &[Self::Element];
    fn container(&self) -> &Self::Container;
}

pub type Batch<'a, T> = Vec<(&'a [<T as ElemsIn>::Element], &'a <T as ElemsIn>::Container)>;

pub struct Batching<T: ElemsIn> {
    elems: VecDeque<T>,
    offset: usize,
    num: usize,
    batch_size: usize,
}

impl<T: ElemsIn> Batching<T> {
    pub fn new(batch_size: usize) -> Self {
        Self {
            elems: VecDeque::new(),
            batch_size,
            num: 0,
            offset: 0,
        }
    }
```

</details>

<details class="source"><summary>读源码 · 选择下一批切片</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 40～71 行

```rust,ignore
pub fn get_batch(&mut self, flush: bool) -> Option<Batch<T>> {
    if self.num >= self.batch_size || (flush && self.num > 0) {
        Some(self.get_batch_or_rest())
    } else {
        None
    }
}

fn get_batch_or_rest(&mut self) -> Batch<T> {
    let mut num = self.num.min(self.batch_size);
    let mut offset = self.offset;
    self.num -= num;
    self.offset += num;
    let mut ans = vec![];
    for elem in &self.elems {
        let elements: &[<T as ElemsIn>::Element] = elem.elements();
        if elements.len() < offset {
            offset -= elements.len();
            continue;
        }
        if let Some(x) = num.checked_sub(elements.len() - offset) {
            num = x;
            ans.push((&elements[offset..], elem.container()));
        } else {
            ans.push((&elements[offset..offset + num], elem.container()));
            break;
        }

        offset = 0;
    }
    ans
}
```

</details>

<details class="source"><summary>读源码 · 入队和整帧取出</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 90～103 行

```rust,ignore
    pub fn push(&mut self, elem: T) {
        self.num += elem.elements().len();
        self.elems.push_back(elem);
    }

    pub fn pop(&mut self) -> Option<T> {
        let l = self.elems.front()?.elements().len();
        if self.offset < l {
            return None;
        }
        self.offset -= l;
        self.elems.pop_front()
    }
}
```

</details>


## 先把三个量拆开

- elems 是一队容器。每个容器带着属于一帧的元素及其来源。len() 数容器。
- num 是还没有划给批次的元素总数。每次 push 加入元素数量，每次 get_batch 成功就减去本批数量。
- offset 记录从当前队首开始已有多少个元素划给批次，但对应整帧尚未移出。pop 一帧时扣除那一帧的元素数。

| 刚执行的动作 | 队中容器 | num | offset | 得到什么 |
|---|---|---:|---:|---|
| push(A) | A | 5 | 0 | 尚未推理 |
| get_batch(false) | A | 2 | 3 | A1 A2 A3 |
| 推完，尝试 pop | A | 2 | 3 | None，3 小于 A 的长度 5 |
| 再 get_batch(false) | A | 2 | 3 | None，没凑够 3 |
| push(B) | A B | 3 | 3 | 现在够了 |
| get_batch(false) | A B | 0 | 6 | A4 A5 B1 |
| 推完，pop | B | 0 | 1 | A 可以向下游发 |
| 再 pop | 空 | 0 | 0 | B 也可以发 |

**第二批如何从 A4 开始？** 函数先把旧 offset=3 存入局部变量。面对 A 的长度 5，跳过前三个，还剩 2，取 `elements[3..]`。本批还缺 1，局部 offset 归零，再从 B 取一个。结构体中的 self.offset 同时已经累计到 6。一个是切下一段的游标，一个是判断哪些整帧可移出的账。

注意表中第六行 num 已经是 0，队列仍然持有 A、B。`is_empty()` 看的是容器队列。get_batch 先划出切片，模型执行成功后，调用方才用 pop 释放完整帧。不能把「已划给某批」等同于「已经成功推完」。

## 如果 B 迟迟不来

A 还差两人时，get_batch(false) 返回 None。某次接收没有得到信，节点改用 get_batch(true)，只要 num 大于 0 就取剩余部分。于是第二批只有 A4、A5，完成后即可发 A。`flush` 在这里是允许取不足一批的尾部，不会凭空创造第三个真实人。

<details class="source"><summary>读源码 · 时间上下界与环境变量</summary>

**S · pplcore-std 0.6.65**　`src/utils/timeout_scaler.rs` 第 6～15 行

```rust,ignore
// 环境变量
static DISABLE_SCALER_ENV: &str = "PPLCORE_STD_DISABLE_TIMEOUT_SCALER";
// 最小超时时间，单位：ms
static MINIMUM_TIMEOUT: u64 = 40;
// 缓存内有数据不可长时间等待
// 默认每路帧最大缓存深度 16，最大深度是 4: det-pf-pf-pb
// 16 / 25 * 1000 = 640ms
// 最大支持 25 fps、同时处理多 batch 模型推理并等待 640ms
// 最大超时时间，单位：ms
static MAXIMUM_TIMEOUT: u64 = 160;
```

</details>

<details class="source"><summary>读源码 · 有缓存与无缓存时的等待</summary>

**S · pplcore-std 0.6.65**　`src/utils/timeout_scaler.rs` 第 61～97 行

```rust,ignore
pub fn timeout(&self, is_empty: bool) -> Duration {
    if self.disable_scaler {
        return self.default_timeout;
    }

    match is_empty {
        true => self.timeout,
        // 缓存中有数据，设置最大等待上限时间
        false => Duration::from_millis(self.timeout.as_millis().min(MAXIMUM_TIMEOUT as _) as _),
    }
}

pub fn add(&mut self, times: usize) {
    if self.disable_scaler || self.batch_size == 1 {
        // 不需要切 timeout
        return;
    }

    let ms = Instant::ZERO.elapsed().as_millis() as f32;
    let index = ((ms / self.step).floor() % (self.cache.len() as f32)) as usize;

    unsafe {
        // 未命中上次缓存，视为要覆盖缓存了，这时候需要用之前的缓存计算可用的 timeout
        if self.prev_index != index {
            // 计算新的 timeout
            let avg_count = self.cache.iter().sum::<usize>() as f32
                / self.cache.len() as f32
                / self.batch_size as f32;
            // 频率极低，直接锁最低 timeout
            let timeout = if avg_count < 1. {
                Duration::from_millis(MINIMUM_TIMEOUT as _)
            } else {
                let ms = (self.step * avg_count)
                    .max(MINIMUM_TIMEOUT as _)
                    .min(MAXIMUM_TIMEOUT as _);
                Duration::from_millis(ms as _)
            };
```

</details>


超长等待会让稀疏输入卡在尾批。启用调节时，缓存非空的等待会受 160 毫秒上限约束，add 结合近期推理次数调整等待，代码中可见 40 毫秒下界。关闭调节时 timeout 直接返回配置的 default_timeout。这里谈的是接收等待时间，不是模型执行截止时间，更不是端到端延迟承诺。

**再做一道**：容量 4，先来 A 两张，后到 B 三张。第一批是 A1 A2 B1 B2，只能发 A；B3 等下一批或 flush。去[动手实验](lab.md)切换人数试试。
