# SPDX-License-Identifier: GPL-3.0-or-later
"""Small-area metric projection and footprint repair."""

from .footprint_geometry import _as_polygon as _as_polygon
from .footprint_geometry import _polygon_parts as _polygon_parts
from .footprint_geometry import projection as projection
from .ordinary_defaults import estimated_height as _estimated_height

__all__ = ["_as_polygon", "_polygon_parts", "projection", "_estimated_height"]
