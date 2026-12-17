# 动手实验室：先猜，再点下一步

下面的小实验在构建后的网页本地执行，只模拟讲义中的计数与规则，不访问摄像头，也不调用模型。若在 Markdown 编辑器里阅读，直接对照[组批表](batch.md)与[候选表](spatial.md)即可。

## 实验一，什么时候可以发出完整帧

保留初始人数，点击“下一步”。观察第二次取批之前为什么还不能发 A。再把 A 改为 2，B 改为 3，容量改为 4。每次改参数都会从头开始。

<div id="batch-lab" class="lab">
<label>帧 A 人数 <input id="people-a" type="number" min="1" max="12" value="5"></label>
<label>帧 B 人数 <input id="people-b" type="number" min="1" max="12" value="1"></label>
<label>批容量 <input id="capacity" type="number" min="1" max="8" value="3"></label>
<p><button id="back">上一步</button> <button id="next">下一步</button> <button id="reset">从头开始</button></p>
<div id="batch-log" aria-live="polite">构建后的网页会在这里显示批次和帧状态。</div>
</div>

每一步把一次成功的模型调用视作立即完成，再执行可行的 pop。页面只演示正人数的容器，末尾自动触发 flush。空帧、失败、超时调节与设备 padding 请回看对应章节。

## 实验二，为什么提高分数阈值后仍没有报警

沿用 A～F 六个候选。调到 0.3 时，注意 C 在哪里消失或留下；再调到 0.84，观察 F。此处只模拟五道静态条件，分数用百分制整数作比较，未经过轨迹与时间规则。

<div id="gate-lab" class="lab">
<label>报警分数门槛 <input id="gate" type="range" min="0" max="100" value="50"></label>
<div id="gate-log" aria-live="polite">初始值 0.50，只有 F 到达时间规则。</div>
</div>

## 实验三，直接运行项目自己的纯 Rust 测试

`src/utils/batching.rs` 的核心只用标准库。下面从指定标准库目录单独编译这个源文件的测试，生成物放在临时目录。它不会启动真实模型，也不会构建整个仓库。

```bash
cd /data/algorithm_warehouse/pplcore-rs-std
work=$(mktemp -d)
rustc --edition=2021 --test --cfg 'feature="image_rs"' src/utils/batching.rs -o "$work/batch-tests"
"$work/batch-tests"
```

<details class="source"><summary>读源码 · 基础拆批和超长输入的断言</summary>

**S · pplcore-std 0.6.65**　`src/utils/batching.rs` 第 145～187 行

```rust,ignore
}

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


注意 test_big_inputs 连续取两次完整批后，队首帧仍不能 pop。剩余一个样本必须经 get_batch(true) 处理。再看 dump_channels_follow_split_batches，思考一帧跨两个 batch 时为什么还要保留原始通道归属。

## 综合题

一个目标的模型分数 0.62，报警有效门槛 0.5，画面里已经能看见它，为什么仍然没有输出？请至少给出五种不同层次的解释。

<details><summary>展开一种排查顺序</summary>

先确认调试图来自当前任务和当前帧。然后查是否被其他逻辑加入 filtered_nodes、类别是否匹配事件表达式、大小和 ROI 是否通过、是否落入 mask、轨迹是否稳定且窗口已满、是否在冷却期、业务合并和去重是否保留、动态规则是否实际匹配、最终输出路径读取的究竟是 item 还是 frame。把每一步的 ID 和判定写出来，找到第一个改变结论的环节。

</details>
