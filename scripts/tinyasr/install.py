"""Install AXON's pinned Linux CPU runtime as the host user, without Python packages."""

import concurrent.futures
import gzip
import hashlib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

REVISION = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84"
DEST = Path.home() / ".local/share/tinyasr"
MODELS = ["models/en-es-it-pt.tzf", "models/silero_vad.onnx"]


def download(url):
    return subprocess.check_output(["curl", "--retry", "3", "-fsSL", url])


def install():
    tree = json.loads(
        download(
            "https://api.github.com/repos/dkaraush/tinyasr/git/trees/"
            + REVISION
            + "?recursive=1"
        )
    )
    if tree["sha"] != REVISION or tree["truncated"]:
        raise RuntimeError("Invalid source tree")
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)

        def fetch(entry):
            name = entry["path"]
            if entry["type"] != "blob" or not (
                name.startswith(("src/", "include/"))
                or name in ["Cargo.toml", "LICENSE"]
                or name in [m + ".gz" for m in MODELS]
            ):
                return
            path = root / name.removesuffix(".gz")
            if not path.resolve().is_relative_to(root.resolve()):
                raise ValueError(name)
            data = download(
                f"https://raw.githubusercontent.com/dkaraush/tinyasr/{REVISION}/{name}"
            )
            if (
                hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
                != entry["sha"]
            ):
                raise RuntimeError("Invalid download " + name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(gzip.decompress(data) if name.endswith(".gz") else data)

        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            list(pool.map(fetch, tree["tree"]))
        subprocess.run(
            ["cargo", "build", "--offline", "--release", "--features", "c-api"],
            cwd=root,
            check=True,
        )
        subprocess.run(
            [
                "gcc",
                "-shared",
                "-o",
                "libtinyasr.so",
                "-Wl,--whole-archive",
                "target/release/libtinyasr.a",
                "-Wl,--no-whole-archive",
                "-lm",
                "-ldl",
                "-lpthread",
            ],
            cwd=root,
            check=True,
        )
        shutil.copyfile(Path(__file__).with_name("tiny.py"), root / "tiny.py")
        subprocess.run(
            ["python3", "-c", "import tiny; tiny.Model().close()"], cwd=root, check=True
        )
        for name in [*MODELS, "LICENSE", "libtinyasr.so", "tiny.py"]:
            path = DEST / name
            path.parent.mkdir(parents=True, exist_ok=True)
            staged = path.with_suffix(path.suffix + ".new")
            shutil.copyfile(root / name, staged)
            staged.replace(path)


if __name__ == "__main__":
    install()
