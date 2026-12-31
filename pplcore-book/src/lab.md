# 动手实验室：先猜，再点下一步

> **🎯 本章目标**  
> 前面几章的数字推演，这一章让你亲手点一点。三个小实验都在构建后的网页本地执行，**不访问摄像头、不调用模型、不联网**。  
> 如果是在 Markdown 编辑器或 GitHub 上阅读，直接对照 [batch.md](batch.md) 的组批表和 [spatial.md](spatial.md) 的候选表即可，也可以直接抄命令跑实验三。

## 实验一：什么时候可以发出完整帧

对应章节：[batch.md](batch.md)。这个实验模拟 `Batching` 的两个动作：

- `get_batch`：按样本容量划走一批（不够就等）；
- `pop`：只有"整帧所有样本都被划走并推完"才能把帧发给下游。

**操作步骤：**

1. 保留初始值：帧 A 人数 = 5，帧 B 人数 = 1，批容量 = 3，点"下一步"一步一步走。
2. 重点观察两件事：
   - 第一批取走 A1 A2 A3 之后，**为什么 A 还不能发**？（窗口里 `offset = 3 < 5`）
   - 队列里 `self.num` 已经是 0，为什么队列里还留着 A、B？（划走 ≠ 推理完成）
3. 把参数改成：A = 2，B = 3，容量 = 4。每次改参数都会从头开始。预测一下：第一批取走谁？能发哪一帧？B 什么时候能发？
4. 再试 A = 5，B = 0、容量 = 3，看末尾的 `flush` 怎么把不足一批的尾巴处理掉。

<div id="batch-lab" class="lab">
<label>帧 A 人数 <input id="people-a" type="number" min="0" max="12" value="5"></label>
<label>帧 B 人数 <input id="people-b" type="number" min="0" max="12" value="1"></label>
<label>批容量 <input id="capacity" type="number" min="1" max="8" value="3"></label>
<p><button id="back">上一步</button> <button id="next">下一步</button> <button id="reset">从头开始</button></p>
<div id="batch-log" aria-live="polite">构建后的网页会在这里显示批次和帧状态。</div>
</div>

每一步把一次成功的模型调用视作立即完成，再执行可行的 `pop`。人数为零表示没有选中目标，按 SyncInference 的直接转发分支演示。A 有 5 人、B 有 0 人、容量为 3 时，B 会在 A 的尾批之前发出。末尾自动触发 flush。对照[重排练习](handoff.md)，想一想下游如何恢复次序。

**想明白了吗？小测：** `batch_size = 3`、A 有 5 人、B 只有 1 人，模型一共推几次？A 在哪一刻才发出？

<details><summary>答案</summary>

2 次推理：第一批 A1-A3，第二批 A4 A5 B1。A 在第二批推理完成后才 pop 发出（因为它的 5 个目标这时才全部推完）；B 和 A 一起在第二批后发出。

</details>

## 实验二：为什么提高分数阈值后仍没有报警

对应章节：[spatial.md](spatial.md)、[threshold.md](threshold.md)。沿用 A～F 六个候选：

| 编号 | 类别 | 大小 | 分数 | 位置/状态 |
|---|---|---|---:|---|
| A | urban_building_garbage | 200×200 | 0.97 | 区域内 |
| B | urban_sundry | 50×100 | 0.92 | 区域内 |
| C | urban_sundry | 200×200 | 0.42 | 区域内 |
| D | urban_sundry | 200×200 | 0.78 | 区域外 |
| E | urban_sundry | 200×200 | 0.88 | 位于屏蔽区 |
| F | urban_sundry | 200×200 | 0.83 | 区域内且未屏蔽 |

**操作步骤：**

1. 初始门槛 0.50，只有 F 到达时间规则。
2. 把门槛拉到 0.30：观察 C 的变化（0.42 ≥ 0.30，C 会通过分数关；它前面类别、大小都满足，所以 C 会和 F 一起进入下一阶段）。
3. 把门槛拉到 0.84：F 会怎样？（0.83 < 0.84 → 分数不足，F 被拦）
4. 想一想：如果 D 的分数是 0.99，把门槛降到 0.01 能让它报警吗？（不能，D 在 ROI 关就被删了）

<div id="gate-lab" class="lab">
<label>报警分数门槛 <input id="gate" type="range" min="0" max="100" value="50"></label>
<div id="gate-log" aria-live="polite">初始值 0.50，只有 F 到达时间规则。</div>
</div>

此处只模拟五道静态条件，分数用百分制整数作比较，未经过轨迹与时间规则。

**小测：** 为什么 A 的 0.97 最高却被第一个删掉？为什么 E 的 0.88 也被删掉？

<details><summary>答案</summary>

A 的类别是 `urban_building_garbage`，`itemresult_filter` 的表达式 `category == 'urban_sundry'` 先把它删了；E 位于屏蔽区，被 `mask_filter` 删除。分数高不能跳过前面的关卡。

</details>

把滑块从 0.42 先移到 0.43，再从 0.83 移到 0.84。每次只差百分之一，观察哪一行最先变了。比较使用“分数大于或等于门槛”。所以 C 在 0.42 仍留下，0.43 才离开；F 在 0.83 仍留下，0.84 才离开。A 和 B 的首个失败原因不随这个滑块改变。

再把门槛拉到 1.00。D 的首个失败原因从区域外变成分数不足，虽然它的位置丝毫没动。实验每次只展示第一个失败条件。想检查 D 的区域规则，需要先让它通过更早的分数关。

## 实验三：直接运行项目自己的纯 Rust 测试

`src/utils/batching.rs` 的核心只用标准库。下面从指定标准库目录单独编译这个源文件的测试，生成物放在临时目录。它不会启动真实模型，也不会启动整个仓库。

```bash
cd /data/algorithm_warehouse/pplcore-rs-std
work=$(mktemp -d)
rustc --edition=2021 --test --cfg 'feature="image_rs"' src/utils/batching.rs -o "$work/batch-tests"
"$work/batch-tests"
```

这里的 rustc 是 Rust 编译器。加上 --test 后，它会把这个文件里的测试编成一个可以运行的小程序。第一条带 rustc 的命令负责生成程序，最后一行才真正执行测试。临时目录只保存本次生成的程序。

有些版本的编译器会显示两条 mismatched_lifetime_syntaxes 警告，指出 Batch 类型里借用期限的写法可以更明确。先分清 warning 和 error，再看最后的 test result。即使三个测试都通过，证明的范围也只是这几个组批样例，不包括模型和报警链。

预期看到 3 个测试通过：`test_basis`、`test_big_inputs`、`dump_channels_follow_split_batches`。

<details class="source"><summary>读源码 · 基础拆批和超长输入的断言</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 145～190 行

```rust,ignore
#[test]
fn test_basis() {
    let mut batch_cache = Batching::new(3);

    batch_cache.push(Elems(vec![1, 2, 3]));
    let batch = batch_cache.get_batch(false).unwrap();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].0, &[1, 2, 3]);
    assert!(batch_cache.pop().is_some());
    assert!(batch_cache.pop().is_none());

    batch_cache.push(Elems(vec![1, 2]));
    let batch = batch_cache.get_batch(false);
    assert!(batch.is_none());
    batch_cache.push(Elems(vec![3, 4]));
    let batch = batch_cache.get_batch(false).unwrap();
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[0].0, &[1, 2]);
    assert_eq!(batch[1].0, &[3]);
    assert!(batch_cache.pop().is_some());
    assert!(batch_cache.pop().is_none());

    let batch = batch_cache.get_batch(true).unwrap();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].0, &[4]);
    assert!(batch_cache.pop().is_some());
    assert!(batch_cache.pop().is_none());
}

#[test]
fn test_big_inputs() {
    let mut batch_cache = Batching::new(3);
    batch_cache.push(Elems(vec![1, 2, 3, 4, 5, 6, 7]));
    while let Some(batch) = batch_cache.get_batch(false) {
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].0.len(), 3);
    }
    assert!(batch_cache.pop().is_none());
    let batch = batch_cache.get_batch(true).unwrap();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].0.len(), 1);
```

</details>

**读测试时注意：**

- `test_big_inputs` 连续取两次完整批后，队首帧仍不能 pop（因为剩余 1 个样本还没被划走）；必须经 `get_batch(true)` 处理完尾巴才能 pop。
- `dump_channels_follow_split_batches` 演示了一帧跨两个 batch 时，原始通道归属为什么还要保留（调试存图用）。
- 如果编译出现 "unused lifetime specifier" 之类的 warning，不影响测试通过；这是当前版本按单文件 `rustc` 编译时的 lint 提示。

## 综合题

一个目标的模型分数是 0.62，报警有效门槛是 0.5，画面里已经能看见它，为什么仍然没有输出？请至少给出**五种不同层次**的解释。

<details><summary>展开一种排查顺序</summary>

先确认**调试图来自当前任务和当前帧**（不是历史任务或另一条流）。然后按层级逐个查：

1. **输入/推理层**：选择的 `class_names` 是否包含目标类别、`filtered_nodes` 是否屏蔽了节点、帧是否 `skipped`、模型是否真的执行；
2. **解码层**：输出列号/映射/锚点是否正确、分数是否在解码阈值之上、NMS 是否把它压制了；
3. **节点屏蔽层**：跟踪器是否因为 `min_boxes`/`sigma_h` 把它过滤并把 `related_nodes` 写进 `filtered_nodes`（报警节点看不见）；
4. **报警规则层**：动态规则是否匹配事件、类别表达式是否通过、大小/ROI/mask 检查是否通过、有效阈值是否确实为 0.5（可能被动态覆盖成更高值）；
5. **时间层**：轨迹第一次出现窗口没满、窗口最旧位/票数不足、处于冷却期；
6. **业务层**：合并/去重是否保留了它、`output_type` 是 item 还是 frame；
7. **输出层**：postprocess 是否写入、输出协议/服务传输/编码是否丢失。

把每一步的 ID 和判定写下来，找到**第一个改变结论的环节**。

</details>

## 自测三连

1. 实验一里，如果 A=5、B=1、容量=3，第一批推理完成后能发出哪些帧？为什么？
2. 实验二里，把门槛从 0.50 调到 0.30，C 会通过静态条件吗？哪个候选仍然被别的关卡拦着？
3. 实验三的 `test_big_inputs` 为什么在两次完整批后 `pop` 仍然返回 `None`？

<details><summary>参考答案</summary>

1. 一帧都不能发（只有 A 的一半样本推完，offset=3<5）。必须等第二批（A4 A5 B1）推完，才能依次 pop 发出 A 和 B。
2. C 会通过全部静态条件：类别是 `urban_sundry`、面积 200×200=40,000 ≥ 10,000、分数 0.42 ≥ 0.30、在 ROI 内且未被屏蔽，所以和 F 一起进入下一阶段。A 仍被类别拦、B 仍被面积拦、D 仍被 ROI 拦、E 仍被屏蔽区拦。
3. 队列容量 3，塞入 7 个样本，取两次完整批共 6 个，还剩 1 个没划走，`offset=6 < 7`，所以队首帧还不能 pop；要等 `get_batch(true)` 取走剩余 1 个后才能 pop。

</details>
