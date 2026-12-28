# Transformer Decoder 小项目：形状与因果 Mask 契约

## 目标

把视频截图中可观察的 Decoder 接口组织成一个小而可运行的形状检查：Decoder 收到 target 序列 `x`、Encoder `memory`、source mask 与 target mask；每层保留 target 长度和模型宽度，mask 禁止 decoder 位置读取未来 token。它不导入、复制或运行视频中的代码，也不依赖 PyTorch。

## 运行

```bash
python shape_contract.py
```

预期输出：`shape and causal-mask checks passed`

## 选定的形状契约（本项目自定义）

- `target`: `[batch, target_length, d_model]`
- `memory`: `[batch, source_length, d_model]`
- `src_mask`: `[batch, 1, source_length]`，True 表示 source key 可见。
- `tgt_mask`: `[1, target_length, target_length]`，True 表示可见；因果上三角必须为 False。
- 三个子层接口：masked self-attention `(x, x, x, tgt_mask)`、cross-attention `(x, memory, memory, src_mask)`、FFN `(x)`；残差归一化后 shape 不变。

这套 Boolean mask 约定是本项目自己的简化契约，真实实现也可能采用浮点加法 mask、不同广播维或 padding-mask 组合。脚本只检查接口维数与因果可见性，没有实现注意力、LayerNorm、梯度、tokenizer、训练或翻译质量。

## 验收

脚本检查 batch/target/source 维度相容，屏蔽未来 token；再人为翻转一项未来可见性，负例必须被拒绝。它不需要从网络下载代码或安装依赖，因而不会因执行课程材料而引入供应链风险。
