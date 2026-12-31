# 一帧图像的旅程 · PPLCore 标准库与算法仓开发（零基础友好版）

这本书从"完全不懂视觉和 Rust"出发，讲清楚 `/data/algorithm_warehouse/pplcore-rs-std`（crate `pplcore-std` 0.6.65）里的节点、图像前处理、模型推理、后处理 Filler、跟踪与报警过滤器，以及算法仓的三层配置和开发流程。

## 怎么读

第一次接触 PPLCore，从[纸箱故事](src/first.md)认识项目分工、CPU 和显存，再在[像素与坐标](src/pixels.md)里试算图片容量。[四道工序](src/four_steps.md)提供可手算的完整检测示例。硬件与内存讲解对照本机 0.6.69，原章节源码摘录保留历史版本。

- 视觉零基础先读[纸箱故事](src/first.md) → [像素与坐标](src/pixels.md) → [真实连线](src/handoff.md) → [窗口投票](src/votes.md) → [漏报练习](src/workshop.md)。
- 第二遍读：先读[零基础也能读懂](src/zero.md) → [四道工序](src/four_steps.md) → [全书导读](src/start.md) → [综合走读](src/case.md)。
- 按数据流顺读：从[第一篇](src/SUMMARY.md)一路读下去。
- 要动手开发：看[算法仓开发技能总览](src/skill.md)、[自定义过滤器](src/custom.md)、[能看见框为什么没有报警](src/debug.md)。
- 遇到不认识的词查[小白词典](src/glossary.md)。
- 配套前置教程：[图引擎讲解](../engine/graph-guide.md)。

## 构建与阅读

在此目录执行 `mdbook build`，打开 `book/index.html`。也可以运行 `mdbook serve --hostname 127.0.0.1 --port 3000`，在浏览器访问本机 3000 端口。

[章节目录](src/SUMMARY.md) · [开始阅读](src/welcome.md) · [配套图引擎教程](../engine/graph-guide.md)

本书使用 mdBook 0.5.4 构建，无额外预处理器。源码摘录与图示已随书保存，构建时无需算法仓、推理库或网络。交互练习依赖浏览器 JavaScript。资料含本地项目代码和配置摘录，供内部学习。
