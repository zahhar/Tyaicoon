# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "deploy"))
from pack_scene import LIMIT, pack_scene  # noqa: E402
from harness.package import runtime_files  # noqa: E402


class PackSceneTest(unittest.TestCase):
    def test_post_build_timetable_keeps_district_facts_bound_to_original_features(self):
        from harness.city_facts import scene_digest

        with TemporaryDirectory() as temp:
            path = Path(temp) / "scene.json"
            original = {"origin": [0.0, 0.0], "title": "Sample"}
            path.write_text(json.dumps(original))
            before = scene_digest(path)
            added = dict(original, flight_day={"file": "flight-day-test.json", "addedNetwork": True},
                         airfield_network={"version": 1})
            path.write_text(json.dumps(added))
            self.assertEqual(scene_digest(path), before)
            path.write_text(json.dumps(dict(added, title="Changed")))
            self.assertNotEqual(scene_digest(path), before)
            added["flight_day"].pop("addedNetwork")
            path.write_text(json.dumps(added))
            self.assertNotEqual(scene_digest(path), before)

    def test_offline_flight_day_is_packed_and_verified(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            tile_data = b"{}"
            tile_hash = hashlib.sha256(tile_data).hexdigest()
            tile = f"tile-0-0-{tile_hash[:16]}.json"
            (root / tile).write_bytes(tile_data)
            payload = json.dumps({"schedule": {"version": 1, "flights": []}}).encode()
            digest = hashlib.sha256(payload).hexdigest()
            name = f"flight-day-{digest[:16]}.json"
            (root / name).write_bytes(payload)
            ref = dict(version=1, file=name, sha256=digest, bytes=len(payload))
            scene = dict(version=3, kind="city-tiles", tiles=[dict(file=tile, props=tile)], flight_day=ref)
            manifest = root / "scene.json"
            manifest.write_text(json.dumps(scene))
            self.assertIn(name, runtime_files(scene))
            archive = root / "packed.zip"
            pack_scene(root, archive)
            with ZipFile(archive) as packed:
                self.assertEqual(packed.read(name), payload)
            (root / name).write_bytes(payload + b" ")
            with self.assertRaisesRegex(ValueError, "size or hash"):
                pack_scene(root, archive)
            (root / name).write_bytes(payload)
            for change in (dict(file="../bad.json"), dict(sha256="0" * 64), dict(bytes=-1), dict(version=2)):
                scene["flight_day"] = dict(ref, **change)
                manifest.write_text(json.dumps(scene))
                with self.assertRaisesRegex(ValueError, "flight-day"):
                    pack_scene(root, archive)

    def test_embedded_or_absent_flight_day_adds_no_files(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            digest = hashlib.sha256(b"{}").hexdigest()
            tile = f"tile-0-0-{digest[:16]}.json"
            (root / tile).write_bytes(b"{}")
            scene = dict(version=3, kind="city-tiles", tiles=[dict(file=tile, props=tile)])
            for block in (None, {"version": 1, "schedule": {"version": 1, "flights": []}}):
                if block is not None:
                    scene["flight_day"] = block
                (root / "scene.json").write_text(json.dumps(scene))
                self.assertEqual(runtime_files(scene), {tile})
                pack_scene(root, root / "packed.zip")
                with ZipFile(root / "packed.zip") as packed:
                    self.assertEqual(set(packed.namelist()), {"scene.json", tile})
                    self.assertEqual(json.loads(packed.read("scene.json")), scene)

    def test_derived_junctions_travel_with_the_bundle(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            data = b"{}"
            sha = hashlib.sha256(data).hexdigest()
            tile, lanes = f"tile-0-0-{sha[:16]}.json", f"transit-lanes-{sha[:16]}.json"
            for name in (tile, lanes):
                (root / name).write_bytes(data)
            scene = dict(version=3, kind="city-tiles", tiles=[dict(file=tile, props=tile)],
                         transitJunctions=dict(file=lanes, sha256=sha))
            (root / "scene.json").write_text(json.dumps(scene))
            pack_scene(root, root / "example.zip")
            with ZipFile(root / "example.zip") as archive:
                self.assertEqual(archive.read(lanes), data)
            (root / lanes).write_bytes(b"[]")
            with self.assertRaisesRegex(ValueError, "junction"):
                pack_scene(root, root / "invalid.zip")

    def test_crossing_rules_are_bound_to_the_scene_without_changing_the_timetable(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            content = b"{}"
            sha = hashlib.sha256(content).hexdigest()
            name = f"transit-{sha[:16]}.json"
            (root / name).write_bytes(content)
            source = {"version": 3, "kind": "city-tiles", "tiles": [{"file": name, "props": name}],
                      "liveTransit": {"sha256": sha, "file": name}, "trafficNetwork": {"sha256": sha, "file": name}}
            (root / "scene.json").write_text(json.dumps(source))
            rules = {"version": 1, "inputs": {"liveTransit": sha, "trafficNetwork": sha}, "crossingYields": []}
            path = root / "rules.json"
            path.write_text(json.dumps(rules))
            archive = root / "packed.zip"
            pack_scene(root, archive, transit_crossings=path)
            with ZipFile(archive) as result:
                self.assertEqual(json.loads(result.read("scene.json"))["liveTransit"]["crossings"], rules)
                self.assertEqual(result.read(name), content)
            for key, option in (("terminalBays", "transit_bays"), ("joins", "transit_joins")):
                extra = root / (key + ".json")
                extra.write_text(json.dumps({"transitSha256": sha, key: {}}))
                pack_scene(root, archive, transit_crossings=path, **{option: extra})
                with ZipFile(archive) as result:
                    self.assertEqual(json.loads(result.read("scene.json"))["liveTransit"]["crossings"][key], {})
                extra.write_text(json.dumps({"transitSha256": "0" * 64, key: {}}))
                with self.assertRaisesRegex(ValueError, "Stale"):
                    pack_scene(root, archive, transit_crossings=path, **{option: extra})
            queue = {"terminalBays": {}, "transitSha256": sha, "terminalSpaces": {"approaches": {}}}
            extra.write_text(json.dumps(queue))
            with self.assertRaisesRegex(ValueError, "Stale"):
                pack_scene(root, archive, transit_crossings=path, transit_bays=extra)
            queue["sceneSha256"] = hashlib.sha256((root/"scene.json").read_bytes()).hexdigest()
            extra.write_text(json.dumps(queue))
            pack_scene(root, archive, transit_crossings=path, transit_bays=extra)
            with ZipFile(archive) as result:
                movement = json.loads(result.read("scene.json"))["liveTransit"]["crossings"]
                self.assertEqual(movement["terminalSpaces"], queue["terminalSpaces"])
            rules["inputs"]["trafficNetwork"] = "0" * 64
            path.write_text(json.dumps(rules))
            with self.assertRaisesRegex(ValueError, "Stale"):
                pack_scene(root, archive, transit_crossings=path)

    def test_far_traffic_files_must_match_the_manifest(self):
        with TemporaryDirectory() as temp:
            folder = Path(temp)
            tile = b"{}"
            name = f"tile-0-0-{hashlib.sha256(tile).hexdigest()[:16]}.json"
            (folder / name).write_bytes(tile)
            layer = {"version": 1}
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": name, "props": name}], "farTraffic": layer}
            for key, prefix in (("table", "far-traffic"), ("lines", "far-traffic-lines")):
                content = key.encode()
                checksum = hashlib.sha256(content).hexdigest()
                file = f"{prefix}-{checksum[:16]}.bin"
                layer[key] = {"file": file, "sha256": checksum, "bytes": len(content)}
                (folder / file).write_bytes(content)
            manifest = folder / "scene.json"
            manifest.write_text(json.dumps(scene))
            target = folder / "packed.zip"
            pack_scene(folder, target)
            with ZipFile(target) as packed:
                for key in ("table", "lines"):
                    self.assertEqual(packed.read(layer[key]["file"]), key.encode())
            (folder / layer["lines"]["file"]).write_bytes(b"other")
            with self.assertRaisesRegex(ValueError, "hash mismatch"):
                pack_scene(folder, target)
            layer["table"]["file"] = "../bad.bin"
            manifest.write_text(json.dumps(scene))
            with self.assertRaisesRegex(ValueError, "reference"):
                pack_scene(folder, target)


    def test_baked_parents_are_packed_and_oversized_ones_left_out(self):
        with TemporaryDirectory() as temp:
            source = Path(temp) / "bundle"
            source.mkdir()
            names = {}
            for prefix, body in (("tile-0-0", b'{"a":1}\n'), ("props-0-0", b'{"b":2}\n')):
                name = f"{prefix}-{hashlib.sha256(body).hexdigest()[:16]}.json"
                (source / name).write_bytes(body)
                names[prefix] = name
            baked = b"\x1f\x8b baked parent"
            (source / "hlod-l3-0-0-0123456789abcdef.bin").write_bytes(baked)
            parents = {
                "L3:0,0": {"file": "hlod-l3-0-0-0123456789abcdef.bin", "bytes": len(baked),
                           "sha256": hashlib.sha256(baked).hexdigest()},
                "L4:0,0": {"file": "hlod-l4-0-0-fedcba9876543210.bin", "bytes": LIMIT + 1, "sha256": "0" * 64},
            }
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": names["tile-0-0"], "props": names["props-0-0"]}],
                     "hlod": {"format": 1, "generator": "g", "encoding": "gzip", "parents": parents}}
            (source / "scene.json").write_text(json.dumps(scene))
            target = Path(temp) / "out.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                self.assertIn("hlod-l3-0-0-0123456789abcdef.bin", archive.namelist())
                self.assertNotIn("hlod-l4-0-0-fedcba9876543210.bin", archive.namelist())
                packed = json.loads(archive.read("scene.json"))
            self.assertEqual(list(packed["hlod"]["parents"]), ["L3:0,0"])
            # A baked file whose bytes differ from the manifest is refused.
            (source / "hlod-l3-0-0-0123456789abcdef.bin").write_bytes(baked + b"!")
            with self.assertRaises(ValueError):
                pack_scene(source, target)

    def test_unbaked_bundle_packs_no_baked_files(self):
        # The default build does not bake (`--bake` is opt-in): the manifest has no `hlod` and a stray file is
        # not packed.
        with TemporaryDirectory() as temp:
            source = Path(temp) / "bundle"
            source.mkdir()
            body = b'{"a":1}\n'
            name = f"tile-0-0-{hashlib.sha256(body).hexdigest()[:16]}.json"
            (source / name).write_bytes(body)
            (source / "hlod-l3-0-0-0123456789abcdef.bin").write_bytes(b"stray")
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": name, "props": name}]}
            (source / "scene.json").write_text(json.dumps(scene))
            target = Path(temp) / "out.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                self.assertEqual(sorted(archive.namelist()), sorted(["scene.json", name]))
                self.assertNotIn("hlod", json.loads(archive.read("scene.json")))

    def test_transit_setbacks_are_packed(self):
        # The scene build stores the setbacks next to the manifest (harness/transit_setbacks.py); a packaged scene
        # without them makes the phone compute them in the traffic worker's first sample.
        with TemporaryDirectory() as temp:
            source = Path(temp) / "bundle"
            source.mkdir()
            files = {}
            for prefix, body in (("tile-0-0", b'{"a":1}\n'), ("transit-setbacks", b'{"lanes":[]}\n'),
                                 ("transit-lanes", b'{"version":2}\n')):
                files[prefix] = f"{prefix}-{hashlib.sha256(body).hexdigest()[:16]}.json"
                (source / files[prefix]).write_bytes(body)
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": files["tile-0-0"], "props": files["tile-0-0"]}],
                     "transitSetbacks": {"file": files["transit-setbacks"], "version": 1},
                     "transitJunctions": {"file": files["transit-lanes"], "version": 2}}
            (source / "scene.json").write_text(json.dumps(scene))
            target = Path(temp) / "out.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                self.assertIn(files["transit-setbacks"], archive.namelist())
                self.assertIn(files["transit-lanes"], archive.namelist())

    def test_ground_images_are_packaged_and_checked(self):
        with TemporaryDirectory() as temp:
            source = Path(temp)
            tile = b'{}'
            name = f"tile-0-0-{hashlib.sha256(tile).hexdigest()[:16]}.json"
            (source / name).write_bytes(tile)
            body = b'test image'
            digest = hashlib.sha256(body).hexdigest()
            image = {"file": f"ground-{digest[:16]}.webp", "sha256": digest}
            (source / image["file"]).write_bytes(body)
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": name, "props": name}],
                     "base": {"file": name, "ground_imagery": {"overview": image, "tiles": [image]}}}
            (source / "scene.json").write_text(json.dumps(scene))
            target = source / "packed.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                self.assertEqual(archive.read(image["file"]), body)
            (source / image["file"]).write_bytes(b'truncated')
            with self.assertRaisesRegex(ValueError, "Content hash mismatch"):
                pack_scene(source, target)


    def test_facts_travel_inside_the_zip_with_a_rewritten_pointer(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "harbor-tiles"
            source.mkdir()
            body = b'{"a":1}\n'
            tile = f"tile-0-0-{hashlib.sha256(body).hexdigest()[:16]}.json"
            (source / tile).write_bytes(body)
            facts = root / "harbor-facts"
            facts.mkdir()
            files = {}
            for name, data in (("facts--1-0-0123456789abcdef.json", b'{"t":1}\n'), ("city-0123456789abcdef.json", b'{"c":1}\n'),
                               ("routes-0123456789abcdef.json", b'{"r":1}\n'), ("sources.json", b'{"s":1}\n')):
                (facts / name).write_bytes(data)
                files[name] = dict(file=name, sha256=hashlib.sha256(data).hexdigest())
            listed = dict(tiles={"-1,0": files["facts--1-0-0123456789abcdef.json"]}, city=files["city-0123456789abcdef.json"],
                          routes=files["routes-0123456789abcdef.json"], sources=files["sources.json"])
            manifest = json.dumps(listed).encode()
            (facts / "manifest.json").write_bytes(manifest)
            scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": tile, "props": tile}],
                     "facts": {"file": "../harbor-facts/manifest.json", "sha256": hashlib.sha256(manifest).hexdigest(),
                               "built": "2026-12-04"}}
            (source / "scene.json").write_text(json.dumps(scene))
            target = root / "out.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                names = set(archive.namelist())
                packed = json.loads(archive.read("scene.json"))
            self.assertLessEqual({"facts/manifest.json", "facts/sources.json", "facts/facts--1-0-0123456789abcdef.json",
                                  "facts/city-0123456789abcdef.json"}, names)
            self.assertEqual(packed["facts"]["file"], "facts/manifest.json")
            (facts / "city-0123456789abcdef.json").write_bytes(b'{"c":2}\n')
            with self.assertRaises(ValueError):
                pack_scene(source, target)
            (facts / "manifest.json").write_bytes(manifest + b" ")
            with self.assertRaises(ValueError):
                pack_scene(source, target)


if __name__ == "__main__":
    unittest.main()


class NearGroundPackTest(unittest.TestCase):
    def _bundle(self, root, base="base-0123456789abcdef.json"):
        source = root / "harbor-tiles"
        (source / "near-ground").mkdir(parents=True)
        body = b'{"a":1}\n'
        tile = f"tile-0-0-{hashlib.sha256(body).hexdigest()[:16]}.json"
        (source / tile).write_bytes(body)
        base_body = b'{"b":1}\n'
        base_file = f"base-{hashlib.sha256(base_body).hexdigest()[:16]}.json"
        (source / base_file).write_bytes(base_body)
        data = b"NGC1 class map"
        checksum = hashlib.sha256(data).hexdigest()
        name = f"ng-0_0-{checksum[:16]}.bin"
        (source / "near-ground" / name).write_bytes(data)
        index = {"version": 1, "command": "./city near-ground", "built_from": {"manifest_base": base or base_file},
                 "tiles": {"0,0": {"file": name, "sha256": checksum, "bytes": len(data), "tile": tile, "fill": {"big": 1}}}}
        (source / "near-ground" / "index.json").write_text(json.dumps(index))
        scene = {"version": 3, "kind": "city-tiles", "tiles": [{"file": tile, "props": tile}], "base": {"file": base_file}}
        (source / "scene.json").write_text(json.dumps(scene))
        return source, name, index

    def test_near_ground_maps_travel_with_a_slim_index(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source, name, _ = self._bundle(root, base=None)
            target = root / "out.zip"
            pack_scene(source, target)
            with ZipFile(target) as archive:
                names = set(archive.namelist())
                packed = json.loads(archive.read("near-ground/index.json"))
            self.assertLessEqual({"near-ground/index.json", f"near-ground/{name}"}, names)
            self.assertEqual(set(packed["tiles"]["0,0"]), {"file", "sha256", "bytes", "tile"})
            self.assertNotIn("command", packed)
            (source / "near-ground" / name).write_bytes(b"changed")
            with self.assertRaises(ValueError):
                pack_scene(source, target)

    def test_near_ground_from_another_base_is_refused(self):
        with TemporaryDirectory() as temp:
            source, _, _ = self._bundle(Path(temp), base="base-ffffffffffffffff.json")
            with self.assertRaises(ValueError):
                pack_scene(source, Path(temp) / "out.zip")
