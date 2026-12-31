# 分类、回归和 PF 如何附在已有目标上

> **🎯 本章目标**  
> 检测模型负责"发现目标"；属性模型负责"近距离看这个目标是什么样"。读完这一章你要能回答：  
> 1. 属性模型和检测模型的输出分别写到 `ItemResult` 的哪里？  
> 2. `classified_results` 和 `regressed_results` 里的"域（domain）"是什么？为什么不能只看下标？  
> 3. 分类模型的 `pred_index` 为什么会被清空？清空后报警还看得到分数吗？  
> 4. 算法仓里的 **PF** 到底指什么？

## 1. 先看结果长什么样

设检测得到两个人，`item_id` 分别是 21、23。下一段只想判断这两个人的属性：它用同一张原图分别裁两张小图，然后往两个 `ItemResult` 上填字段：

```text
items[21]
  rect                检测器留下的位置（不会变）
  classified_results  某域 → Classify { class_names, scores, pred_index }
  regressed_results   某域 → Regression { scores, tags }
```

> **🏭 打个比方：**  
> 检测模型在工单上写的是"这里有个人（21 号），框在 (…)"；属性模型是后续的"体检员"，它**不新开一张小票**，只在 21 号小票的表格里加一栏："衣服属性 = 红色 0.87"或"质量分 = 0.76"。

### 域（domain）是什么

一个人可以同时有多个属性问题：

```text
域 "hat" : 类别 [戴帽, 未戴帽]   → 预测下标 0 表示"戴帽"
域 "age" : 类别 [儿童, 成年, 老年] → 预测下标 0 表示"儿童"
```

两个问题都用下标 0 表示某个类别，**含义完全不同**。所以必须先知道域的名字，再看下标；不能只看分数数组。

## 2. 源码：分类/回归共用同一套 Filler

`ClassifierWithReg` 这一个结构体被注册成了四个 `model_type` 名字（见 [registry.md](registry.md)）：

```text
Classifier / Regressor / RegressionModel / Regressor
```

<details class="source"><summary>读源码 · 读配置并决定输出类型</summary>

**S · pplcore-std 0.6.65**　`src/models/classifier_with_reg.rs` 第 76～108 行

```rust,ignore
fn new(arg: Arg) -> Result<Self> {
    let params: Params = arg.try_into()?;
    let mut class_domain: HashMap<String, (Arc<[String]>, Vec<usize>)> = HashMap::new();
    let mut domain_types = HashMap::default();
    let mut tags = vec![];
    let mut regression_tensor_names = vec![];

    fn default_domain_type(model_type: &str) -> DomainType {
        match model_type {
            "Classifier" => DomainType::Classes,
            "Regressor" | "RegressionModel" => DomainType::Regressors,
            "ClassifierWithReg" => {
                panic!("miss `domain_type` for {model_type}")
            }
            _ => unreachable!(),
        }
    }

    // 只有 Classifier、Regressor、Regression model
    if params.outputs.is_empty() {
        for (tensor_name, class_names) in &params.class_domain {
            let class_names = class_names
                .iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>();

            let offsets = (0..class_names.len()).collect();

            // set domain_type as default
            domain_types.insert(tensor_name.clone(), default_domain_type(&params.model_type));

            class_domain.insert(tensor_name.clone(), (class_names.into(), offsets));
        }
```

</details>

读法：

- `Classify` 的结果放进 `classified_results`，键是**域名字**（`domain_name`，比如 `params.name` 或配置的域名）。
- `Regression` 的结果放进 `regressed_results`，键同样是域名字。
- `Classifier` 默认域类型是分类；`Regressor`/`RegressionModel` 默认是回归；`ClassifierWithReg` 必须在配置里显式指定 `domain_type`，否则直接 panic。
- `class_domain` 把一个输出 tensor 的 `class_names` 和每个类别在一行里的 `offsets` 存下来。

### 回归：写连续数值

<details class="source"><summary>读源码 · 回归值怎样放进目标</summary>

**S · pplcore-std 0.6.65**　`src/models/classifier_with_reg.rs` 第 208～250 行

```rust,ignore
fn fill_item(
    &self,
    result_view: &super::ResultView,
    _: &BlobProxy<f64>,
    tag: &str,
    target: &mut ItemResult,
    _: usize,
    _: usize,
) {
    // regression
    if !self.regression_tensor_names.is_empty() {
        let mut scores = vec![];
        for tensor_name in self.regression_tensor_names.iter() {
            let out_arr = &result_view[tensor_name.as_str()];
            let out_arr = out_arr.as_slice().unwrap();
            // regression tensor 的 table 必须都是 regression 的，因此只要迭代按顺序取就行了
            let (_, offsets) = &self.class_domain[tensor_name];
            for offset in offsets.iter() {
                scores.push(out_arr[*offset]);
            }
        }

        if *PPLCORE_STD_DESCRIBE {
            target.describe.add_regressor(
                &self.params.name,
                self.tags.clone(),
                scores.clone().into(),
            );
        }

        let scores = Regression {
            scores: scores.into(),
            tags: self.tags.clone(),
        };

        target
            .regressed_results
            .insert(self.params.name.clone(), scores);
    }

    // classifier
    for (tensor_name, (class_names, offsets)) in &self.class_domain {
        // skip regression
```

</details>

回归分支：

1. 遍历配置的 `regression_tensor_names`，把输出数组按 `as_slice()` 展平；
2. 按该 tensor 的 `offsets` 取出数值，依次放进 `scores`；
3. 包成 `Regression { scores, tags }`，插入 `target.regressed_results[params.name]`（**键是模型配置里的 name，即域名字**）；
4. 打开 `PPLCORE_STD_DESCRIBE` 时额外写入 describe 方便调试。

> **注意：** 回归值可能是任意实数，**不要把它当"类别分数"去取 argmax**。它代表什么（比如 PF 质量分、关键点坐标等）要看模型和配置。

### 分类：softmax、阈值与清空 `pred_index`

<details class="source"><summary>读源码 · 分类结果、阈值和多个注册名</summary>

**S · pplcore-std 0.6.65**　`src/models/classifier_with_reg.rs` 第 268～307 行

```rust,ignore
            let ndarray = result_view[tensor_name.as_str()].view();
            let shape = [ndarray.shape()[1..].iter().product()];
            let ndarray = ndarray.into_shape(shape).unwrap();

            // 分类模型并不会出现像回归那样每个 tag 独立，会跳 offset 的情况
            // 因此只要用 offset 首尾 slice 一下就行
            let ndarray = ndarray.slice(ndarray::s![offsets[0]..offsets[offsets.len() - 1] + 1]);

            let ndarray = if self.params.softmax {
                softmax(ndarray).into_dyn()
            } else {
                ndarray.into_dyn().to_owned()
            };

            let mut classify = Classify::new(class_names.clone(), ndarray.into());

            if let Some(class_name) = classify.class_name() {
                let score = classify.score().unwrap();
                if let Some(&thr) = self.params.threshold.get(class_name) {
                    if score < thr {
                        classify.pred_index = None;
                    }
                }
            }
            if *PPLCORE_STD_DESCRIBE {
                target.describe.add_class(&domain_name, classify.clone());
            }

            target.classified_results.insert(domain_name, classify);
        }
    }
}

register!(ClassifierWithReg => FillerRegistry);
type Classifier = ClassifierWithReg;
register!(Classifier => FillerRegistry);
type RegressionModel = ClassifierWithReg;
register!(RegressionModel => FillerRegistry);
type Regressor = ClassifierWithReg;
register!(Regressor => FillerRegistry);
```

</details>

逐行翻译：

1. 取这个输出 tensor 的切片，把除第 0 维（batch）之外展平成一维；
2. 按配置的 `offsets` 从首到尾切出本次分类要用的分数；
3. 如果 `softmax = true`，做一次 `softmax` 把 logits 变成概率；否则原样保留；
4. `Classify::new(class_names, scores)` 生成对象——里面保存类别名列表、分数列表，并计算最大分数对应的 `pred_index`；
5. **阈值检查**：如果最大分数对应的类别在 `params.threshold` 里配了阈值，且 `score < thr`，就把 `classify.pred_index = None`；
6. 仍然把这个 `Classify`（哪怕 `pred_index` 已清空）插入 `target.classified_results[domain_name]`。

> **💡 关键理解：** "字典里有这个属性域"≠"存在有效预测类别"。`pred_index = None` 只表示最高分没达到该类别的置信阈值，原始分数还在 `Classify.scores` 里。

## 3. 手算一次分类

假设某域标签依次是 `["戴帽", "未戴帽"]`，模型给出 logits `[2, 1]`。

- 若开启 `softmax`：
  - `exp(2) ≈ 7.389`，`exp(1) ≈ 2.718`
  - 第一项概率 `7.389 / (7.389 + 2.718) ≈ 0.731`
  - 第二项概率 `≈ 0.269`
  - 最大项是"戴帽"，`pred_index` 指向 0。
- 若该类别的最低要求（`params.threshold["戴帽"]`）是 `0.8`：
  - 当前分数 0.731 < 0.8 → 实现会把 `pred_index` 清空（设为 `None`）；
  - 但 `classified_results["域"]` 仍然存在，`scores` 里仍然是 `[0.731, 0.269]`。

因此，"属性域存在"、"存在有效预测类别"、"最终触发报警"是**三个不同的问题**：

| 你看到的现象 | 可能的原因 |
|---|---|
| 没有 `classified_results[域]` | 模型没跑、域名字不匹配、`fill_item` 没被调用 |
| 有域但 `pred_index` 为空 | 最高分类别分数低于该类别的最低要求 |
| 有有效 `pred_index` 仍不报警 | 后续过滤器读的是另一个字段/另一个阈值，或卡在其他关卡 |

**为什么分类有“第一名”，回归却可能连第一名都没有？** 同样是 [0.2,0.8]，可以有两份完全不同的说明书。

| 任务 | 第一个数 | 第二个数 | 怎样用 |
|---|---|---|---|
| 两类互斥分类，已给出概率 | 没戴帽的分数 | 戴帽的分数 | 选第二类，再检查它的最低要求 |
| 回归一个点，约定输出为宽高比例 | 离左边占宽度的 20% | 离上边占高度的 80% | 宽 200、高 100 时，得到局部点 (40,80) |

给第二行做一次“选最大”就会丢掉横坐标。给第一行按宽高换算同样没有业务含义。读代码时先问这个域里每一列代表什么。域名可以理解为帧上给这一组属性起的名字，同一个人可以同时有帽子类别域和其他属性域，读取者要选择正确的那一组。

## 4. PF 到底指什么

在算法仓里，**PF** 常指对上游候选再做一次筛选或复核的模型阶段。比如：

- 先检出一张疑似人脸的小图；
- 再问它的质量是否适合送到下一步（"这张脸清不清晰？侧脸还是正脸？"）；
- 清晰/正脸才继续做识别，否则跳过。

**PF 是这段流程承担的用途，不是一个固定的输出类型。** 实际输出可能是：

- 一组类别（存 `classified_results`，走分类逻辑）；
- 连续分值（存 `regressed_results`，走回归逻辑）；
- 附带关键点（写 `keypoints`）。

要确认具体含义，沿着这条路径查：

```text
该模型的 model_type → param.json 的 domain_name / 输出映射
→ Filler 写入 classified_results 还是 regressed_results 哪个域
→ 下游报警过滤器（或业务 filter）读取哪个字段、和什么阈值比较
```

**不要看到名字里有 PF 就假定它是某一类输出。**

## 5. 常见问题

**问：属性模型跑完 `items.len()` 没变，是不是没执行？**  
不是。属性模型走 `fill_item`，只改已有目标身上的字段，本来就不会增加 `items` 数量。看 `classified_results` / `regressed_results` 有没有多出域更可靠。

**问：`domain_name` 和 `params.name` 是一回事吗？**  
在 `ClassifierWithReg::fill_item` 里，回归域用的是 `self.params.name`，分类域用的是 `domain_name`（由配置解析而来）。具体名字以 `param.json`/生成 TOML 的节点参数为准；**下游过滤器读的键必须和模型写入的键完全一致**。

**问：分类阈值和报警阈值有什么区别？**  
分类模型 `params.threshold` 决定是否保留 `pred_index`；报警过滤器的阈值决定这个候选是否继续往下走。两者可能一个读类别、一个读原始分数，排查时要分别确认。

**问：PF 模型分数 0.76，分类门槛 0.8，报警门槛 0.7，能保证报警吗？**  
不能。先确认 0.8 的门槛是不是已经清掉了 `pred_index`，再确认后面过滤器读的是预测类别还是原始分数，以及其他关卡（ROI、时间、冷却）是否通过。

## 6. 自测

1. 检测模型和属性模型分别主要重写 `Filler` 的哪个方法？对 `frame.items` 的影响有什么不同？
2. 为什么 `classified_results` 要用"域名字"做键，而不能直接存一个分数数组？
3. logits `[2,1]` 开 softmax 后第一项概率约多少？如果该类别阈值是 0.8，`pred_index` 会怎样？原始分数还在吗？
4. 要确认一个 PF 模型的结果被哪个过滤器消费，你需要依次查哪些地方？

<details><summary>参考答案</summary>

1. 检测模型重写 `fill_frame`（新增 `ItemResult`，`items.len()` 增加）；属性模型重写 `fill_item`（修改已有目标字段，数量不变）。
2. 同一个人可能同时有多个属性域，每个域的类别列表和下标含义不同；用域名字区分后才能正确解释下标和分数。
3. `exp(2)/(exp(2)+exp(1)) ≈ 0.731`；0.731 < 0.8，`pred_index` 被清为 `None`；`Classify` 对象和原始 `scores` 仍然保存在 `classified_results` 里。
4. 查该模型的 `model_type` → `param.json` 的 `domain_name`/输出配置 → Filler 写入的是 `classified_results` 还是 `regressed_results` 的哪个域 → 报警 JSON 或业务过滤器读哪个字段和阈值。

</details>
