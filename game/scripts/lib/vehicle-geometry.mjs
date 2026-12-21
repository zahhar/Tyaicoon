// SPDX-License-Identifier: GPL-3.0-or-later
export function sampleGeometry({includeStaged = false}) {
  const debug = window.__viewer.debug;
  const {scene, camera, THREE: T, traffic} = debug;
  const bodyMeshes = new Set(['paint', '#304854', 'cabin']);
  const bound = (geometry, matrix) => {
    geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    const points = [];
    for (const x of [box.min.x, box.max.x])
      for (const y of [box.min.y, box.max.y])
        for (const z of [box.min.z, box.max.z]) points.push(new T.Vector3(x, y, z).applyMatrix4(matrix).toArray());
    return points;
  };
  const vehicles = [], buses = [];
  const screen = (x,y,z) => {
    const v = new T.Vector3(x,y,z).project(camera);
    return Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && Math.abs(v.z) <= 1;
  };
  const sampled = traffic.simulation?.sampledSeconds;
  const time = traffic.seconds();
  const bodies = traffic.snapshot();
  const known = new Map(bodies.map(car => [car.id, car]));
  const matrix = new T.Matrix4(), world = new T.Matrix4(), position = new T.Vector3();
  scene.updateMatrixWorld(true);
  scene.traverseVisible(object => {
    let staged;
    if (includeStaged && object.isGroup && object.parent === scene && object.name === '') {
      staged=object.userData.inspectMoving?.({instanceId:-1})?.read?.()?.id;
    }
    const stagedBus=staged?.startsWith('display-');
    if (stagedBus || !includeStaged && object.name.startsWith('Scheduled ')) {
      const bySection = new Map();
      object.traverseVisible(mesh => {
        if (!mesh.isMesh || !bodyMeshes.has(mesh.name)) return;
        if (!bySection.has(mesh.parent)) bySection.set(mesh.parent, new T.Box3());
        mesh.geometry.computeBoundingBox();
        bySection.get(mesh.parent).union(mesh.geometry.boundingBox);
      });
      const sections = [];
      for (const [section, box] of bySection) sections.push(bound({
        boundingBox: box, computeBoundingBox() {},
      }, section.matrixWorld));
      const [x, y, z] = object.getWorldPosition(position).toArray();
      const heading = new T.Vector3(1,0,0).transformDirection(object.matrixWorld);
      if (sections.length) buses.push({id:stagedBus?staged:object.name.slice(10), type:'transit', x, y, z,
        dx:heading.x, dz:heading.z, xy:debug.streaming.model.unproject(x,z), sections, centerOnScreen:screen(x,y+1,z)});
      return;
    }
    const far = object.name.startsWith('Far road traffic ');
    const parent = far ? object : object.parent;
    if (!object.isInstancedMesh || (!far && (object.name !== 'paint' || !parent?.name.startsWith('Road traffic ')))) return;
    for (let i = 0; i < object.count; i++) {
      const hit = parent.userData.inspectMoving?.({instanceId:i})?.read?.();
      // Far transit uses the same instanced renderer, but its inspection ID
      // starts with "trip-" rather than "traffic-".
      const transit = hit?.id?.startsWith('trip-');
      const id = transit ? hit.id.slice(5) : hit?.id?.startsWith('traffic-') ? hit.id.slice(8) : null;
      if (!id) continue;
      object.getMatrixAt(i, matrix);
      world.multiplyMatrices(object.matrixWorld, matrix);
      const [x, y, z] = position.setFromMatrixPosition(world).toArray();
      const sections = [bound(object.geometry, world)];
      const car = transit ? undefined : known.get(id);
      const lane=traffic.simulation?.net.lanes.get(car?.lane);
      const heading = new T.Vector3(1,0,0).transformDirection(world);
      vehicles.push({id, type:transit?'transit':'road', mode:transit?hit.properties?.kind:undefined,
        x, y, z, sections, speed:car?.speed, lane:car?.lane, deck:car?.deck??lane?.deck,
        turn:car?.indicator, braking:car?.braking,
        predicted:car && {x:car.x,z:car.z,xy:car.xy,dx:car.dx,dz:car.dz,length:car.length,m:car.m},
        laneContext:lane&&{from:lane.from,to:lane.to,way:lane.way,next:(lane.next??[]).map(move=>[move.lane.id,move.turn])},
        dx:heading.x, dz:heading.z, laneSpeedKph:lane?.speedKph, centerOnScreen:screen(x,y+.7,z)});
    }
  });
  const mode=document.getElementById('traffic-state')?.dataset.network;
  return {time, sampled, mode, buses, vehicles, busFootprints:traffic.busFootprints?.()??[]};
}

export function footprint(points) {
  const p = points.map(([x, ,z]) => [x,z]).sort((a,b) => a[0]-b[0] || a[1]-b[1]);
  const cross = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const half = seq => {
    const out = [];
    for (const v of seq) {
      while (out.length >= 2 && cross(out.at(-2),out.at(-1),v) <= 1e-8) out.pop();
      out.push(v);
    }
    return out.slice(0,-1);
  };
  return [...half(p), ...half([...p].reverse())];
}

export function penetration(a,b) {
  const ay = a.map(p => p[1]), by = b.map(p => p[1]);
  let depth = Math.min(Math.max(...ay)-Math.min(...by),Math.max(...by)-Math.min(...ay));
  if (depth <= .15) return 0;
  const aa = footprint(a), bb = footprint(b);
  for (const poly of [aa,bb]) for (let i=0; i<poly.length; i++) {
    const p = poly[i], q = poly[(i+1)%poly.length], dx=q[0]-p[0], dz=q[1]-p[1], length=Math.hypot(dx,dz);
    const project = ([x,z]) => (x*dz-z*dx)/length;
    const x=aa.map(project), y=bb.map(project);
    depth = Math.min(depth,Math.max(...x)-Math.min(...y),Math.max(...y)-Math.min(...x));
    if (depth <= .15) return 0;
  }
  return depth;
}

export function projectedBusEnvelope(body, fallbackY) {
  const feet=body.y??fallbackY;
  return [-1,1].flatMap(a=>[-1,1].flatMap(b=>[feet+.35,feet+3.1].map(y=>{
    const f=a*body.length/2, s=b*body.width/2;
    return [body.x + f*body.dx - s*body.dz,y,body.z + f*body.dz + s*body.dx];
  })));
}

// Keep the full geometry for detection and a bounded, rounded copy for reports.
export function overlapParticipant({id,type,mode,x,y,z,dx,dz,lane,deck,turn,speed,sections,predicted,laneContext}) {
  const round = n => Number.isFinite(n) ? +n.toFixed(3) : null;
  return {id,type,mode,x:round(x),y:round(y),z:round(z),dx:round(dx),dz:round(dz),
    lane,deck,turn,speed:round(speed),
    predicted:predicted && {x:round(predicted.x),z:round(predicted.z),dx:round(predicted.dx),
      dz:round(predicted.dz),length:round(predicted.length),m:round(predicted.m)},
    laneContext:laneContext && {...laneContext,next:laneContext.next.slice(0,4)},
    sections:sections.slice(0,4).map(section=>section.slice(0,8).map(point=>point.map(round))),
    sectionCount:sections.length};
}

// Work in world space. On separate decks the same map footprint is legitimate.
export function overlapPairs(vehicles) {
  const boxes = vehicles.flatMap(({id,sections})=>sections.map(points=>{
    const xs=points.map(p=>p[0]), zs=points.map(p=>p[2]);
    return {id,points,left:Math.min(...xs),right:Math.max(...xs),low:Math.min(...zs),high:Math.max(...zs)};
  })).sort((a,b)=>a.left-b.left);
  const hits=[];
  for (let i=0;i<boxes.length;i++) {
    const a=boxes[i];
    for(let j=i+1;j<boxes.length && boxes[j].left<a.right;j++) {
      const b=boxes[j];
      if(a.id===b.id || a.low>=b.high || b.low>=a.high) continue;
      const depth=penetration(a.points,b.points);
      if(depth>0) hits.push({a:a.id,b:b.id,depth});
    }
  }
  return hits;
}
