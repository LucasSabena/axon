import ctypes as c
import json
import os
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
lib = c.CDLL(str(root / "libtinyasr.so"))
P, S, I = c.c_void_p, c.c_char_p, c.c_size_t


def bind(name, out, *args):
    f = getattr(lib, "tinyasr_" + name)
    f.restype = out
    f.argtypes = args
    return f


load = bind("load_file", P, S, S, S, I)
threads = bind("set_threads", None, P, c.c_uint32)
new = bind("file_new", P, P, S, c.c_uint32, S, I)
push = bind("file_push", None, P, P, I)
finish = bind("file_finish", None, P)
read = bind("file_next", S, P)
release = bind("file_free", None, P)
free = bind("free", None, P)


class Model:
    def __init__(self):
        err = c.create_string_buffer(512)
        self.ptr = load(
            os.fsencode(root / "models/en-es-it-pt.tzf"),
            os.fsencode(root / "models/silero_vad.onnx"),
            err,
            512,
        )
        if not self.ptr:
            raise RuntimeError(err.value.decode())
        threads(self.ptr, 4)

    def close(self):
        free(self.ptr)
        self.ptr = None

    def recognize(self, blocks, lang="es"):
        err = c.create_string_buffer(512)
        f = new(self.ptr, lang.encode(), 4, err, 512)
        if not f:
            raise RuntimeError(err.value.decode())
        try:

            def drain():
                while data := read(f):
                    words = json.loads(data)
                    for word in words:
                        for key in ("start", "end"):
                            word[key] = round(max(0, word[key] - 0.5), 3)
                    yield words

            # Prime the VAD with 500 ms of silence. drain() removes this offset.
            push(f, bytes(32000), 8000)
            for data in blocks:
                push(f, data, len(data) // 4)
                yield from drain()
            finish(f)
            yield from drain()
        finally:
            release(f)


def segments(pieces):
    seg = None
    for piece in pieces:
        for word in piece:
            text = word["text"].strip()
            if not text:
                continue
            start, end = word["start"], word["end"]
            if seg and (
                start - seg["end"] > 0.75
                or end - seg["start"] > 6
                or len(seg["text"]) + len(text) > 78
            ):
                yield seg
                seg = None
            if seg is None:
                seg = {"start": start, "end": end, "text": ""}
            gap = (
                " "
                if seg["text"] and not word.get("join") and text[0] not in ".,;:!?"
                else ""
            )
            seg["text"] += gap + text
            seg["end"] = end
            if text.endswith((".", "!", "?")):
                yield seg
                seg = None
    if seg:
        yield seg


if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("file", nargs="?")
    p.add_argument("--language", "-l", default="es", choices=["es", "en", "it", "pt"])
    p.add_argument("--json", action="store_true")
    a = p.parse_args()
    m = Model()
    proc = (
        subprocess.Popen(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-i",
                a.file,
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "f32le",
                "-",
            ],
            stdout=subprocess.PIPE,
        )
        if a.file
        else None
    )
    source = proc.stdout if proc else sys.stdin.buffer
    for seg in segments(m.recognize(iter(lambda: source.read(64000), b""), a.language)):
        print(
            json.dumps(seg, ensure_ascii=False) if a.json else seg["text"], flush=True
        )
    if proc and proc.wait():
        sys.exit(1)
