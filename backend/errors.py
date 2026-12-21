"""Unified business error.  Two-argument construction remains compatible with V3."""
from __future__ import annotations

from typing import Any


class ApiError(Exception):
    def __init__(self, status: int, message: str, code: str = "BAD_REQUEST",
                 field: str | None = None, **details: Any):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code
        self.field = field
        self.details = details
