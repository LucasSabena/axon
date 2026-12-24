"""Writes one packet of small uploaded files, as the regular host user.

stdin: 4-byte big-endian header length, a JSON header
{"files": [{"dir", "name", "size", "overwrite"}]} and every file's bytes in order.
stdout: {"results": [{"ok": true, "created": bool} | {"ok": false, "error": str}]}

Directories arrive already resolved and are walked without following links, so a
link swapped in meanwhile can't redirect a write. Each file is staged next to its
destination and published atomically; without "overwrite" nothing is replaced.
"""
import errno
import json
import os
import secrets
import stat
import struct
import sys

DIRECTORY = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
EXISTS = "Ya existe un archivo distinto con ese nombre"
MESSAGES = {
    errno.EACCES: "Sin permiso para escribir en la carpeta",
    errno.EPERM: "Sin permiso para escribir en la carpeta",
    errno.ENOSPC: "No hay espacio suficiente en el disco",
    errno.EDQUOT: "No hay espacio suficiente en el disco",
    errno.EROFS: "El volumen es de solo lectura",
    errno.EISDIR: "Ya existe una carpeta con ese nombre",
    errno.ENOTDIR: "Una carpeta del destino es un archivo o cambió",
    errno.ELOOP: "La carpeta destino cambió",
    errno.ENAMETOOLONG: "El nombre es demasiado largo",
}


def open_directory(path):
    """Open an absolute directory, creating the missing levels."""
    fd = os.open("/", DIRECTORY)
    for part in (p for p in path.split("/") if p):
        try:
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except FileNotFoundError:
                try:
                    os.mkdir(part, 0o777, dir_fd=fd)
                except FileExistsError:
                    pass
                child = os.open(part, DIRECTORY, dir_fd=fd)
        finally:
            os.close(fd)
        fd = child
    return fd


def same_content(directory, name, data):
    """True when a retried packet finds the file it had already written."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except OSError:
        return False
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        return stat.S_ISREG(info.st_mode) and info.st_size == len(data) and handle.read() == data


def exists(directory, name):
    try:
        os.stat(name, dir_fd=directory, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False


def keep_existing(directory, name, data):
    if same_content(directory, name, data):
        return {"ok": True, "created": False}
    return {"ok": False, "error": EXISTS}


def write_file(directory, name, data, overwrite):
    staged = ".axon-upload." + secrets.token_hex(8) + ".part"
    fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o666, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        if overwrite:
            os.rename(staged, name, src_dir_fd=directory, dst_dir_fd=directory)
            return {"ok": True, "created": False}
        try:
            # link() refuses to replace an existing name, unlike rename().
            os.link(staged, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        except FileExistsError:
            return keep_existing(directory, name, data)
        except OSError as error:
            if error.errno not in (errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):
                raise
            # Filesystems without hard links (exFAT, some network shares).
            if exists(directory, name):
                return keep_existing(directory, name, data)
            os.rename(staged, name, src_dir_fd=directory, dst_dir_fd=directory)
        return {"ok": True, "created": True}
    finally:
        try:
            os.unlink(staged, dir_fd=directory)
        except FileNotFoundError:
            pass


def read_exactly(stream, size):
    data = stream.read(size)
    if len(data) != size:
        raise SystemExit("paquete incompleto")
    return data


def main():
    stream = sys.stdin.buffer
    length = struct.unpack(">I", read_exactly(stream, 4))[0]
    files = json.loads(read_exactly(stream, length))["files"]
    results = []
    current, directory, failure = None, None, None
    for item in files:
        data = read_exactly(stream, item["size"])
        # Files arrive grouped by folder: open each one once.
        if item["dir"] != current:
            if directory is not None:
                os.close(directory)
            current, directory, failure = item["dir"], None, None
            try:
                directory = open_directory(current)
            except OSError as error:
                failure = error
        try:
            if failure:
                raise failure
            results.append(write_file(directory, item["name"], data, item["overwrite"]))
        except OSError as error:
            results.append({"ok": False, "error": MESSAGES.get(error.errno, "No se pudo guardar el archivo")})
    json.dump({"results": results}, sys.stdout)


if __name__ == "__main__":
    main()
