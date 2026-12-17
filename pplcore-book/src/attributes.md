# 分类、回归和 PF 如何附在已有目标上

设检测得到两个人，21、23。下一段只想判断这两个人的属性。它用同一张原图分别裁两张小图，然后往两个 ItemResult 上填字段。先看结果长什么样，再看算法怎样放进去。

```text
items[21]
  rect                检测器留下的位置
  classified_results  某个域 → 类别列表、分数、可能存在的 pred_index
  regressed_results   某个域 → 连续数值列表
```

这里的域可以理解为属性问题的名字。一个人既可以有衣服颜色，也可以有是否戴帽。两个问题都可能用索引 0 表示某个类别，所以必须先知道域，再解释索引。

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


## 手算一次分类

假设某域标签依次是「戴帽、未戴帽」，模型给出 logits 为 [2,1]。若开启 softmax，则第一项约为 exp(2)/(exp(2)+exp(1)) = 0.731，第二项约 0.269。最大项对应戴帽。若该类别最低要求 0.8，当前实现会把 pred_index 清空，之后仍把 Classify 放入字典。

所以「字典里有这个属性域」「存在有效预测类别」「最终触发报警」是三个不同的问题。拿到无预测索引时先看阈值、标签顺序和 softmax 配置，别急着认定设备没运行。回归分支存连续 scores，不应未经核对就按分类最大值解释。

## PF 究竟指什么

算法仓里 PF 常指对上游候选再做筛选或复核的模型阶段。比如先检出一张疑似人脸的小图，再问它的质量是否适合送到下一步。PF 是这段流程承担的用途。实际输出可能是一组类别，也可能是连续分值或附带关键点。要沿着具体图的 model_type、domain、输出映射和消费它的规则确认含义。

**练习**：模型分数 0.76，分类门槛 0.8，报警门槛 0.7。能否保证报警？不能。先确认上一步是否已经清掉分类索引，再查后续读取的是预测类别还是原始分数。不同过滤器可能消费不同字段。
