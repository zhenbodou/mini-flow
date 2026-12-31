# 小白词典与比喻表

> **怎么用这一页**  
> 读书时遇到不认识的词，先来这里查。每个词只给"能让你继续读下去"的白话解释和一个小例子，不追求教科书式的完整定义。想看它在代码里怎么用，点对应章节。

## 0. 先记住这套比喻（全书通用）

| 现实中的东西 | 算法仓里的名字 | 一句话解释 |
|---|---|---|
| 工厂流水线 | 图（Graph） | 把多个处理步骤连起来 |
| 工位 | 节点（Node） | 反复收数据、干活、发数据 |
| 传送带 | 连接（connection）/ 边 | `上游:out → 下游:inp` |
| 随货走的运单 | 信封（Envelope） | 来自哪条流、序号、是否跳帧 |
| 大家一起填的工单 | 帧结果（FrameResult） | 一帧的所有信息都在里面 |
| 工单上的一张目标小票 | 目标（ItemResult） | 一个框及其类别、分数、属性等 |
| 备料台 | 前处理 / ImageOp | 裁图、缩放、换色、排成张量 |
| 加工机器 | 模型 / 推理会话 | 吃张量、吐张量数字 |
| 把机器读数抄到工单的翻译员 | Filler（模型后处理） | 把输出数字变成框/属性/关键点 |
| 质检关卡 | 过滤器（Filter） | 决定候选目标留下还是删掉 |
| 节拍器 / 拼盘 | 组批（Batching） | 把多个目标凑成一批送进模型 |
| 给东西贴跨帧编号 | 跟踪器（Tracker） | 让同一堆杂物在视频里保持同一个 `track_id` |
| 任务单 / 布控规则 | AlarmRule | 平台下发的事件、区域、阈值、时间要求 |

**先辨认动词，再查名词。** 看到「把原图转成张量」时，追问这一步到底改变了什么。

| 日常说法 | 程序中可能发生的动作 | 快速核对 |
|---|---|---|
| 借用、引用、视图 view | 给已有数据换一个访问入口 | 原来的存储由谁保持有效？ |
| 拷贝 copy | 把一份数据写入另一处 | 从哪到哪、多少字节、什么时候写完？ |
| 重新解释形状 reshape | 改变数字的分组方式 | 元素总数是否相等，原来是否连续？有些接口会另行复制 |
| 换轴 transpose | 改变各维度的读取顺序 | 只改访问步长，还是已经重排了字节？ |
| 类型转换 cast | 例如把整数 255 写成小数 255.0 | 是否还执行了除法？类型改变不会自动把它变成 1.0 |
| 同步 sync | 等待前面的工作到达约定的完成点 | 等的是设备、一个任务、整批结果，还是某把锁？ |

同一个词在不同层的意思也可能变。例如图上的 node 是收发消息的节点，MemoryNode 指选择存储位置的对象，ComputeNode 指执行计算的对象。后两者即使名字里也有 node，也不需要在图里找它们的输入端口。

## 1. 图像与视觉

| 词 | 白话解释 | 例子 / 注意点 |
|---|---|---|
| **像素 (pixel)** | 图像上的一个小方格，存颜色 | 1920×1080 的图有约 207 万个像素 |
| **通道 (channel)** | 每个像素用几个数描述颜色 | 灰度 1 个；RGB/BGR 3 个；RGBA 4 个 |
| **RGB / BGR** | 三个颜色通道的顺序 | RGB 是红绿蓝，BGR 是蓝绿红；**布局 NHWC/NCHW 是另一件事** |
| **帧 (frame)** | 视频里的一张图片 | 第 42 帧，`frame_id = 42` |
| **pts** | 这一帧的时间位置（时间戳） | 用于"持续 2 秒""冷却 3 秒"这类时间判断 |
| **分辨率** | 图的宽 × 高 | 1920×1080；模型输入可能要求 1280×768 |
| **框 (rect / bbox)** | 圈住目标的矩形 `(x1,y1,x2,y2)` | 原点在左上角，x 向右、y 向下 |
| **归一化框 (normed_rect)** | 坐标除以宽高后的比例框（0～1） | 和实际像素框 `rect` 是两套坐标，不能混用 |
| **ROI (Region of Interest)** | 关心/布控的区域，常是多边形 | `roi_filter` 只保留落在 ROI 内的目标 |
| **mask / 屏蔽区** | 明确不想检测/上报的区域 | `mask_filter` 会把落在屏蔽区的目标删掉；和分割模型的"掩码"不是一回事 |
| **IoU** | 两个框的重叠程度：交集面积 ÷ 并集面积 | 0 完全不相交，1 完全重合 |
| **NMS** | 非极大值抑制：同类的重叠框只留分数高的 | 在**同一帧**里给检测框去重；**不是跟踪** |
| **anchor / 锚点** | 事先摆好的参考框或参考位置 | 模型输出"分数 + 相对参考框的修正量"；P3~P7 共 20460 个位置 |
| **关键点 (keypoints)** | 物体上特定点的坐标 | 人脸 5 点/81 点、人体骨骼点 |
| **分割 (segmentation)** | 给每个像素分类 | 输出和原图一样大的类别图/掩码 |
| **OCR** | 把图里的文字识别成字符 | 车牌、标语；字典顺序错会使文字全错 |
| **PF** | 仓库里常指对上游候选再筛选/复核的模型阶段 | 可能输出类别，也可能输出连续分值或关键点；看 `param.json` 和下游过滤器怎么读 |
| **跟踪 (tracking)** | 跨帧判断"这两个框是不是同一个东西" | 给同一个目标稳定的 `track_id` |
| **track_id** | 跨帧身份编号 | 同一堆杂物在连续帧里 `track_id` 不变 |
| **track_state** | 轨迹状态 | `New` 新出现、`Update` 正常更新、`Miss` 暂时没匹配到、`Die` 结束等 |

## 2. 模型、张量与推理

| 词 | 白话解释 | 例子 / 注意点 |
|---|---|---|
| **模型 (model)** | 训练好的参数文件，能做推理 | `.mge`、`.om`、`.gb` 等 |
| **推理 (inference)** | 把输入跑过模型得到输出 | 不是"训练"；推理只做计算 |
| **前处理 (preprocess)** | 推理前整理输入：裁、缩、补、换色、排版 | 配置在节点的 `image_process` / `param.json` 的 `preprocess` |
| **后处理 (postprocess)** | 把模型输出解释成业务结果 | 在标准库里由 **Filler** 执行；在报警里另有一个"报警 postprocess" |
| **张量 (Tensor)** | 带形状、类型、存放位置的多维数组 | 图像常是 4 维 `[N,H,W,C]` 或 `[N,C,H,W]` |
| **N / H / W / C** | 批次大小、高、宽、通道数 | `[1,1280,768,3]` 表示 1 张 1280×768 的 3 通道图 |
| **NHWC / NCHW** | 四个维度的排列顺序 | NHWC：先排同一像素的颜色；NCHW：先排整张图的同一通道 |
| **dtype** | 数组里每个数的类型 | `UINT8`（0～255）、`FLOAT32` |
| **shape** | 张量每一维的长度 | `[20460, 6]` = 20460 行 × 6 列 |
| **stride** | 每一行/每一维实际占多少内存（可能带对齐填充） | 一行有效 6 字节、实际占 8 字节时，第二行从偏移 8 开始 |
| **batch / 批次** | 一次送进模型的多张样本 | `batch_size=8` 表示最多 8 个样本（不是 8 帧） |
| **batch_size** | 模型一批最多吃多少样本 | 整图检测一帧 1 个样本；人体属性一帧可能有 5 个样本 |
| **batch_index** | 这次模型输入里的第几个样本（从 0 开始） | 用来把输出第几行对回哪张图 |
| **Model** | 管理模型的管理者 | 持有多个按 `batch_size` 分的 Session 和一个 Filler |
| **ModelSession** | 一次具体模型执行会话 | 负责选档、准备输入、调用后端、取输出 |
| **MPP** | 底层硬件抽象库（`libmpp.so`） | 管设备内存、图像算子、模型会话；没有它节点跑不起来 |
| **ModelKey** | 决定"加载哪个模型"的三元组 | `(model_framework, model_path, device)` |
| **model_framework** | 模型文件格式/框架 | `mge`、`trt`、`om`、`axmodel` 等 |
| **Host / 主机端** | 发起和管理计算任务的一侧 | 独立显卡示例中，CPU 读取系统内存里的图片 |
| **设备内存** | 供计算设备使用的存储 | GPU 可以使用显存，部分设备与 CPU 共享物理内存 |
| **H2D / D2H** | 主机传到设备 / 设备传回主机 | 例如图片传入显卡，结果传回 CPU |
| **device** | 在哪个硬件/后端上跑 | `cuda`、`lite_cuda`、`host`、`AX650N` 等；注意不同配置段的 `device` 含义不同 |
| **borrow_input** | 是否借用模型输入内存做前处理 | 只能单输入、UInt8 等条件下才可用；失败自动关闭 |
| **Filler** | 模型后处理器的统一接口 | `fill_frame` 新增目标；`fill_item` 给已有目标加属性 |
| **model_type** | 选哪个 Filler 的注册名字 | 必须和 `register!(StructName => FillerRegistry)` 的结构体名完全一致 |
| **logit** | 没压到 0～1 的原始分数 | 用 Sigmoid 变成概率；不要对概率重复做 Sigmoid |
| **Sigmoid / Softmax** | 把数变成 0～1 的两种函数 | Sigmoid 管单个分数；Softmax 管多个类别归一化 |
| **score_thresh** | 解码阶段的候选分数门槛 | 低于它连"框"都生成不了，后面调什么也救不回来 |
| **nms_thresh** | 同类框去重的重叠门槛 | 调高会**少压**一些框，结果反而更多框 |
| **domain / domain_name** | 属性结果的"问题名字" | 同一个人可以有 `"age"`、`"hat"` 两个域；先看域再解释索引 |
| **Classify** | 分类结果对象 | 类别名列表 + 分数 + 预测下标 `pred_index` |
| **Regression** | 回归结果对象 | 连续数值列表 `scores` + 标签 `tags` |

## 3. 图引擎与消息

| 词 | 白话解释 | 例子 / 注意点 |
|---|---|---|
| **节点 (Node)** | 图上的工位，有输入/输出端口 | `ty="pplcore_std::SyncInference"` |
| **边 / connection** | 节点之间的连接 | `ports = ["a:out", "b:inp"]` |
| **端口 (port)** | 节点的收/发接口 | `inp`、`out`、`frame` 等 |
| **ty** | 节点类型（该用哪个实现） | 先在已注册节点里找，再找同名子图 |
| **子图 / main graph** | 图里套图；子图可以当节点用 | 父图里的 `MainGraphInference` 的 `ty = "video"` 指向 `video` 子图 |
| **Envelope / 信封** | 每条消息外层携带的路由信息 | `info()` 里有 `from_addr`、`partial_id`、`skipped` |
| **from_addr** | 消息来自哪条流/地址 | 用来区分不同摄像头或流 |
| **partial_id** | 排序用序号 | `Reorder` 按它从 0 连续放出；不是 `item_id` |
| **skipped** | 这一帧是否被标记为跳过 | 节点收到后通常原样转发，不做处理 |
| **ArcFrameResult** | 共享的帧结果类型 | 本质是 `Arc<RwLock<Dr<FrameResult>>>`；多处持有、加锁读写 |
| **Dr** | 一种包装器（Deref 到里面） | `item.rect` 可直接读，像没包装一样 |
| **read().await / write().await** | 拿读锁 / 写锁 | 读锁可多人；写锁要独占；读完记得 `drop(frame)` 释放 |
| **cloned / parallelism** | 一个逻辑节点生成多份工作实例 | 为了吞吐；不是把模型复制 N 份到不同卡 |
| **资源 / Resource** | 图生命周期共享的对象 | `mem_pool`（内存池）、模型等；重模型/内存池要放顶层共享 |
| **mem_pool** | [管理和复用主机或设备内存块的池](tensor.md) | 按形状取块，避免频繁申请释放 |
| **filtered_nodes** | 每个目标身上记着"哪些节点不再看它" | 跟踪器把不合格目标屏蔽给指定的下游报警节点 |
| **related_nodes** | 节点配置里声明的关联下游 | 例如跟踪器的 `related_nodes = ["MainGraphInference::sundry_alert"]` |

## 4. 算法仓业务与报警

| 词 | 白话解释 | 例子 / 注意点 |
|---|---|---|
| **算法仓** | 可直接部署的业务服务包：图 + 模型 + 配置 + 代码 | 城管仓 `megflow-city-std` 等 |
| **卡 / 事件 (event)** | 对外可选择的一项业务能力 | `SUNDRYSTACK` 杂物堆放；一个卡可能依赖多个模型 |
| **event_type** | 事件类型的名字 | 不同接口版本可能大小写不同：`SUNDRYSTACK` / `sundrystack` |
| **target_type** | 目标/事件的目标类型配置 | 常与 `event_type` 一起出现 |
| **AlarmV2** | 图上的报警节点 | 内部读取报警 JSON 和动态规则，顺序调用过滤器 |
| **报警 JSON** | 一份事件配置文件 | `configs/<版本>/<平台>/{video,image}/<事件>.json` |
| **preprocess（报警里的）** | 准备 `AlarmIntermediateInfo` 的步骤 | `set_frame_id`、`set_pts`、`set_binds`、`set_finished_track_ids` 等；**不是图像预处理** |
| **alarms[].filters** | 按事件先跑的过滤器列表 | 例如 `itemresult_filter` 按类别表达式筛选 |
| **根级 filters[]** | 所有事件共用的过滤器链 | 大小、阈值、ROI、mask、时间、冷却、合并、去重 |
| **postprocess（报警里的）** | 把通过的候选写成报警结果 | 默认 `default_postprocess`；**不是模型后处理 Filler** |
| **FilterBase** | 报警过滤器接口 | `new(name, params)` + `run(items, rule, info, related)` |
| **ItemList** | 过滤器收到的候选列表 | `Vec<&mut Dr<ItemResult>>`；`retain` 保留/删引用，不动原 frame.items |
| **AlarmRule** | 平台下发的动态布控规则 | 阈值、ROI、`duration`、`cooldown_duration`、`target_min/max` 等 |
| **布控规则 JSON** | 平台每次任务下发的规则 | 通过 `FrameConverterV2` 挂到帧上，AlarmV2 运行时读取 |
| **item / frame 输出** | 报警写在哪里 | `output_type: "item"` 写目标；`"frame"` 写整帧（适合"没有目标"类事件） |
| **alarm_flag** | 帧级报警的标志位 | 帧级事件没有目标时，过滤器给某 ROI 置 true 才会上报 |
| **duration** | 需要持续满足的时间（秒） | 由 `window_duration_filter` 用窗口投票检查 |
| **cooldown_duration** | 报过之后多长时间内不再报（秒） | 由 `cooldown_filter` 按轨迹和时间检查 |
| **window_percentage** | 窗口里至少多少比例的帧满足条件 | 默认 0.5；不是 `window_nums` |
| **threshold key** | 动态阈值的查找键 | `EVENT__TARGET__PRED` 或 `EVENT__CLASS`，大小写敏感；见 [threshold.md](threshold.md) |
| **describe / 描述** | 记录每个过滤器对每个候选的通过/拒绝 | 环境变量 `PPLCORE_STD_DESCRIBE` / `PPLCORE_RS_DESCRIBE` 控制 |

## 5. 工程与配置

| 词 | 白话解释 | 例子 / 注意点 |
|---|---|---|
| **三种配置平面** | 构建时、图生成时、运行时 | 见 [four_steps.md](four_steps.md) 和 [skill.md](skill.md) |
| **project.toml** | 打包总规格 | `specs/<版本>/<平台>/project.toml`：包名、版本、平台、流水线、资产 |
| **repacker.toml** | 模型和库的来源清单 | 由 repacker 下载到 `models/`、`libs/`；**别手改下载结果** |
| **graph.py** | 图生成器（Python DSL） | `ppls/<版本>/*.graph.py`；改它，不要手改生成的 TOML |
| **生成 TOML** | 图生成器输出的图配置 | `ppls/<版本>/<平台>/*.toml`；含 `{{WORKSPACE}}` 等占位符 |
| **param.json** | 模型契约文件 | 写 `model_type`、输入/输出、锚点、阈值、绑定关系等 |
| **报警 JSON** | 事件过滤器链配置 | 写 `alarms`、`preprocess`、`filters`、`postprocess` |
| **注册表 / Registry** | 按名字找实现的名录 | `ImageOpRegistry`、`FillerRegistry`、filter 注册表、节点注册表 |
| **inventory** | Rust 的"编译时自动登记"机制 | `register!` / `register_filter_v2!` 把条目提交进注册表；模块没被 `mod.rs` 引入就不会登记 |
| **stringify!** | 把结构体名字变成字符串的宏 | `register!(MyFiller => FillerRegistry)` 用 `"MyFiller"` 当键 |
| **pplinf** | 推理评测/集成测试工具 | `make test-<平台>` 调用；日志在 `dist/test/.../pplinf_logs/` |
| **镜像 tag** | 打包后镜像的唯一版本标识 | 改了代码要重新打包，并把 `tests/pplinf.<平台>.yaml` 的 tag 改成新的 |
| **dump / 存图** | 把模型真正看到的图和结果存盘 | `PPLCORE_STD_DUMP_MODELS` 环境变量；见 [debug.md](debug.md) |

## 6. 三个最容易混淆的 ID

| ID | 回答的问题 | 谁分配的 | 用错的后果 |
|---|---|---|---|
| **item_id** | 同一帧里，这条目标小票是哪张？ | 检测器 `add_item` 时分配，每帧独立 | 把属性写到别人身上 |
| **track_id** | 跨帧看，这是不是同一个东西？ | 跟踪器分配，跨帧保持 | 持续时间/冷却按错对象统计 |
| **partial_id** | 这条消息在图里该排第几？ | 上游/图引擎 | 排序错乱、抽帧/跳帧统计错 |

还有三个"位置"编号也常混：

- **item_idx**：这张裁剪图来自哪个 `item_id`（写在 `Image` 上）。
- **batch_index**：这张图是本次模型输入的第几个样本。
- **Batching.offset**：批处理里"已经划走了多少个样本"的账本，和上面的 ID 都无关。

## 7. 遇到没见过的词怎么办

1. 先在本书用搜索（`mdbook serve` 页面右上角）查。
2. 查 [index-src.md](index-src.md) 的源码索引，找到对应文件看原始注释。
3. 如果还是不懂，**先跳过这个词的细节，记住"它在这一步负责什么"**，往下读往往就明白了。
