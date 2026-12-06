"""Stage validated hdiutil operands without following worker-controlled links."""
from contextlib import contextmanager
import ctypes
import errno
import os
from pathlib import Path
import stat
import sys
import uuid

lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
clone = lib.fclonefileat
copy = lib.fcopyfile
# Darwin sys/fcntl.h and copyfile.h
NOFOLLOW_ANY = 0x20000000
COPYFILE_ALL = 0xF


@contextmanager
def opened(path, flags=0, *, dir_fd=None, mode=0o600):
    fd = os.open(path, flags | os.O_NONBLOCK | NOFOLLOW_ANY, mode, dir_fd=dir_fd)
    try:
        yield fd
    finally:
        os.close(fd)


def copy_regular(source, parent, name):
    info = os.fstat(source)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("hdiutil staging requires singly linked regular files")
    # APFS clones preserve app metadata without copying the data blocks.
    if clone(source, parent, os.fsencode(name), 0) == 0:
        return
    with opened(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, dir_fd=parent) as target:
        if copy(source, target, None, COPYFILE_ALL) != 0:
            raise OSError(ctypes.get_errno(), "could not stage hdiutil file")


def copy_directory(source, parent, name):
    os.mkdir(name, mode=0o700, dir_fd=parent)
    with opened(name, os.O_DIRECTORY, dir_fd=parent) as target:
        for entry in os.listdir(source):
            mode = os.stat(entry, dir_fd=source, follow_symlinks=False).st_mode
            if stat.S_ISLNK(mode):
                # Preserve bundle and Applications links as links in the image.
                os.symlink(os.readlink(entry, dir_fd=source), entry, dir_fd=target)
            elif stat.S_ISDIR(mode):
                with opened(entry, os.O_DIRECTORY, dir_fd=source) as child:
                    copy_directory(child, target, entry)
            elif stat.S_ISREG(mode):
                with opened(entry, dir_fd=source) as child:
                    copy_regular(child, target, entry)
            else:
                raise ValueError("hdiutil staging requires directories, files or symbolic links")
        os.fchmod(target, os.fstat(source).st_mode & 0o777)


def publish(source, parent, name):
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("hdiutil target must be a regular file")
    try:
        os.replace(source, name, dst_dir_fd=parent)
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
        temporary = ".tp-hdiutil-" + uuid.uuid4().hex
        try:
            with opened(source) as fd:
                copy_regular(fd, parent, temporary)
            os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            try:
                os.unlink(temporary, dir_fd=parent)
            except FileNotFoundError:
                pass


def main():
    action, source, destination = sys.argv[1:]
    destination = Path(destination)
    with opened(destination.parent, os.O_DIRECTORY) as parent:
        if action == "publish":
            publish(source, parent, destination.name)
        else:
            with opened(source, os.O_DIRECTORY if action == "directory" else 0) as fd:
                (copy_directory if action == "directory" else copy_regular)(fd, parent, destination.name)


try:
    main()
except (OSError, ValueError) as error:
    sys.exit(str(error))
