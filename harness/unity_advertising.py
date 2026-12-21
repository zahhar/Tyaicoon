# SPDX-License-Identifier: GPL-3.0-or-later
"""Export a local Harness scene as a Unity outdoor advertising review scene."""

import argparse
import hashlib
import json
import math
import re
import shutil
from pathlib import Path

from shapely import constrained_delaunay_triangles, make_valid, transform
from shapely.geometry import GeometryCollection, Polygon, box, shape
from shapely.geometry.polygon import orient
from shapely.ops import unary_union

from . import city_defaults
from .context import ROOT

SCENE_NAME = getattr(city_defaults, "UNITY_AD_SCENE", "Advertising.unity")


SCRIPTS = {
    "AdvertisingDisplay": "7ca7b0b38adc4ad2a57a948cf21a2709",
    "AdvertisingContext": "a1b45707f94942a9be0f86314e707c0e",
    "AdvertisingReview": "12a6171130d04c65925ea91aa5a65f4f",
}
SHADER_GUID = "d499586d05f8425493e5bacc97e24179"
AD_DIMENSIONS = {
    "poster-column": (1.32, 2.30, 0.32),
    "billboard": (6, 3, 2.4),
    "panel": (1.2, 1.8, 0.45),
    "banner": (5, 2, 2.3),
}
SCENE_GUID = "46922780e5c441628afa41186e43cfdd"
YAML_HEADER = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n"
CREATIVE_FILENAME = r"[a-z0-9]+(?:-[a-z0-9]+)*-(portrait|wide|banner)\.png"


def asset_guid(name):
    return hashlib.sha256(f"city-harness.unity.advertising/{name}".encode()).hexdigest()[:32]


def write_meta(path, guid, importer, settings=""):
    path.with_name(path.name + ".meta").write_text(
        f"fileFormatVersion: 2\nguid: {guid}\n{importer}:\n{settings}"
        "  externalObjects: {}\n  userData:\n  assetBundleName:\n  assetBundleVariant:\n",
        encoding="utf-8",
    )


def transform3(values, keys):
    return "{" + ", ".join(f"{key}: {value:.8f}" for key, value in zip(keys, values, strict=True)) + "}"


def reference(file_id):
    return f"{{fileID: {file_id}}}"


def asset_reference(file_id, guid):
    return f"{{fileID: {file_id}, guid: {guid}, type: 3}}"


class LocalFrame:
    """Match the web scene's metre scale and terrain samples, with north positive in Unity."""

    def __init__(self, source):
        west, south, east, north = source["bbox"]
        self.origin = ((west + east) / 2, (south + north) / 2)
        self.east_scale = 111320 * math.cos(math.radians(self.origin[1]))
        self.terrain = source["terrain"]
        self.datum = self.terrain["elevations"][0]
        self.columns = self.terrain["columns"]
        self.rows = self.terrain["rows"]

    def project(self, lon, lat):
        return (lon - self.origin[0]) * self.east_scale, (lat - self.origin[1]) * 111132

    def unproject(self, x, z):
        return self.origin[0] + x / self.east_scale, self.origin[1] + z / 111132

    def sample(self, column, row):
        return self.terrain["elevations"][row * self.columns + column] - self.datum

    def elevation(self, x, z):
        lon, lat = self.unproject(x, z)
        west, south, east, north = self.terrain["bbox"]
        column = min(self.columns - 1, max(0, (lon - west) / (east - west) * (self.columns - 1)))
        row = min(self.rows - 1, max(0, (north - lat) / (north - south) * (self.rows - 1)))
        left = min(self.columns - 2, int(column))
        top = min(self.rows - 2, int(row))
        horizontal, vertical = column - left, row - top
        tl, tr = self.sample(left, top), self.sample(left + 1, top)
        bl, br = self.sample(left, top + 1), self.sample(left + 1, top + 1)
        if horizontal + vertical <= 1:
            return tl + (tr - tl) * horizontal + (bl - tl) * vertical
        return br + (bl - br) * (1 - horizontal) + (tr - br) * (1 - vertical)


class Surface:
    def __init__(self, name, color):
        self.name = name
        self.color = dict(zip("rgba", (*color, 1), strict=True))
        self.vertices = []
        self.triangles = []
        self.indices = {}

    def add(self, *points):
        for point in points:
            key = tuple(round(value, 3) for value in point)
            if key not in self.indices:
                self.indices[key] = len(self.vertices) // 3
                self.vertices.extend(key)
            self.triangles.append(self.indices[key])

    def flat(self, geometry, elevation):
        for poly in polygons(geometry):
            for triangle in constrained_delaunay_triangles(poly).geoms:
                points = [(x, elevation(x, z), z) for x, z in triangle.exterior.coords[:3]]
                first, second, third = points
                if (
                    (second[2] - first[2]) * (third[0] - first[0])
                    - (second[0] - first[0]) * (third[2] - first[2])
                ) < 0:
                    second, third = third, second
                self.add(first, second, third)

    def json_value(self):
        return {
            "name": self.name,
            "color": self.color,
            "vertices": self.vertices,
            "triangles": self.triangles,
        }


def polygons(geometry):
    if geometry.is_empty:
        return
    if isinstance(geometry, Polygon):
        yield geometry
    elif geometry.geom_type == "MultiPolygon" or isinstance(geometry, GeometryCollection):
        for piece in geometry.geoms:
            yield from polygons(piece)


def context_model(source, frame, placements):
    # Draw terrain and nearby streets/building massing in the real coordinate frame.
    # Leave existing Harness buildings and roof recognition to the full gameplay scene.
    bounds = unary_union([box(x - 115, z - 115, x + 115, z + 115) for x, _, z in placements])
    ground = Surface("Terrain", (0.43, 0.47, 0.36))
    roads = Surface("Mapped carriageways", (0.31, 0.33, 0.34))
    paving = Surface("Mapped pedestrian space", (0.59, 0.58, 0.54))
    buildings = Surface("Building massing", (0.59, 0.54, 0.46))
    west, south, east, north = frame.terrain["bbox"]
    longitude = [west + (east - west) * i / (frame.columns - 1) for i in range(frame.columns)]
    latitude = [north - (north - south) * j / (frame.rows - 1) for j in range(frame.rows)]
    for row in range(frame.rows - 1):
        for column in range(frame.columns - 1):
            x0, z0 = frame.project(longitude[column], latitude[row])
            x1, z1 = frame.project(longitude[column + 1], latitude[row + 1])
            if not bounds.intersects(box(x0, z1, x1, z0)):
                continue
            tl = (x0, frame.sample(column, row), z0)
            tr = (x1, frame.sample(column + 1, row), z0)
            bl = (x0, frame.sample(column, row + 1), z1)
            br = (x1, frame.sample(column + 1, row + 1), z1)
            ground.add(tl, tr, bl, tr, br, bl)

    if placements:
        w, s, e, n = bounds.bounds
        min_lon, min_lat = frame.unproject(w - 12, s - 12)
        max_lon, max_lat = frame.unproject(e + 12, n + 12)
        geographic_bounds = box(min_lon, min_lat, max_lon, max_lat)

        for feature in source["geography"]["features"]:
            properties = feature["properties"]
            kind = properties.get("kind")
            if kind not in {"road", "path", "plaza"} or properties.get("bridge") or properties.get("tunnel"):
                continue
            geometry = shape(feature["geometry"])
            if not geometry.intersects(geographic_bounds):
                continue
            geometry = make_valid(transform(geometry, frame.project, interleaved=False))
            surface = roads if kind == "road" else paving
            if geometry.geom_type in {"LineString", "MultiLineString"}:
                width = properties.get("width") or (6 if kind == "road" else 2)
                geometry = geometry.buffer(float(width) / 2, quad_segs=2)
            geometry = geometry.intersection(bounds)
            offset = 0.07 if kind == "road" else 0.095
            surface.flat(geometry, lambda x, z: frame.elevation(x, z) + offset)

        for feature in source["buildings"]["features"]:
            geometry = shape(feature["geometry"])
            if not geometry.intersects(geographic_bounds):
                continue
            geometry = make_valid(transform(geometry, frame.project, interleaved=False))
            if not geometry.intersects(bounds):
                continue
            for poly in polygons(geometry):
                # Full intersecting footprints avoid false cut-off walls along the review boundary.
                base = frame.elevation(*poly.representative_point().coords[0]) - 0.3
                top = base + feature["properties"]["height_m"]
                buildings.flat(poly, lambda *_: top)
                # Reorient exterior and hole rings so the side normals face away from solid massing.
                poly = orient(poly, sign=1)
                for ring in [poly.exterior, *poly.interiors]:
                    for (x0, z0), (x1, z1) in zip(ring.coords, ring.coords[1:]):
                        a, b = (x0, base, z0), (x1, base, z1)
                        c, d = (x0, top, z0), (x1, top, z1)
                        buildings.add(a, c, b, b, c, d)
    return {
        "surfaces": [
            surface.json_value() for surface in (ground, roads, paving, buildings) if surface.vertices
        ]
    }


class UnityScene:
    def __init__(self):
        self.blocks = []
        self.roots = []
        self.next_id = 100

    def document(self, class_id, local_id, name, attributes):
        self.blocks.append(f"--- !u!{class_id} &{local_id}\n{name}:\n" + attributes.strip("\n") + "\n")

    def game_object(
        self,
        name,
        components,
        position=(0, 0, 0),
        rotation=(0, 0, 0, 1),
        parent=0,
        children=(),
        tag="Untagged",
    ):
        object_id = self.next_id
        transform_id = object_id + 1
        self.next_id += 2 + len(components)
        component_ids = list(range(object_id + 2, self.next_id))
        refs = "\n".join(
            f"  - component: {reference(component)}" for component in [transform_id, *component_ids]
        )
        self.document(
            1,
            object_id,
            "GameObject",
            f"""  m_ObjectHideFlags: 0
  serializedVersion: 6
  m_Component:
{refs}
  m_Layer: 0
  m_Name: {json.dumps(name, ensure_ascii=False)}
  m_TagString: {tag}
  m_IsActive: 1""",
        )
        child_refs = "\n" + "\n".join(f"  - {reference(child)}" for child in children) if children else " []"
        self.document(
            4,
            transform_id,
            "Transform",
            f"""  m_ObjectHideFlags: 0
  m_GameObject: {reference(object_id)}
  serializedVersion: 2
  m_LocalRotation: {transform3(rotation, "xyzw")}
  m_LocalPosition: {transform3(position, "xyz")}
  m_LocalScale: {{x: 1, y: 1, z: 1}}
  m_ConstrainProportionsScale: 0
  m_Children:{child_refs}
  m_Father: {reference(parent)}
  m_LocalEulerAnglesHint: {{x: 0, y: 0, z: 0}}""",
        )
        if not parent:
            self.roots.append(transform_id)
        for component_id, (class_id, kind, attributes) in zip(component_ids, components, strict=True):
            self.document(
                class_id,
                component_id,
                kind,
                f"""  m_ObjectHideFlags: 0
  m_GameObject: {reference(object_id)}
  m_Enabled: 1
{attributes}""",
            )
        return transform_id, component_ids

    @staticmethod
    def script(name, attributes):
        return (
            114,
            "MonoBehaviour",
            f"""  m_EditorHideFlags: 0
  m_Script: {asset_reference(11500000, SCRIPTS[name])}
  m_Name:
  m_EditorClassIdentifier:
{attributes}""",
        )

    def render(self, sun_id):
        # Scene-level ambient settings also apply while inspecting the scene outside Play Mode.
        self.document(
            104,
            1,
            "RenderSettings",
            f"""  m_ObjectHideFlags: 0
  serializedVersion: 10
  m_Fog: 0
  m_AmbientSkyColor: {{r: .65, g: .67, b: .69, a: 1}}
  m_AmbientEquatorColor: {{r: .65, g: .67, b: .69, a: 1}}
  m_AmbientGroundColor: {{r: .65, g: .67, b: .69, a: 1}}
  m_AmbientIntensity: 1
  m_AmbientMode: 3
  m_SkyboxMaterial: {{fileID: 0}}
  m_DefaultReflectionMode: 0
  m_DefaultReflectionResolution: 128
  m_Sun: {reference(sun_id)}""",
        )
        render_settings = self.blocks.pop()
        roots = "".join(f"\n  - {reference(transform_id)}" for transform_id in self.roots)
        self.document(1660057539, 9223372036854775807, "SceneRoots", f"  m_Roots:{roots}")
        return YAML_HEADER + render_settings + "".join(self.blocks)


def creative_filename(properties):
    creative = properties.get("creativeId")
    if not creative:
        return ""
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", creative):
        raise ValueError(f"Invalid creative ID: {creative}")
    aspect = properties["width_m"] / properties["height_m"]
    if properties["kind"] == "poster-column":
        repeats = properties.get("faces")
        aspect *= math.pi / (repeats if repeats in {1, 2, 3} else 3)
    variant = "portrait" if aspect < math.sqrt(4 / 3) else "wide" if aspect < math.sqrt(5) else "banner"
    return f"{creative}-{variant}.png"


def copy_creative(source_path, path):
    shutil.copyfile(source_path, path)
    guid = asset_guid(path.name)
    write_meta(
        path,
        guid,
        "TextureImporter",
        """  serializedVersion: 13
  mipmaps:
    mipMapMode: 0
    enableMipMap: 1
    sRGBTexture: 1
  isReadable: 0
  streamingMipmaps: 0
  textureType: 0
  textureShape: 1
  maxTextureSize: 2048
  alphaIsTransparency: 0
  nPOTScale: 0
  textureSettings:
    serializedVersion: 2
    filterMode: 1
    aniso: 4
    mipBias: 0
    wrapU: 0
    wrapV: 1
    wrapW: 1
""",
    )
    return hashlib.sha256(path.read_bytes()).hexdigest()


def install_project(project):
    template = ROOT / "unity"
    if not template.is_dir():
        raise ValueError("Install the advertising Unity template in the host project under unity/")
    if project.resolve() == template.resolve():
        return
    files = [
        *template.glob("Assets/Scripts/*.cs"),
        *template.glob("Assets/Scripts/*.cs.meta"),
        *template.glob("Assets/Shaders/*.shader"),
        *template.glob("Assets/Shaders/*.shader.meta"),
        template / "Packages/manifest.json",
        template / "ProjectSettings/ProjectVersion.txt",
        template / "ProjectSettings/EditorBuildSettings.asset",
        template / ".gitignore",
    ]
    for path in files:
        target = project / path.relative_to(template)
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)


def measurement(value, fallback, lower, upper):
    return value if isinstance(value, (float, int)) and lower <= value <= upper else fallback


def quaternion(pitch, yaw):
    y_sin, y_cos = math.sin(yaw / 2), math.cos(yaw / 2)
    x_sin, x_cos = math.sin(pitch / 2), math.cos(pitch / 2)
    return y_cos * x_sin, y_sin * x_cos, -y_sin * x_sin, y_cos * x_cos


def camera_pose(first):
    position, heading, properties = first
    face = position[1] + properties["base_height_m"] + properties["height_m"] / 2
    distance = max(4.5, max(properties["width_m"], properties["height_m"]) * 1.65)
    x = position[0] + math.sin(heading) * distance + math.cos(heading) * distance * 0.25
    z = position[2] + math.cos(heading) * distance - math.sin(heading) * distance * 0.25
    y = position[1] + max(1.7, properties["base_height_m"] * 0.65)
    pitch = math.atan2(y - face, math.hypot(position[0] - x, position[2] - z))
    yaw = math.atan2(position[0] - x, position[2] - z)
    return (x, y, z), quaternion(pitch, yaw)


def export(scene_file, project, creative_root):
    source = json.loads(scene_file.read_text(encoding="utf-8"))
    layer = source.get("outdoor_advertising")
    if source.get("version") != 1 or not layer or layer.get("version") != 1:
        raise ValueError("Expected Harness scene v1 and outdoor advertising layer v1.")

    frame = LocalFrame(source)
    placements = []
    features = sorted(layer["features"], key=lambda feature: str(feature["id"]))
    for feature in features:
        properties = dict(feature["properties"])
        if not properties["renderable"] or properties["kind"] not in AD_DIMENSIONS:
            continue
        if properties["mount"] != "freestanding" and (properties["kind"], properties["mount"]) != (
            "banner",
            "building",
        ):
            continue
        w, h, base = AD_DIMENSIONS[properties["kind"]]
        properties["width_m"] = measurement(properties.get("width_m"), w, 0.1, 60)
        properties["height_m"] = measurement(properties.get("height_m"), h, 0.1, 30)
        properties["base_height_m"] = measurement(properties.get("base_height_m"), base, 0, 60)
        lon, lat = feature["geometry"]["coordinates"]
        x, z = frame.project(lon, lat)
        heading = math.radians(measurement(properties.get("rotation_deg"), 0, 0, 360))
        placements.append(((x, frame.elevation(x, z), z), heading, properties, feature))
    if not placements:
        raise ValueError("The scene contains no renderable advertising displays.")

    creative_files = {creative_filename(properties) for _, _, properties, _ in placements} - {""}
    for filename in creative_files:
        if not (creative_root / filename).is_file():
            raise FileNotFoundError(creative_root / filename)
    install_project(project)
    scenes = project / "Assets" / "Scenes"
    generated = project / "Assets" / "Generated"
    scenes.mkdir(parents=True, exist_ok=True)
    generated.mkdir(parents=True, exist_ok=True)
    context = context_model(source, frame, [position for position, *_ in placements])
    previous_path = generated / "AdvertisingPlacement.json"
    previous = (
        json.loads(previous_path.read_text(encoding="utf-8"))["placements"] if previous_path.exists() else []
    )
    previous_files = {placement["creative"] for placement in previous if placement["creative"]}
    hashes = {
        filename: copy_creative(creative_root / filename, generated / filename)
        for filename in sorted(creative_files)
    }
    context_path = generated / "AdvertisingContext.json"
    context_path.write_text(json.dumps(context, separators=(",", ":")) + "\n", encoding="utf-8")
    context_guid = asset_guid(context_path.name)
    write_meta(context_path, context_guid, "TextScriptImporter")
    scene = UnityScene()
    shader = asset_reference(4800000, SHADER_GUID)
    scene.game_object(
        "Local street context",
        [
            scene.script(
                "AdvertisingContext",
                f"  context: {asset_reference(4900000, context_guid)}\n  surfaceShader: {shader}",
            )
        ],
    )
    camera_position, camera_rotation = camera_pose(placements[0][:3])
    _, (camera_id,) = scene.game_object(
        "Advertising review camera",
        [
            (
                20,
                "Camera",
                """  serializedVersion: 2
  m_ClearFlags: 2
  m_BackGroundColor: {r: .66, g: .76, b: .84, a: 1}
  m_NormalizedViewPortRect: {serializedVersion: 2, x: 0, y: 0, width: 1, height: 1}
  near clip plane: .07
  far clip plane: 300
  field of view: 47
  orthographic: 0
  orthographic size: 5
  m_Depth: 0
  m_CullingMask: {serializedVersion: 2, m_Bits: 4294967295}
  m_TargetEye: 3
  m_HDR: 1
  m_AllowMSAA: 1
  m_OcclusionCulling: 1""",
            )
        ],
        camera_position,
        camera_rotation,
        tag="MainCamera",
    )
    _, (sun_id,) = scene.game_object(
        "Sun",
        [
            (
                108,
                "Light",
                """  serializedVersion: 11
  m_Type: 1
  m_Shape: 0
  m_Color: {r: 1, g: .95, b: .82, a: 1}
  m_Intensity: 1
  m_Range: 10
  m_SpotAngle: 30
  m_InnerSpotAngle: 21.8
  m_Shadows: {m_Type: 0}
  m_CullingMask: {serializedVersion: 2, m_Bits: 4294967295}
  m_RenderingLayerMask: 1
  m_Lightmapping: 4""",
            )
        ],
        rotation=quaternion(math.radians(47), math.radians(160)),
    )
    parent_id = scene.next_id + 1
    child_ids = [scene.next_id + 3 + index * 3 for index in range(len(placements))]
    scene.game_object("Outdoor advertising", [], children=child_ids)

    display_refs = []
    evidence = []
    for position, heading, properties, feature in placements:
        filename = creative_filename(properties)
        texture = asset_reference(2800000, asset_guid(filename)) if filename else reference(0)
        ident = str(feature["id"])
        attrs = "".join(
            f"  {field}: {json.dumps(str(properties.get(key) or ''), ensure_ascii=False)}\n"
            for field, key in [
                ("sourceId", "source_id"),
                ("kind", "kind"),
                ("mount", "mount"),
                ("lighting", "lighting"),
                ("creativeId", "creativeId"),
                ("cap", "cap"),
                ("variant", "variant"),
            ]
        )
        attrs += f"""  creative: {texture}
  surfaceShader: {shader}
  widthM: {properties["width_m"]}
  heightM: {properties["height_m"]}
  baseHeightM: {properties["base_height_m"]}
  totalHeightM: {properties.get("total_height_m") or 0}
  faces: {int(properties.get("faces") or 0)}
  supports: {int(properties.get("support_count") or 0)}
  headingDegrees: {math.degrees(heading):.6f}"""
        transform_id, (display_id,) = scene.game_object(
            f"{properties['kind']} · {ident}",
            [scene.script("AdvertisingDisplay", attrs)],
            position,
            quaternion(0, heading),
            parent=parent_id,
        )
        display_refs.append(f"  - {reference(display_id)}")
        evidence.append(
            {
                "id": ident,
                "transformFileId": transform_id,
                "coordinatesLonLat": feature["geometry"]["coordinates"],
                "positionM": [round(value, 8) for value in position],
                "headingDegrees": round(math.degrees(heading), 6),
                "kind": properties["kind"],
                "mount": properties["mount"],
                "lighting": properties["lighting"],
                "widthM": properties["width_m"],
                "heightM": properties["height_m"],
                "baseHeightM": properties["base_height_m"],
                "hostBuilding": properties.get("host_building"),
                "creative": filename or None,
                "creativeSha256": hashes.get(filename),
            }
        )
    scene.game_object(
        "Advertising review controls",
        [
            scene.script(
                "AdvertisingReview",
                f"  reviewCamera: {reference(camera_id)}\n  sun: {reference(sun_id)}\n  displays:\n"
                + "\n".join(display_refs),
            )
        ],
    )

    scene_path = scenes / SCENE_NAME
    scene_path.write_text(scene.render(sun_id), encoding="utf-8")
    write_meta(scene_path, SCENE_GUID, "DefaultImporter")
    manifest = {
        "version": 1,
        "sourceScene": source["title"],
        "sourceSceneBbox": source["bbox"],
        "sourceLayerSha256": hashlib.sha256(
            json.dumps(layer, sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest(),
        "frame": {"eastUpNorth": True, "originLonLat": frame.origin, "terrainDatumM": frame.datum},
        "inventoryCount": len(features),
        "placements": evidence,
    }
    manifest_path = generated / "AdvertisingPlacement.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    write_meta(manifest_path, asset_guid(manifest_path.name), "TextScriptImporter")
    for filename in previous_files - creative_files:
        if re.fullmatch(CREATIVE_FILENAME, filename):
            (generated / filename).unlink(missing_ok=True)
            (generated / (filename + ".meta")).unlink(missing_ok=True)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scene", type=Path)
    parser.add_argument("--project", type=Path, default=ROOT / "unity")
    parser.add_argument("--creatives", type=Path, default=ROOT / "game/public/ad-creatives")
    args = parser.parse_args()
    manifest = export(args.scene, args.project, args.creatives)
    print(
        f"Placed {len(manifest['placements'])} of {manifest['inventoryCount']} inventory records in {args.project / 'Assets/Scenes' / SCENE_NAME}"
    )


if __name__ == "__main__":
    main()
