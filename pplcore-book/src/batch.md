# 一张图有五个人，为什么会推两次

> **🎯 本章目标**  
> `batch_size` 到底数的是什么？为什么一帧里 5 个人、`batch_size=3` 就要推两次？为什么一帧会被拆到两批里，却要等两批都推完才发给下游？读完你要能：  
> 1. 分清楚 `Batching` 里的 `elems`、`num`、`offset` 三个量；  
> 2. 手推 `get_batch` / `pop` 的每一步；  
> 3. 理解 `flush` 和 `timeout` 是干什么的。

## 1. 先看清"样本"的单位

`batch_size` 数的是**模型样本**，不是帧：

- 整图检测模型：一帧 = 1 张输入图 = 1 个样本；
- 人体属性模型：一帧有 5 个人 = 5 张裁剪小图 = 5 个样本；
- 空帧：0 个样本（直接转发，不占批次）。

拿 `batch_size = 3`、帧 A 有 5 个人 A1～A5、帧 B 有 B1 一个人来手动执行 `src/utils/batching.rs`：

![两帧拆成两批](batch.svg)

**预期结果：**

- 第一批：A1、A2、A3 → 推完，但 A 还有 A4、A5 没推，**A 不能发走**；
- 第二批：A4、A5、B1 → 推完，A 和 B 的所有目标都推完了，**A、B 都可以发走**。

这就是标题"一张图有五个人，为什么会推两次"：**因为要凑够 3 个样本，而一帧有 5 个样本，只能拆成两批；但发帧是按"完整帧"发的。**

## 2. 先看 `Batching` 的源码

`Batching<T>` 是一个泛型队列：`T` 是任何"能数出元素、又知道元素属于哪个容器"的包。Sync 路径和 Async 路径都复用它。

### 2.1 元素、容器和三个计数

<details class="source"><summary>读源码 · 元素、容器和三个计数</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 3～38 行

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

先分清三个量，它们是整章的核心：

| 字段 | 白话说 | 每次什么时候变 |
|---|---|---|
| `elems: VecDeque<T>` | 排队的**容器**（一帧就是一个容器） | `push` 加入一个；`pop` 移出一个 |
| `num: usize` | 队列里**还没划给任何批次**的元素总数 | `push` 加上这帧元素数；`get_batch` 减去本批取走的数量 |
| `offset: usize` | 从**队首容器**开始，已经有多少个元素被划走了（对应的整帧还没移出队列） | `get_batch` 增加本批数量；`pop` 减去弹出那帧的元素数 |
| `batch_size` | 一批最多装多少个元素（容量上限） | 构造时固定 |

**一个关键的命名陷阱**：`ElemsIn` 里 `Element` 是"要被数的东西"——同步路径是 `usize`（`item_id`），异步路径是 `Image`。`Container` 是"携带这些元素并知道它们归属谁"的东西——两条路径都是 `ArcFrameResult`。

### 2.2 `get_batch`：划走下一批元素

<details class="source"><summary>读源码 · 选择下一批切片</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 40～79 行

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

读法拆解：

1. **什么时候能取批？** `num >= batch_size`（攒够一批）或者 `flush && num > 0`（超时了，把不足一批的尾巴也取走）。否则返回 `None`。
2. **本批取多少？** `num = self.num.min(self.batch_size)`。`self.num` 和 `self.offset` **立刻更新**，表示这些元素已经"划出去"了（但整帧还留在 `elems` 里）。
3. **从哪儿开始切？** 函数先用局部变量 `offset = self.offset`（队首容器已经划走多少个元素）开始遍历：
   - 如果当前容器的元素数都不到 `offset`，说明整个容器都已经划完了，跳过它并 `offset -= elements.len()`；
   - 否则，从当前容器的 `elements[offset..]` 开始切：
     - 如果这个容器剩下的元素不够本批所需（`checked_sub` 返回 `Some(剩余)`），把剩下全部放进本批，继续下一个容器；
     - 如果够了（`None`），取前 `num` 个放进本批，然后 `break`。
   - 每切完一个容器，局部 `offset = 0`。

### 2.3 `push` 和 `pop`

<details class="source"><summary>读源码 · 入队和整帧取出</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 88～103 行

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
```

</details>

- `push`：把帧放进队尾，并把它的元素数加到 `num`。
- `pop`：**只看队首容器**。如果 `offset < 队首帧的元素数`，说明这帧还有元素没划进任何批次/没推完，返回 `None`（不能发）；否则说明这帧的所有元素都已经划走并推完了，`offset` 减去它的长度，返回这帧（可以发了）。

> **⚠️ 关键理解：** `pop` 返回的是**整帧**，不是一批。它要求队首帧的所有元素都已经完成（`offset >= 该帧元素数`）。因为帧是按顺序 push 的，只要队首完成，后面的帧可能也完成了，所以调用方会一直 `while let Some(...) = pop()` 把所有完成的帧都发走。

**把三个计数器分开。** 在纸上画 A、B 两个信封，每个信封里放若干张写着目标号的小纸条。取批时数小纸条，发送时数信封。假设一批拿到 A 的 2 张和 B 的 1 张。

- 这批按来源分了两组，所以外层 `batch.len()` 是 2。
- 模型实际要处理 2 + 1 = 3 份输入，所以把各组长度相加得到 3。
- 假如 B 原有 4 张纸条，这批之后 B 仍缺 3 份结果。等本批算完，能交出去的完整信封只有 A。

看到代码里的数字 2、3、1 都叫“数量”时，先在旁边写上单位。特别留意 offset，组批器用它记已经划走的样本进度，和图像内存里按字节算的偏移量没有换算关系。

## 3. 手推一遍：A 有 5 个，B 有 1 个，容量 3

| 刚执行的动作 | 队中容器 | num | offset | 得到什么 | 能 pop 吗 |
|---|---|---:|---:|---|---|
| 初始 | 空 | 0 | 0 | — | 不能 |
| `push(A)` | A(5) | 5 | 0 | — | `offset=0 < 5`，不能 |
| `get_batch(false)` | A(5) | 2 | 3 | 批 1 = A1 A2 A3 | 推完后 `offset=3 < 5`，不能发 A |
| 再 `get_batch(false)` | A(5) | 2 | 3 | `None`（2 < 3，没凑够） | — |
| `push(B)` | A(5), B(1) | 3 | 3 | — | 现在够了 |
| `get_batch(false)` | A(5), B(1) | 0 | 6 | 批 2 = A4 A5 B1 | 见下方切法 |
| 推完，`pop()` | B(1) | 0 | 1 | 返回 **A** | `6 ≥ 5`，A 的 5 个都推完了 |
| 再 `pop()` | 空 | 0 | 0 | 返回 **B** | `offset=1 ≥ 1`，B 的 1 个推完了 |
| `pop()` | 空 | 0 | 0 | `None` | 没容器了 |

### 第二批为什么从 A4 开始？

进入 `get_batch_or_rest` 时：

- `self.num = 3`，`self.offset = 3`
- 本批要取 `num = min(3, 3) = 3`
- 局部 `offset = 3`

遍历 `elems`：

1. 第一个容器 A 有 5 个元素。`elements.len()` 是 5，不小于 `offset=3`，所以不跳过。
2. `num.checked_sub(elements.len() - offset)` = `3.checked_sub(5 - 3)` = `3.checked_sub(2)` = `Some(1)`：
   - 把 `&elements[3..]`（也就是 A4、A5）放进本批；
   - `num` 变成 1；
   - 继续下一个容器，局部 `offset = 0`。
3. 第二个容器 B 有 1 个元素。`1.checked_sub(1 - 0)` = `1.checked_sub(1)` = `Some(0)`：
   - 把 `&elements[0..]`（B1）放进本批；
   - `num` 变成 0；循环结束。

注意此时**结构体里的 `self.offset` 已经累计到 6**（3 + 3），而函数内部用的 `offset` 是一个局部游标。一个是"记录哪些整帧可以移出"的账本，一个是"这一批从哪开始切"的游标，不要混。

## 4. 如果 B 迟迟不来：`flush` 和超时

A 还差 2 个样本时，`get_batch(false)` 返回 `None`。如果一直等不到新帧，队列里的 A4、A5 就会永远卡着发不出去。

`SyncInference` 的做法是：**接收等待超时后，把 `flush` 置为 `true`，再调 `get_batch(true)`**：

```rust,ignore
let flush = if let Some(mut env) = self.inp.try_recv(timeout).await... {
    // 收到了
    ...
    false
} else {
    // 等超时了：把剩下的处理完
    true
};
```

`get_batch(true)` 的条件是 `flush && num > 0`：只要还有没划走的元素，就把剩下的取出来（不足 `batch_size` 也取）。于是第二批只有 A4、A5，推完 `pop` 就能发 A。

**`flush` 只是"允许取不足一批的尾部"，不会凭空创造样本。** 不会把 A 变回 5 个人，也不会多算一个 padding 目标。

### 超时时间怎么定：`TimeoutScaler`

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

用大白话说：

- `disable_timeout_scaler` 为真：永远用配置里的 `default_timeout`（例如测试里的 `timeout=1000`）。
- 否则：
  - 缓存**为空**时：用默认 `timeout` 等新帧（可以等久一点）；
  - 缓存**非空**时：最多等 `min(timeout, 160ms)`，避免已经攒了半批还傻等；
  - 每次推理完成后 `add(inference_count)` 根据最近的推理计数调整 timeout，下限 40ms、上限 160ms。
- 这里说的是**接收等待时间**，不是模型执行截止时间，也不是端到端延迟承诺。

## 5. 空帧和零元素

- 选不出目标（`items.is_empty()`）的帧根本不会 `push`，而是直接发给下游；
- `get_batch_or_rest` 里对每个容器会跳过 `elements.len() < offset` 的已划完容器；
- 如果一帧有 0 个元素却被 push（正常流程不应发生），`pop` 的 `offset < l` 为假（`l=0`），会被直接弹出，但要注意 `get_batch` 是否会卡住——这也说明**空帧应该在进入队列前就处理掉**。

## 6. 再做一道

容量 4，先来 A 两张，后到 B 三张：

| 动作 | 批 | 能发谁 |
|---|---|---|
| push A(2) | — | — |
| push B(3) | 取 A1 A2 B1 B2（4 个） | A 的 2 个都推完 → 发 A；B 还差 B3，暂不发 |
| 下一次/flush | 取 B3 | B 发走 |

去[动手实验室](lab.md)切换人数和容量，自己看每一次 `get_batch` 与 `pop` 的结果。

## 7. 自测

1. `batch_size=3`、帧 A 有 5 人、帧 B 有 1 人，一共需要几次模型调用？帧 A 什么时候发给下游？
2. `get_batch` 之后 `self.num` 已经变成 0，为什么队列里还留着 A、B？为什么还不能直接发？
3. `flush=true` 和 `batch_size` 的关系是什么？会伪造样本吗？
4. 缓存里有半批数据时，等待时间上限是多少？`disable_timeout_scaler=true` 时呢？

<details><summary>参考答案</summary>

1. 2 次模型调用：第一批 A1-A3，第二批 A4 A5 B1。帧 A 要等它的 5 个目标都推完（第二批完成）才 `pop` 出来发送。
2. 因为 `get_batch` 只是"划走一批样本"，`pop` 才移出整帧；`pop` 检查 `offset >= 队首帧元素数`，A 还差 A4 A5，所以不能发。必须等它们推完。
3. `flush=true` 允许 `num < batch_size` 时也把剩余元素取出来处理；不会凭空增加样本，`batch_size` 仍然是容量上限。
4. 缓存非空时默认上限 160ms（另有 40ms 下界）；关闭 scaler 后直接用配置的 `timeout`。

</details>
