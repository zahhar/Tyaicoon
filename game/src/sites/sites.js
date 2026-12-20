// Construction sites on the map. The city profile's `construction` key names the municipal feeds of civil-engineering (Tiefbau) and
// building (Hochbau) sites; they are read once when the game loads. A feed's polygon is never drawn as it is: it says where the site
// stands. A Tiefbau site gets an excavation under the surface (pit.js) with pipes in it, an excavator in the trench, machines beside it,
// spoil heaps and barriers. A Hochbau site gets a tower crane and other building machinery, containers and stacks of material, a fence and
// scaffolding on the buildings inside it. Both get road signs and flashing lamps, and people working there from Monday to Friday, 8:00 to 17:00.
// A click on a site opens a card: the site's name (a link to its page), and its start and end.
import * as THREE from 'three';
import {t} from '../i18n.js';
import {cityLight} from '../building-light.js';
import {MATERIAL, Parts} from './parts.js';
import * as machines from './machines.js';
import {ORDER, insideMaterial, pitMeshes} from './pit.js';
import {along, area, centroid, contains, inset, oriented, openRing, rng, spots} from './plan.js';
import {barrierGeometry, coneGeometry, fenceGeometry, lampMaterials, lampPost, netMaterial, scaffoldGeometry, signPost} from './props.js';
import {parseSites, siteSpan, workingNow} from './sites-data.js';

const PIT_DEPTH_M = 2.8, TRENCH_INSET_M = 4.5, RIM_M = 0.65;
const ANIMATION_RANGE_M = 450, FRAME_MS = 40;

const hash = text => { let h = 7; for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0; return Math.abs(h); };

export function createSites({scene, camera, canvas, hud, model, streaming, clock, data, render, fetcher = (...a) => fetch(...a), doc = document}) {
  const config = data.construction;
  if (!config?.sources?.length || !hud) return null;
  const el = (tag, className, text) => { const n = doc.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const ground = (x, z) => model.elevation(x, z) ?? 0;
  const card = el('aside', 'event-card site-card');
  card.hidden = true;
  card.setAttribute('role', 'dialog');
  hud.append(card);

  let sites = [], stopped = false, openId = null, cardAnchor = null, cardSize = {w: 0, h: 0}, working = null, lastFrame = 0, resolveTimer = null, passes = 0, roadCount = -1, pitBuilds = 0;
  const pickables = [];
  const animators = [];
  const point = new THREE.Vector3();

  const mark = object => { object.traverse(o => { if (o.isMesh) o.renderOrder = ORDER.site; }); return object; };
  const place = (site, object, x, z, yaw = 0, lift = 0) => {
    object.position.set(x, ground(x, z) + lift, z);
    object.rotation.y = yaw;
    site.group.add(mark(object));
    object.traverse(o => { if (o.isMesh) site.pick.push(o); });
    return object;
  };
  const yawOf = (dx, dz) => -Math.atan2(dz, dx);
  const outward = (ring, q, d = 0.6) => {
    const nx = -q.dz, nz = q.dx;
    return contains(ring, q.x + nx * d, q.z + nz * d) ? [-nx, -nz] : [nx, nz];
  };
  const inward = (ring, q) => { const [ox, oz] = outward(ring, q); return [-ox, -oz]; };

  function addMesh(site, geometry, material = MATERIAL, shadow = true) {
    if (!geometry?.getAttribute?.('position')?.count) return null;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = shadow; mesh.receiveShadow = true;
    mesh.renderOrder = ORDER.site;
    site.group.add(mesh);
    site.pick.push(mesh);
    return mesh;
  }

  function addWorkers(site, centers, count, random) {
    for (let i = 0; i < count; i++) {
      const c = centers[i % centers.length];
      const angle = random() * Math.PI * 2, radius = 1.5 + random() * 4;
      const x = c.x + Math.cos(angle) * radius, z = c.z + Math.sin(angle) * radius;
      if (!contains(site.ring, x, z) || (site.trench && contains(site.trench, x, z))) continue;
      const person = machines.worker(Math.floor(random() * 3));
      person.position.set(x, ground(x, z), z);
      person.rotation.y = random() * Math.PI * 2;
      mark(person);
      scene.add(person);
      site.people.push({person, x, z, phase: random() * 6.28, walk: i % 3 === 0, yaw: person.rotation.y});
    }
  }

  function addSafety(site, random) {
    const {ring} = site;
    const edges = along(ring, 5);
    // lamps: every ~30 m, in alternation; signs: a few, facing out towards whoever approaches
    along(ring, 30, random() * 10).forEach((q, i) => {
      const [nx, nz] = outward(ring, q, 0.5);
      const lamp = lampPost(i);
      place(site, lamp, q.x - nx * 0.4, q.z - nz * 0.4);
    });
    const kinds = ['warning', 'limit', 'baustelle'];
    along(ring, Math.max(60, edgeLength(ring) / 6), random() * 20).slice(0, 6).forEach((q, i) => {
      const [nx, nz] = outward(ring, q, 0.5);
      const sign = signPost(kinds[i % kinds.length], -Math.atan2(nz, nx));
      place(site, sign, q.x - nx * 0.5, q.z - nz * 0.5);
    });
    return edges;
  }
  const edgeLength = ring => { let l = 0; for (let i = 0; i < ring.length; i++) { const a = ring[i], b = ring[(i + 1) % ring.length]; l += Math.hypot(b[0] - a[0], b[1] - a[1]); } return l; };

  function buildTiefbau(site, random) {
    const {ring} = site;
    // the trench leaves a working strip of a quarter of the width all round, at most TRENCH_INSET_M; a thin strip of street has a narrow one
    const width = 2 * area(ring) / Math.max(1, edgeLength(ring)), margin = Math.max(1.3, Math.min(TRENCH_INSET_M, width * 0.24));
    const trench = inset(ring, margin);
    const dug = trench !== ring && area(trench) > 40;
    site.trench = dug ? trench : null;
    site.margin = margin;
    // machines on the strip around the trench, turned along the edge they stand at
    const strip = along(ring, 40, random() * 20);
    const fleet = [machines.bulldozer, machines.dumpTruck, machines.roller, machines.dumpTruck, machines.bulldozer, machines.roller];
    const count = Math.max(2, Math.min(6, Math.round(edgeLength(ring) / 110)));
    for (let i = 0; i < Math.min(count, strip.length); i++) {
      const q = strip[Math.floor(i * strip.length / count + random() * 0.5) % strip.length];
      const [ix, iz] = inward(ring, q);
      const lane = dug ? margin / 2 : 3.2, x = q.x + ix * lane, z = q.z + iz * lane;
      if (!contains(ring, x, z) || (site.trench && contains(site.trench, x, z))) continue;
      const machine = fleet[i % fleet.length]();
      place(site, machine, x, z, yawOf(q.dx, q.dz) + (random() < 0.5 ? 0 : Math.PI));
      if (machine.animate) animators.push(machine.animate);
      site.centers.push({x, z});
    }
    // spoil heaps and pipe stacks beside the trench, barriers and cones around
    along(ring, 70, random() * 30).forEach((q, i) => {
      const [ix, iz] = inward(ring, q);
      const x = q.x + ix * 2.0, z = q.z + iz * 2.0;
      if (!contains(ring, x, z) || (site.trench && contains(site.trench, x, z))) return;
      place(site, i % 2 ? machines.spoilHeap(2.4 + random() * 1.4) : machines.pipes(5), x, z, yawOf(q.dx, q.dz));
    });
    addMesh(site, barrierGeometry(along(ring, 4.5), {ground}));
    addMesh(site, coneGeometry(along(ring, 9, 2).map(q => { const [ix, iz] = inward(ring, q); return {x: q.x + ix * 0.8, z: q.z + iz * 0.8}; }), {ground}));
  }

  function buildHochbau(site, random) {
    const {ring} = site, size = area(ring);
    if (size > 450) {
      const crane = machines.towerCrane(20 + Math.min(14, size / 400), 22 + Math.min(12, Math.sqrt(size) / 3));
      const w = spots(ring, {count: 1, gap: 10, margin: 7})[0] ?? {x: centroid(ring)[0], z: centroid(ring)[1], edge: 0};
      place(site, crane, w.x, w.z, random() * 6.28);
      animators.push(crane.animate);
      site.centers.push({x: w.x, z: w.z});
      place(site, lampPost(0), w.x + 2.4, w.z + 2.4);
    }
    const kit = [machines.container.bind(null, 0x2f6fa8), machines.mixerTruck, machines.telehandler, machines.container.bind(null, 0xe4e1d6), machines.pallets, machines.skip, machines.concretePump, machines.container.bind(null, 0xb9382e)];
    const wanted = Math.max(3, Math.min(8, Math.round(Math.sqrt(size) / 8)));
    const free = spots(ring, {count: wanted, gap: 11, margin: 4.5});
    free.forEach((w, i) => {
      const e = ring[w.edge], n = ring[(w.edge + 1) % ring.length];
      const machine = kit[i % kit.length]();
      place(site, machine, w.x, w.z, yawOf(n[0] - e[0], n[1] - e[1]) + (random() < 0.5 ? 0 : Math.PI));
      site.centers.push({x: w.x, z: w.z});
    });
    // the fence around the site; stacked containers add height
    addMesh(site, fenceGeometry(oriented(ring).map(([x, z]) => ({x, z})), {height: 2.0, net: 0x6d7f8f, post: 0xa4abb2, ground}));
    addMesh(site, coneGeometry(along(ring, 12, 3).map(q => { const [ix, iz] = inward(ring, q); return {x: q.x + ix * 1.2, z: q.z + iz * 1.2}; }), {ground}));
  }

  // The roads that carry through traffic, as segments with half their width: a pit leaves them out, so cars never drive over a hole. Living streets and
  // service roads are dug up with the rest of the site: the road is closed there.
  const HALF_WIDTH = {motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5, unclassified: 4, residential: 4};
  function roadSegments() {
    const segments = [], seen = new Set();
    for (const section of ['geography', 'context']) for (const feature of model.features(section)) {
      const p = feature.properties ?? {}, half = HALF_WIDTH[p.highway];
      if (feature.geometry?.type !== 'LineString' || seen.has(feature.id) || p.kind !== 'road' || !half || p.bridge || p.tunnel) continue;
      seen.add(feature.id);
      const points = feature.geometry.coordinates.map(c => model.project(c));
      for (let i = 1; i < points.length; i++) segments.push([points[i - 1][0], points[i - 1][1], points[i][0], points[i][1], half + 0.8]);
    }
    return segments;
  }
  const clearOf = (segments, ring) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of ring) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
    const near = segments.filter(([ax, az, bx, bz, w]) => Math.max(ax, bx) + w >= x0 && Math.min(ax, bx) - w <= x1 && Math.max(az, bz) + w >= z0 && Math.min(az, bz) - w <= z1);
    return (x, z) => {
      for (const [ax, az, bx, bz, w] of near) {
        const dx = bx - ax, dz = bz - az, l = dx * dx + dz * dz, f = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
        if (Math.hypot(x - (ax + dx * f), z - (az + dz * f)) < w) return false;
      }
      return true;
    };
  };

  // The excavation of a Tiefbau site (pit.js), with pipes and an excavator in the trench; built again when more roads are known.
  function rebuildPit(site, segments) {
    if (site.pitGroup) { scene.remove(site.pitGroup); for (const m of site.pitGroup.userData.pick) { const i = pickables.indexOf(m); if (i >= 0) pickables.splice(i, 1); } }
    site.pitGroup = new THREE.Group();
    site.pitGroup.userData.pick = [];
    site.pitAnimators = [];
    if (!site.trench) return;
    const keep = segments.length ? clearOf(segments, site.trench) : null;
    const pit = pitMeshes(site.trench, {ground, depth: PIT_DEPTH_M, keep});
    if (!pit) return;
    for (const mesh of [pit.cap, pit.reset, pit.inside]) site.pitGroup.add(mesh);
    site.pitGroup.userData.pick.push(pit.cap);
    const trench = site.trench, random = rng(hash(site.id) + 7), floor = new Parts();
    const open = w => !keep || keep(w.x, w.z);
    for (const w of spots(trench, {count: 6, gap: 14, margin: 2.2}).filter(open).slice(0, 3)) {
      const edge = trench[w.edge], next = trench[(w.edge + 1) % trench.length];
      floor.push(w.x, ground(w.x, w.z) - PIT_DEPTH_M + RIM_M, w.z, yawOf(next[0] - edge[0], next[1] - edge[1]));
      for (let i = 0; i < 3; i++) floor.cyl(0, 0.42, (i - 1) * 0.95, 0.42, 0.42, 5.5, i === 1 ? 0xe8661a : 0x727880, {axis: 'x', segments: 12});
      floor.box(0, 0.12, 0, 0.5, 0.24, 3.6, 0x8a8f94);
      floor.pop();
    }
    const pipes = new THREE.Mesh(floor.build(), insideMaterial);
    pipes.renderOrder = ORDER.inside; pipes.frustumCulled = false;
    site.pitGroup.add(pipes);
    const count = Math.max(1, Math.min(3, Math.round(area(trench) / 1400)));
    for (const w of spots(trench, {count: count * 3, gap: 22, margin: 2.6}).filter(open).slice(0, count)) {
      const edge = trench[w.edge], next = trench[(w.edge + 1) % trench.length], digger = machines.excavator();
      digger.position.set(w.x, ground(w.x, w.z) - PIT_DEPTH_M + RIM_M, w.z);
      digger.rotation.y = yawOf(next[0] - edge[0], next[1] - edge[1]) + random() * 0.4;
      mark(digger);
      site.pitGroup.add(digger);
      digger.traverse(o => { if (o.isMesh) site.pitGroup.userData.pick.push(o); });
      site.pitAnimators.push(digger.animate);
      site.centers.push({x: w.x, z: w.z});
    }
    scene.add(site.pitGroup);
    pickables.push(...site.pitGroup.userData.pick);
    site.pitGroup.userData.pick.forEach(m => { m.userData.site = site; });
  }

  // Scaffolding stands on the long walls of the buildings inside a Hochbau site, once their tiles are loaded.
  function scaffold(site) {
    const buildings = [...model.features('buildings')];
    const found = [];
    for (const feature of buildings) {
      const g = feature.geometry;
      const polygons = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
      for (const polygon of polygons) {
        const outer = openRing(polygon[0] ?? []).map(p => model.project(p));
        if (outer.length < 3) continue;
        const [cx, cz] = centroid(outer);
        if (!contains(site.ring, cx, cz) && !outer.some(([x, z]) => contains(site.ring, x, z))) continue;
        found.push({outer, height: Math.min(Number(feature.properties?.height_m) || 9, 21), size: area(outer)});
      }
    }
    if (!found.length) return false;
    found.sort((a, b) => b.size - a.size);
    const frame = [], net = [];
    for (const b of found.slice(0, 5)) {
      const edges = b.outer.map((p, i) => ({a: p, b: b.outer[(i + 1) % b.outer.length], l: Math.hypot(b.outer[(i + 1) % b.outer.length][0] - p[0], b.outer[(i + 1) % b.outer.length][1] - p[1])}))
        .filter(e => e.l >= 6).sort((x, y) => y.l - x.l).slice(0, 3);
      for (const e of edges) {
        const dx = (e.b[0] - e.a[0]) / e.l, dz = (e.b[1] - e.a[1]) / e.l;
        const mx = (e.a[0] + e.b[0]) / 2, mz = (e.a[1] + e.b[1]) / 2;
        const out = contains(b.outer, mx - dz * 0.4, mz + dx * 0.4) ? [dz, -dx] : [-dz, dx];
        const parts = scaffoldGeometry(e.a, e.b, out, {ground, height: b.height - 1});
        if (parts) { frame.push(parts.frame); net.push(parts.net); }
      }
    }
    const merge = list => { if (!list.length) return null; const p = new Parts(); p.list = list; return p.build(); };
    addMesh(site, merge(frame));
    const netMesh = addMesh(site, merge(net), netMaterial, false);
    if (netMesh) netMesh.renderOrder = ORDER.site + 1;
    return true;
  }

  function resolve() {
    resolveTimer = null;
    if (stopped) return;
    passes++;
    const segments = roadSegments();
    if (segments.length !== roadCount && pitBuilds < 8) { roadCount = segments.length; pitBuilds++; for (const site of sites) if (site.kind === 'tiefbau') rebuildPit(site, segments); }
    for (const site of sites) if (site.kind === 'hochbau' && !site.scaffolded) site.scaffolded = scaffold(site);
    if ((sites.some(s => s.kind === 'hochbau' && !s.scaffolded) || passes < 4) && passes < 14) resolveTimer = setTimeout(resolve, 1500);
    render();
  }
  streaming?.onChange?.(event => { if (event.type === 'added' && resolveTimer === null && passes < 14) resolveTimer = setTimeout(resolve, 900); });

  function build(site) {
    const projected = openRing(site.ring.map(p => model.project(p)));
    if (projected.length < 3 || area(projected) < 25) return null;
    site.ring = oriented(projected);
    site.group = new THREE.Group();
    site.pick = [];
    site.people = [];
    site.centers = [];
    const random = rng(hash(site.id + site.label));
    if (site.kind === 'tiefbau') buildTiefbau(site, random); else buildHochbau(site, random);
    addSafety(site, random);
    const centers = site.centers.length ? site.centers : [{x: centroid(site.ring)[0], z: centroid(site.ring)[1]}];
    addWorkers(site, centers, Math.max(3, Math.min(10, Math.round(Math.sqrt(area(site.ring)) / 6))), random);
    scene.add(site.group);
    pickables.push(...site.pick);
    return site;
  }

  async function load() {
    const collections = await Promise.all(config.sources.map(async source => {
      try {
        const response = await fetcher(source.url);
        if (!response.ok) throw Error('HTTP ' + response.status);
        return parseSites(await response.json(), {kind: source.kind, bbox: data.bbox, defaultLink: config.link ?? null});
      } catch (error) {
        console.warn('Construction sites are not available:', source.url, error.message ?? error);
        return [];
      }
    }));
    if (stopped) return;
    sites = collections.flat().map(build).filter(Boolean);
    if (sites.length) { resolve(); render(); }
  }

  // --- the card
  function closeCard() { openId = null; cardAnchor = null; card.hidden = true; }
  function openCard(site, at) {
    openId = site.id;
    cardAnchor = at.clone();
    card.replaceChildren();
    const close = el('button', 'event-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('Close'));
    close.addEventListener('click', closeCard);
    card.append(close, el('p', 'det-kind', `${t('Construction site')} · ${site.kind === 'tiefbau' ? t('Civil engineering') : t('Building construction')}`));
    const heading = el('h2', 'det-title event-title');
    if (site.web) {
      const link = el('a', 'det-title-link', site.label);
      link.href = site.web; link.target = '_blank'; link.rel = 'noopener noreferrer';
      heading.append(link);
    } else heading.textContent = site.label;
    card.append(heading);
    const span = siteSpan(site);
    if (span) card.append(el('p', 'det-address', span));
    card.hidden = false;
    cardSize = {w: card.offsetWidth, h: card.offsetHeight};
    placeCard();
  }
  function placeCard() {
    if (!cardAnchor) return;
    point.copy(cardAnchor).project(camera);
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const x = (point.x + 1) / 2 * width, y = (1 - point.y) / 2 * height;
    card.dataset.on = String(point.z < 1 && x > -40 && x < width + 40 && y > -40 && y < height + 40);
    const left = Math.min(Math.max(x - cardSize.w / 2, 12), Math.max(12, width - cardSize.w - 12));
    const above = y - 24 - cardSize.h;
    const top = above > 56 ? above : Math.min(y + 24, height - cardSize.h - 12);
    card.style.transform = `translate3d(${left.toFixed(1)}px, ${Math.max(8, top).toFixed(1)}px, 0)`;
  }
  doc.addEventListener('pointerdown', event => { if (openId && !card.contains(event.target)) closeCard(); }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape' && openId) closeCard(); });

  // A click: the ray of the pick (already set from the camera) meets a site's things before `limit` metres. A thing nearer than that, a house
  // in front of the site, wins; the caller passes the distance of what it would select otherwise.
  function pick(ray, limit = Infinity) {
    if (!pickables.length) return false;
    const hit = ray.intersectObjects(pickables, false)[0];
    if (!hit || hit.distance > limit + 1) return false;
    const site = hit.object.userData.site ?? sites.find(s => s.pick.includes(hit.object));
    if (!site) return false;
    openCard(site, hit.point);
    return true;
  }

  // --- per frame
  const clockHour = () => clock.seconds() / 3600;
  function tick(time) {
    if (!sites.length) return false;
    let changed = false;
    const isWorking = workingNow(cityLight.day, clockHour());
    if (isWorking !== working) {
      working = isWorking;
      for (const site of sites) for (const p of site.people) p.person.visible = isWorking;
      changed = true;
    }
    for (let i = 0; i < 2; i++) { const on = Math.floor(time / 450 + i) % 2 === 0; const c = on ? 0xffb000 : 0x4a3200; if (lampMaterials[i].color.getHex() !== c) { lampMaterials[i].color.setHex(c); changed = true; } }
    if (time - lastFrame >= FRAME_MS) {
      lastFrame = time;
      const seconds = time / 1000;
      let near = false;
      for (const site of sites) {
        const [cx, cz] = centroid(site.ring);
        if (Math.hypot(camera.position.x - cx, camera.position.z - cz) > ANIMATION_RANGE_M + 120) continue;
        near = true;
      }
      if (near) {
        for (const animate of animators) animate(seconds, working);
        for (const site of sites) for (const animate of site.pitAnimators ?? []) animate(seconds, working);
        if (working) {
          for (const site of sites) for (const p of site.people) {
            const k = seconds + p.phase;
            p.person.rotation.x = 0.12 * Math.sin(k * 2.2);
            p.person.position.y = ground(p.x, p.z) + Math.max(0, 0.04 * Math.sin(k * 4.4));
            if (p.walk) {
              const s = Math.sin(k * 0.35) * 3.5;
              p.person.position.x = p.x + Math.cos(p.yaw) * s; p.person.position.z = p.z - Math.sin(p.yaw) * s;
              p.person.rotation.y = p.yaw + (Math.cos(k * 0.35) > 0 ? 0 : Math.PI) - Math.PI / 2;
            }
          }
        }
        changed = true;
      }
    }
    if (openId) placeCard();
    return changed;
  }

  load();
  return {
    tick, pick, close: closeCard,
    get sites() { return sites; },
    get working() { return working; },
    get openId() { return openId; },
    open(id) { const s = sites.find(x => x.id === id); if (!s) return false; const c = centroid(s.ring); openCard(s, new THREE.Vector3(c[0], ground(c[0], c[1]) + 4, c[1])); return true; },
    dispose() { stopped = true; clearTimeout(resolveTimer); for (const s of sites) { scene.remove(s.group); if (s.pitGroup) scene.remove(s.pitGroup); for (const p of s.people) scene.remove(p.person); } card.remove(); },
  };
}
