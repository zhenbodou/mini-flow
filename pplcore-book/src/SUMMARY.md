# 目录

# 写在前面

- [第一课 · 从一堆纸箱开始](first.md)
- [像素、颜色与坐标 · 拖动两个框](pixels.md)
- [零基础也能读懂：先认识这些词](zero.md)
- [一帧图像如何变成报警（全书导读）](start.md)
- [小白词典与比喻表](glossary.md)
- [四道工序：前处理、推理、后处理、报警过滤](four_steps.md)

# 第一篇　从图走到帧

- [从 mini-flow 迁移到真实工程](map.md)
- [读一条真实连线 · 拆开检测节点](handoff.md)
- [四种名字，四条查找路线](registry.md)
- [一帧里装了哪些东西](frame.md)
- [整图入口为什么要新增 IMAGE](entry.md)

# 第二篇　节点怎样准备一批输入

- [逐行跟进 SyncInference](sync.md)
- [拆开 ImageProcess 和 AsyncInference](async.md)
- [从原图裁一张模型图，再把点移回去](crop.md)
- [从 Image 到 Tensor，内存在谁手里](tensor.md)
- [一张图有五个人，为什么会推两次](batch.md)
- [源码加餐 · 跨帧裁图与目标归属](batch-local.md)

# 第三篇　推理与模型后处理

- [Model 与 ModelSession 如何分工](session.md)
- [Filler 怎样把一行数字交还给正确的人](filler.md)
- [火焰检测，一行模型输出怎样变成框](decode.md)
- [输出布局、无锚点与分离输出](layouts.md)
- [分类、回归和 PF 如何附在已有目标上](attributes.md)
- [关联、关键点和对齐怎样接起来](binding.md)
- [OCR、分割和输出图片分别做什么](more.md)

# 第四篇　视频、跟踪与报警过滤器

- [为什么同一堆杂物需要跨帧身份](track.md)
- [从一张杂物堆放卡倒查整张图](city.md)
- [打开 AlarmV2，过滤器到底由谁调用](alarm.md)
- [第一轮筛选，类别、大小、区域和遮罩](spatial.md)
- [0.1、0.3、0.3 和 0.5 各管什么](threshold.md)
- [视频过滤，今天这一帧要记住过去哪些事](time.md)
- [桌面实验 · 有三票为什么还过不了](votes.md)
- [合并、重复事件与最终报警](business.md)
- [综合走读：带一帧杂物视频走完十二站](case.md)

# 第五篇　第一次参与算法仓开发

- [算法仓开发技能总览：三层配置与四条黄金流程](skill.md)
- [从零读懂一个自定义过滤器](custom.md)
- [从卡片需求到能验证的工程变更](delivery.md)
- [能看见框，为什么还是没有报警](debug.md)
- [结业练习 · 从漏报查回配置与代码](workshop.md)
- [动手实验室：先猜，再点下一步](lab.md)
- [路径、版本与源码索引](index-src.md)
