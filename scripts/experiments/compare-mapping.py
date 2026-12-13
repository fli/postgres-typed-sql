"""Compare file reads with a read-only mapping on a private immutable pack.

Isolate the cost of loading and digest verification in the same runtime.
This does not measure JavaScript decoding or working tree validation.
"""

from hashlib import sha256
import json
from mmap import ACCESS_READ, mmap
from pathlib import Path
from statistics import median
import sys
from tempfile import TemporaryDirectory
from time import perf_counter_ns

receipt = json.loads(Path(sys.argv[1]).read_text())
samples = {"mapped": [], "read": []}
with TemporaryDirectory(prefix="pts-mapping-") as folder:
    pack = Path(folder) / "project.pts"
    data = Path(receipt["file"]).read_bytes()
    if sha256(data).hexdigest() != receipt["sha256"]:
        raise ValueError("Unexpected artifact digest")
    size = pack.write_bytes(data)
    del data
    for i in range(22):
        for mode in (list(samples) if i % 2 else reversed(samples)):
            start = perf_counter_ns()
            with pack.open("rb") as handle:
                if mode == "mapped":
                    with mmap(handle.fileno(), 0, access=ACCESS_READ) as mapped:
                        result = sha256(mapped).hexdigest()
                else:
                    result = sha256(handle.read()).hexdigest()
            elapsed = (perf_counter_ns() - start) / 1e6
            if result != receipt["sha256"]:
                raise ValueError("Digest changed")
            if i >= 2:
                samples[mode].append(round(elapsed, 3))
print(json.dumps({"bytes": size, "medianMs": {k: median(v) for k, v in samples.items()}, "samples": samples}))
