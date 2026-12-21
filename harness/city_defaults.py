# SPDX-License-Identifier: GPL-3.0-or-later
"""Optional host policy. Supply city names and provider choices in the host project."""

CITY = None
CACHE = None
METRIC_CRS = None
JUNCTION_NODES = ()
JUNCTION_DECKS = ()
JUNCTION_TROLLEY_MARKER = None
HUB_PREFIX = ""
BUS_OSM = None
STOREY_REGISTER = None
REGISTER_NAME = "optional building register (the city building register points)"
COVER_SOURCE = None
COVER_METHOD = "Mapped surfaces"
PARCEL_PREFIX = None
ENRICH_WATER = None

ABSENT = ()
STOP_CRS = "EPSG:4326"

LANDMARKS = None
DECK_RECIPES = ()
FIT_DECK = None
MONUMENT = None

STAGE_DIRECTORY = None

MASSING_VIEWS = {}
COVER_CONFIG = None
FACT_SOURCES = {}
ADDRESS_SOURCE = None
REGISTER_PREFIX = "optional building register"

PREVIEW_HOME = "harbor-tiles"

MATCH_SOURCE = "Matched height, storey, roof and exterior finish tags."
AMBIGUOUS_FOOTPRINT = "ambiguous_footprints"

# Optional host implementing the detailed district acquisition contract.
district_sources = None
