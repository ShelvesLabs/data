import errno
import functools
from collections.abc import Callable
from typing import Any

Answer = dict[str, Any]


class Refused(Exception):
    def __init__(self, code: str, /, **params: str | int | bool) -> None:
        super().__init__(code)
        self.code = code
        self.params = params

    def answer(self) -> Answer:
        return {"ok": False, "code": self.code, "params": self.params}


def answer(**more: Any) -> Answer:
    return {"ok": True, **more}


_CODES = {
    errno.ENOSPC: "no-space",
    errno.EDQUOT: "no-space",
    errno.EACCES: "no-access",
    errno.EPERM: "no-access",
    errno.EROFS: "no-access",
}


def to_refusal(error: OSError) -> Refused:
    return Refused(_CODES.get(error.errno or 0, "unavailable"))


def returns_answer(method: Callable[..., Answer]) -> Callable[..., Answer]:
    @functools.wraps(method)
    def run(*args: Any, **named: Any) -> Answer:
        try:
            return method(*args, **named)
        except Refused as refusal:
            return refusal.answer()
        except OSError as error:
            return to_refusal(error).answer()
        # The consumer's validators and merges run here too.
        except Exception:  # noqa: BLE001
            return Refused("unavailable").answer()

    return run
