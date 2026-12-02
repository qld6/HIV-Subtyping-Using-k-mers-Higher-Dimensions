"""Generate sparse k-mer rule bounds from a labeled development CSV."""

import argparse
from collections import Counter
import csv
import json
import math
from pathlib import Path
import re
import struct

MODULES = (8, 10, 12, 13, 14, 15, 16)
DIGITS = dict(zip("ACGT", range(4)))
HEADER = struct.Struct("<4sIII")
ENTRY = struct.Struct("<Idd")


def read_sequences(path):
    groups = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        if not {"subtype", "sequence"}.issubset(reader.fieldnames or []):
            raise ValueError("The development CSV needs subtype and sequence columns.")
        for row in reader:
            label = row["subtype"]
            if label is None or not label.strip():
                continue
            sequence = row["sequence"]
            if sequence is None:
                raise ValueError(f"Missing sequence on line {reader.line_num}.")
            groups.setdefault(label, []).append(re.sub(r"[^ACGT]", "", sequence))
    if not groups:
        raise ValueError("The development CSV has no labeled sequences.")
    return groups


def observed_counts(sequence, k):
    mask = 4 ** k - 1
    index = 0
    counts = Counter()
    for position, base in enumerate(sequence):
        index = ((index << 2) | DIGITS[base]) & mask
        if position >= k - 1:
            counts[index] += 1
    return counts


def write_bounds(path, sequences, k):
    sample_size = len(sequences)
    with path.open("wb") as output:
        if sample_size == 1:
            output.write(HEADER.pack(b"KMR1", 1, 0, 0))
            return

        stats = {}
        for sequence in sequences:
            windows = len(sequence) - k + 1
            if windows <= 0:
                continue
            for index, count in observed_counts(sequence, k).items():
                value = count / windows * 4 ** k
                state = stats.get(index)
                if state is None:
                    stats[index] = [1, value, 0.0]
                else:
                    state[0] += 1
                    delta = value - state[1]
                    state[1] += delta / state[0]
                    state[2] += delta * (value - state[1])

        # Absent biases contribute exact zeros. Globally absent features use [0, 0].
        output.write(HEADER.pack(b"KMR1", 0, len(stats), 0))
        reject_zero = 0
        for index in sorted(stats):
            seen, mean, squared_deviations = stats[index]
            fraction = seen / sample_size
            squared_deviations += mean ** 2 * fraction * (sample_size - seen)
            mean *= fraction
            spread = 3 * math.sqrt(squared_deviations / (sample_size - 1))
            low, high = mean - spread, mean + spread
            reject_zero += not low <= 0 <= high
            output.write(ENTRY.pack(index, low, high))
        output.seek(0)
        output.write(HEADER.pack(b"KMR1", 0, len(stats), reject_zero))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("development_csv", type=Path)
    parser.add_argument("--max-k", type=int, choices=MODULES, default=16)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    groups = read_sequences(args.development_csv)
    output = args.output or Path(f"sparse_rules_k1_k{args.max_k}")
    output.mkdir(parents=True, exist_ok=False)
    for subtype, (label, sequences) in enumerate(groups.items()):
        for k in range(1, args.max_k + 1):
            write_bounds(output / f"bounds_{subtype}_k{k}.bin", sequences, k)
        print(f"{label}: {len(sequences):,} sequences through k={args.max_k}", flush=True)

    manifest = {"format": "kmer-sparse-v1", "max_k": args.max_k, "subtypes": list(groups)}
    (output / "sparse_rules.json").write_text(json.dumps(manifest), encoding="utf-8")
    print(f"Rule folder saved to {output.resolve()}")


if __name__ == "__main__":
    main()
