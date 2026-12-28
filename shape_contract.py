"""Tiny standard-library Transformer Decoder interface/causal-mask checker.

This is a learning contract, not a Transformer implementation and not copied
from the tutorial. It intentionally runs without third-party dependencies.
"""


def decoder_contract(target_shape, memory_shape, src_mask_shape, tgt_mask):
    if len(target_shape) != 3 or len(memory_shape) != 3:
        return False
    batch, target_len, width = target_shape
    memory_batch, source_len, memory_width = memory_shape
    if batch != memory_batch or width != memory_width or target_len < 1 or source_len < 1:
        return False
    if src_mask_shape != (batch, 1, source_len):
        return False
    if len(tgt_mask) != target_len or any(len(row) != target_len for row in tgt_mask):
        return False
    # Row i can read keys 0..i, never keys after i.
    return all(bool(tgt_mask[i][j]) == (j <= i) for i in range(target_len) for j in range(target_len))


def main():
    target = (2, 4, 8)   # [batch, target_length, d_model]
    memory = (2, 6, 8)   # [batch, source_length, d_model]
    src_mask = (2, 1, 6)
    causal = [
        [True, False, False, False],
        [True, True, False, False],
        [True, True, True, False],
        [True, True, True, True],
    ]
    assert decoder_contract(target, memory, src_mask, causal)

    leaked_future = [row[:] for row in causal]
    leaked_future[0][3] = True
    assert not decoder_contract(target, memory, src_mask, leaked_future)
    assert not decoder_contract((2, 4, 8), (1, 6, 8), src_mask, causal)
    assert not decoder_contract(target, memory, (2, 1, 5), causal)
    print("shape and causal-mask checks passed")


if __name__ == "__main__":
    main()
